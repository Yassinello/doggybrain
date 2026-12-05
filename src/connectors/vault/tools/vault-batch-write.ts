/**
 * Vault spec lot B (§5, BAT-01, BAT-04) — `vault_batch_write`: writes,
 * appends, moves and deletes in one call.
 *
 *   - GitHub: ONE commit (Git Data API, fast-forward only); KV: all or
 *     nothing (undone on error); Google Drive: in order, stopping at the
 *     first error (`atomic: false`, a status per operation; replaying the
 *     same batch is safe).
 *   - Every operation goes through the checks of its single-note tool, all
 *     before anything is written: the scoped wrapper (paths, reservations,
 *     write and read folders, lot A concurrency, budgets) and, here, the
 *     profile rules of the single-note tools it uses — the strictest of
 *     `vault_batch_write`'s own rule and theirs applies (`vault_delete`
 *     blocked ⇒ a batch that deletes is refused). The transport applies the
 *     same rule before the call (`composedOf`): ONE approval covers the
 *     whole batch, with a readable list of its operations.
 */
import { z } from "zod";
import { McpToolError } from "@/core/errors";
import { toMsg } from "@/core/error-utils";
import { getCallerMeta } from "@/core/token-scope";
import { toolGateContext } from "@/core/tool-gate-context";
import { accessRefusalText, decideToolAccess, type AccessGatedTool } from "@/core/tool-access";
import { getDisabledTools } from "@/core/tool-toggles";
import { takeApprovedExecution } from "@/core/approval-gate";
import { oneLineJson } from "@/core/proposal-text";
import { VaultReorganizingError } from "@/core/vault-layout-store";
import type { ToolResult } from "@/core/types";
import { getCallerVaultBackend, VaultZoneError } from "../lib/scoped";
import { ensureProvenance } from "../lib/provenance";
import { withMarkdownExtension } from "../lib/paths";
import {
  VaultBatchRollbackError,
  VaultPathKindError,
  type VaultBatchOp,
  type VaultBatchOpResult,
  type VaultBatchOutcome,
} from "../lib/backend";
import {
  APPEND_SEPARATOR,
  BATCH_MAX_BYTES,
  BATCH_MAX_OPS,
  batchOpTarget,
  sequentialBatch,
  VaultBatchInvalidError,
} from "../lib/batch";
import {
  VaultBatchOpError,
  VaultBatchWriteConflictError,
  writeConflictPayload,
} from "../lib/concurrency";

export const VAULT_BATCH_WRITE = "vault_batch_write";

/** One operation, flat (clients handle a flat object better than a union). */
const opSchema = z.object({
  op: z
    .enum(["write", "append", "move", "delete"])
    .describe(
      "write: create or replace a note (path, content); append: add content at the end (path, content); move: rename (from, to); delete: (path)"
    ),
  path: z
    .string()
    .optional()
    .describe(
      "write, append, delete: the note, e.g. Projects/plan.md ('.md' added to a write or append without extension)"
    ),
  content: z
    .string()
    .optional()
    .describe("write: the whole note (Markdown); append: the text added"),
  from: z.string().optional().describe("move: current path"),
  to: z.string().optional().describe("move: new path"),
  sha: z
    .string()
    .optional()
    .describe(
      "write, delete: version (sha) from a previous read; refused if the note changed since"
    ),
  overwrite: z
    .boolean()
    .optional()
    .describe(
      "write, delete: replace or delete a note you have not read at its current version; move: replace the note at the destination (which you must have read)"
    ),
  create_if_missing: z
    .boolean()
    .optional()
    .describe("append: create the note when it does not exist (default false: refused)"),
});

export const vaultBatchWriteSchema = {
  ops: z
    .array(opSchema)
    .min(1)
    .max(BATCH_MAX_OPS)
    .describe(
      `The operations, in order (1 to ${BATCH_MAX_OPS}, ${BATCH_MAX_BYTES / 1024 / 1024} MB of content in all). A path may appear only once (a move's source and destination included).`
    ),
  message: z
    .string()
    .optional()
    .describe(
      'Change message: the subject of the one Git commit on GitHub (default: "<client>: vault_batch_write <first path> +<n>")'
    ),
};

type OpArg = z.infer<typeof opSchema>;

export interface VaultBatchWriteArgs {
  ops: OpArg[];
  message?: string | undefined;
}

// ── The single-note tools a batch uses (profile rules, approval) ─────

/** The single-note tool each operation is (its profile rule applies to the operation). */
export const BATCH_UNIT_TOOL: Readonly<Record<OpArg["op"], string>> = {
  write: "vault_write",
  append: "vault_append",
  move: "vault_move",
  delete: "vault_delete",
};

/** Their gate flags, as the manifest declares them (a test checks they stay equal). */
export const BATCH_UNIT_GATES: Readonly<Record<string, AccessGatedTool & { name: string }>> = {
  vault_write: { name: "vault_write", destructive: true, memoryWrite: true, effect: "memory" },
  vault_append: { name: "vault_append", destructive: true, memoryWrite: true, effect: "memory" },
  vault_move: { name: "vault_move", destructive: true, memoryWrite: true, effect: "memory" },
  vault_delete: { name: "vault_delete", destructive: true, effect: "open" },
};

/**
 * The single-note tools a call uses (for the transport's gate). No `ops`
 * array: none (such a call is invalid and does nothing). An operation not
 * understood: all of them (fail closed).
 */
export function batchUnitTools(args: Record<string, unknown>): string[] {
  if (!Array.isArray(args.ops)) return [];
  const ops = args.ops as unknown[];
  const names = new Set<string>();
  for (const o of ops) {
    const kind = o && typeof o === "object" ? (o as { op?: unknown }).op : undefined;
    const name = typeof kind === "string" ? BATCH_UNIT_TOOL[kind as OpArg["op"]] : undefined;
    // Fail closed: an operation not understood counts as every tool.
    if (!name) return Object.keys(BATCH_UNIT_GATES);
    names.add(name);
  }
  return [...names];
}

function jsonResult(payload: unknown, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * §5.1 — the profile rules of the single-note tools, in the handler too
 * (the transport applies them before the call; this is the net for any
 * other path, e.g. a Custom Tool step): a tool the client may not use, or
 * one turned off, refuses the batch; one that needs the owner's approval
 * needs this very call to be the approved one.
 */
async function unitToolRefusal(args: VaultBatchWriteArgs): Promise<ToolResult | null> {
  const units = batchUnitTools(args as unknown as Record<string, unknown>);
  let disabled: Set<string>;
  try {
    disabled = await getDisabledTools();
  } catch {
    // silent-swallow-ok: the transport read the same toggles for this call
    // (it would have failed first); the access rules below still apply.
    disabled = new Set();
  }
  const refuse = (tool: string, why: string) =>
    jsonResult(
      {
        success: false,
        error: "refused",
        tool,
        message: `This batch uses ${tool}, which this client cannot use: ${why} Nothing was written.`,
      },
      true
    );
  for (const name of units) {
    if (disabled.has(name)) return refuse(name, `the tool is turned off in Doggybrain.`);
  }
  const meta = getCallerMeta();
  if (!meta?.access) return null;
  const gate = toolGateContext(meta, { transport: true });
  let approval = false;
  for (const name of units) {
    const unit = BATCH_UNIT_GATES[name]!;
    const d = decideToolAccess(unit, gate, "vault");
    if (!d.allowed) {
      return refuse(
        name,
        accessRefusalText(name, d.reason, gate.access, meta.profileName ?? meta.profileId)
      );
    }
    if (d.approval) approval = true;
  }
  if (
    approval &&
    !takeApprovedExecution(VAULT_BATCH_WRITE, args as unknown as Record<string, unknown>)
  ) {
    return jsonResult(
      {
        success: false,
        error: "error_approval_required",
        message:
          "This batch uses a tool that needs the owner's approval for this client. Call vault_batch_write directly (not from a Custom Tool): the owner approves the whole batch once. Nothing was written.",
      },
      true
    );
  }
  return null;
}

// ── Arguments → operations ───────────────────────────────────────────

function field(o: OpArg, i: number, name: "path" | "content" | "from" | "to"): string {
  const v = o[name];
  if (typeof v !== "string" || (name !== "content" && v.trim() === "")) {
    throw new VaultBatchInvalidError(`Operation ${i + 1} (${o.op}) needs "${name}".`, i);
  }
  return v;
}

function refuseFields(o: OpArg, i: number, names: Array<keyof OpArg>): void {
  const extra = names.filter((n) => o[n] !== undefined);
  if (extra.length) {
    throw new VaultBatchInvalidError(
      `Operation ${i + 1} (${o.op}) does not take ${extra.map((n) => `"${n}"`).join(", ")}.`,
      i
    );
  }
}

/** The operations as the vault applies them (same order). */
export function batchOpsOf(args: VaultBatchWriteArgs): {
  ops: VaultBatchOp[];
  notes: string[];
} {
  const notes: string[] = [];
  if (!Array.isArray(args.ops))
    throw new VaultBatchInvalidError("ops must be a list of operations.");
  const ops = args.ops.map((o, i): VaultBatchOp => {
    if (o.op === "write" || o.op === "append") {
      const given = field(o, i, "path");
      const target = withMarkdownExtension(given);
      if (target.added)
        notes.push(`${given} saved as ${target.path} (notes use the .md extension).`);
      const content = field(o, i, "content");
      if (o.op === "write") {
        refuseFields(o, i, ["from", "to", "create_if_missing"]);
        return {
          op: "write",
          path: target.path,
          // TRU-03: as vault_write, model-written notes are tagged unless they declare one.
          content: ensureProvenance(content, "assistant"),
          ...(o.sha ? { expectedVersion: o.sha } : {}),
          ...(o.overwrite === true ? { overwrite: true } : {}),
        };
      }
      refuseFields(o, i, ["from", "to", "sha", "overwrite"]);
      return {
        op: "append",
        path: target.path,
        content,
        separator: APPEND_SEPARATOR,
        ...(o.create_if_missing === true ? { createIfMissing: true } : {}),
      };
    }
    if (o.op === "move") {
      refuseFields(o, i, ["path", "content", "sha", "create_if_missing"]);
      return {
        op: "move",
        from: field(o, i, "from"),
        to: field(o, i, "to"),
        ...(o.overwrite === true ? { overwrite: true } : {}),
      };
    }
    refuseFields(o, i, ["content", "from", "to", "create_if_missing"]);
    return {
      op: "delete",
      path: field(o, i, "path"),
      ...(o.sha ? { expectedVersion: o.sha } : {}),
      ...(o.overwrite === true ? { overwrite: true } : {}),
    };
  });
  return { ops, notes };
}

// ── The answer ────────────────────────────────────────────────────────

const ACTION: Record<VaultBatchOp["op"], string> = {
  write: "updated",
  append: "appended",
  move: "moved",
  delete: "deleted",
};

function shownResult(r: VaultBatchOpResult): Record<string, unknown> {
  return {
    op: r.op,
    ...(r.from !== undefined ? { from: r.from } : {}),
    path: r.path,
    status: r.status,
    ...(r.status === "applied"
      ? {
          action:
            r.op === "write" && r.created
              ? "created"
              : r.op === "append" && r.created
                ? "created"
                : ACTION[r.op],
        }
      : {}),
    ...(r.sha ? { sha: r.sha } : {}),
    ...(r.already ? { already: true } : {}),
    ...(r.overwrote ? { overwrote: r.overwrote } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}

function notAttempted(ops: VaultBatchOp[], failed: number | null = null, error?: string) {
  return ops.map((op, i) => ({
    op: op.op,
    ...(op.op === "move" ? { from: op.from } : {}),
    path: batchOpTarget(op),
    status: i === failed ? "failed" : "not_attempted",
    ...(i === failed && error ? { error } : {}),
  }));
}

function errorText(err: unknown): string {
  if (err instanceof McpToolError) return err.userMessage;
  return toMsg(err);
}

export async function handleVaultBatchWrite(args: VaultBatchWriteArgs): Promise<ToolResult> {
  const refused = await unitToolRefusal(args);
  if (refused) return refused;

  let ops: VaultBatchOp[];
  let notes: string[];
  try {
    ({ ops, notes } = batchOpsOf(args));
  } catch (err) {
    if (!(err instanceof VaultBatchInvalidError)) throw err;
    return jsonResult(
      { success: false, error: "invalid", message: `${err.message} Nothing was written.` },
      true
    );
  }

  const vault = getCallerVaultBackend();
  const atomic = vault.kind !== "drive";
  let outcome: VaultBatchOutcome;
  try {
    const opts = {
      message: args.message,
      // The pre-lot-A style message, kept when commits are authored by the token owner.
      ownerMessage: `Batch of ${ops.length} changes via Doggybrain`,
    };
    outcome = vault.batch ? await vault.batch(ops, opts) : await sequentialBatch(vault, ops, opts);
  } catch (err) {
    if (err instanceof VaultBatchWriteConflictError) {
      const first = err.conflicts[0]!;
      return jsonResult(
        {
          success: false,
          atomic,
          error: "conflict",
          message: `Nothing was written: ${err.conflicts.length} operation(s) touch notes you have not read at their current version, or that changed (first: operation ${first.index + 1}, "${first.error.details.path}").`,
          conduct:
            "Merge your changes into the current contents below, then call vault_batch_write again with the corrected operations: the notes shown whole now count as read, so the same batch goes through.",
          conflicts: err.conflicts.map((c) => ({
            op_index: c.index,
            op: c.op,
            ...writeConflictPayload(c.error),
          })),
          results: notAttempted(ops),
        },
        true
      );
    }
    if (err instanceof VaultBatchOpError) {
      return jsonResult(
        {
          success: false,
          atomic,
          error: "refused",
          op_index: err.index,
          message: `Nothing was written: operation ${err.index + 1} (${err.op}) is refused — ${errorText(err.reason)}`,
          results: notAttempted(ops, err.index, errorText(err.reason)),
        },
        true
      );
    }
    if (err instanceof VaultBatchInvalidError) {
      return jsonResult(
        {
          success: false,
          error: "invalid",
          ...(err.index !== null ? { op_index: err.index } : {}),
          message: `${err.message} Nothing was written.`,
        },
        true
      );
    }
    // A folder, a link or a submodule where an operation names a note (no client guard).
    if (err instanceof VaultPathKindError) {
      return jsonResult(
        {
          success: false,
          atomic,
          error: "refused",
          ...(err.index !== null ? { op_index: err.index } : {}),
          message: err.userMessage,
          results: notAttempted(ops, err.index, err.userMessage),
        },
        true
      );
    }
    // Refused before any operation ran (budget, the marking of an Asks first client's notes).
    if (err instanceof VaultZoneError || err instanceof VaultReorganizingError) {
      return jsonResult(
        {
          success: false,
          atomic,
          error: "refused",
          message: `Nothing was written: ${err.message}`,
          results: notAttempted(ops),
        },
        true
      );
    }
    // KV: the batch failed and notes changed by someone else since could not be put back.
    if (err instanceof VaultBatchRollbackError) {
      return jsonResult(
        {
          success: false,
          atomic: true,
          error: "failed",
          message: `${errorText(err.cause)} — the operations applied were undone, except on ${err.notRestored.length} note(s) another writer changed meanwhile: their change is kept.`,
          not_restored: err.notRestored,
          conduct: "Read the notes listed in not_restored before sending the batch again.",
          results: notAttempted(ops),
        },
        true
      );
    }
    // An atomic batch that failed wrote nothing (one commit on GitHub; undone on KV).
    if (atomic && err instanceof Error) {
      return jsonResult(
        {
          success: false,
          atomic: true,
          error: "failed",
          message: `Nothing was written: ${errorText(err)}`,
          results: notAttempted(ops),
        },
        true
      );
    }
    throw err;
  }

  const results = outcome.results.map(shownResult);
  const applied = outcome.results.filter((r) => r.status === "applied").length;
  const failed = outcome.results.find((r) => r.status === "failed");
  if (failed) {
    const index = outcome.results.indexOf(failed);
    return jsonResult(
      {
        success: false,
        atomic: false,
        error: "partial",
        message: `Google Drive has no multi-note transaction: ${applied} operation(s) applied, operation ${index + 1} (${failed.op} ${failed.path}) failed — ${failed.error ?? "error"} — and the rest was not attempted.`,
        conduct:
          "Fix the cause, then call vault_batch_write again with the same operations within the hour: the ones already applied are recognized and skipped.",
        results,
      },
      true
    );
  }
  return jsonResult({
    success: true,
    atomic: outcome.atomic,
    ...(outcome.commit ? { commit: outcome.commit } : {}),
    applied,
    results,
    ...(notes.length ? { notes } : {}),
    ...(outcome.warning ? { warning: outcome.warning } : {}),
  });
}

// ── BAT-04: one approval for the batch, readable ─────────────────────

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The first lines of a text, as ONE JSON-quoted line (a line inside cannot fake an operation). */
function firstLines(text: string, lines = 3, max = 240): string {
  const head = text
    .split(/\r\n|\r|\n|\u2028|\u2029/)
    .slice(0, lines)
    .join("\n");
  return oneLineJson(head.length > max ? `${head.slice(0, max)}…` : head);
}

/**
 * BAT-04 — what the owner approves: one line per operation (what, which
 * note, how big, the first lines of the text), in the order applied. The
 * stored arguments (executed as approved) stay in the details.
 */
export function describeVaultBatch(args: Record<string, unknown>): {
  text: string;
  details: Record<string, unknown>;
} {
  const ops = Array.isArray(args.ops) ? (args.ops as OpArg[]) : [];
  const counts = new Map<string, number>();
  const lines: string[] = [];
  ops.forEach((o, i) => {
    counts.set(o.op, (counts.get(o.op) ?? 0) + 1);
    const n = `${i + 1}.`;
    // The note as it will be saved ('.md' added to a write or append), and the conditions set.
    const note = (p: string | undefined) => oneLineJson(withMarkdownExtension(p ?? "").path);
    const flags: string[] = [];
    if (typeof o.sha === "string") flags.push(`only at version ${oneLineJson(o.sha.slice(0, 12))}`);
    if (o.op === "move") {
      if (o.overwrite) flags.push("replaces the note there");
      lines.push(
        `${n} move ${oneLineJson(o.from ?? "")} → ${oneLineJson(o.to ?? "")}${flags.length ? ` (${flags.join(", ")})` : ""}`
      );
    } else if (o.op === "delete") {
      if (o.overwrite) flags.push("even if unread");
      lines.push(
        `${n} delete ${oneLineJson(o.path ?? "")}${flags.length ? ` (${flags.join(", ")})` : ""}`
      );
    } else {
      const content = typeof o.content === "string" ? o.content : "";
      flags.unshift(size(Buffer.byteLength(content, "utf8")));
      if (o.op === "write" && o.overwrite) flags.push("replaces it even if unread");
      if (o.op === "append" && o.create_if_missing) flags.push("creates it if missing");
      const what = o.op === "write" ? "write" : "append to";
      lines.push(
        `${n} ${what} ${note(o.path)} (${flags.join(", ")})`,
        `   first lines: ${firstLines(content)}`
      );
    }
  });
  const summary = [...counts].map(([k, v]) => `${v} ${k}${v > 1 ? "s" : ""}`).join(", ");
  const head = `${ops.length} operation(s) on your notes, applied together (${summary}):`;
  const message = typeof args.message === "string" ? [`Message: ${oneLineJson(args.message)}`] : [];
  return {
    text: [head, ...lines, ...message].join("\n"),
    details: { operations: `${ops.length} (${summary})` },
  };
}
