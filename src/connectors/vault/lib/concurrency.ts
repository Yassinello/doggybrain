/**
 * Vault spec, lot A — "safe writes": the layer common to the three
 * storages (KV, GitHub, Drive) that the scoped wrapper (`./scoped.ts`) runs
 * around every write of an MCP client.
 *
 * §4.1 Concurrency (WRT-01, owner's decision 3). The server remembers which
 * version of each note each client has read:
 *
 *   1. `sha` given: unchanged (refused when the note moved); the refusal
 *      carries the current content.
 *   2. no `sha`, the note exists, and this client has NOT read it at its
 *      current version (never, forgotten, or an older version): refused
 *      (`VaultWriteConflictError`) with `current_sha`, the last writer and
 *      date when known, and the current content (whole up to 20 KB, else an
 *      excerpt). Content returned whole COUNTS AS READ: the same call made
 *      again goes through, without another read.
 *   3. no `sha`, read (or last written) by this client at its current
 *      version: the write goes through — with that version as the expected
 *      one, so a change made meanwhile is still caught.
 *   4. `overwrite: true`: case 2 lets the write through; traced in the
 *      audit; the answer says what was replaced (`overwrote`).
 *   5. the note does not exist: created — create-only, so a note created
 *      meanwhile by someone else is refused instead of replaced.
 *
 * Setting "Protect unread notes" off (Memory → Storage → Writes): case 2
 * behaves as case 4. The same rules apply to `vault_delete`, to the
 * destination `vault_move` replaces, and to `save_article` over an existing
 * note. `vault_append` passes the version it read (case 1) and retries
 * itself (WRT-03).
 *
 * Server memory (tenant KV, agent state: never exported nor restored):
 *   - `vault:seen:<client>:<hash(path)>` → version, 7 days — set by
 *     `vault_read`, `vault_batch_read`, the `vault://` resources, the
 *     refusals of case 2 (content returned whole) and the client's own
 *     writes. `<client>` is the device id, plus the client software when the
 *     transport identified it (two AI clients sharing one key do not share
 *     what they read). Bounded: one short key per note read, expiring.
 *   - `vault:lastwriter:<hash(path)>` → `{ client, label, version, date }`,
 *     30 days: who wrote a note last through Doggybrain (refusals, and the
 *     `author` of `vault_recent` on KV and Drive, WRT-07).
 *   - `vault:prev:<hash(path)>` → the version replaced or deleted without
 *     having been read (KV storage only, 7 days): `vault_read` with
 *     `previous: true` gives it back. GitHub keeps the history, Drive its
 *     revisions.
 *
 * WRT-04 / WRT-05 (owner's decision 2) — the commit identity, setting
 * "Commit author" (default: each AI client, existing instances included):
 * author `"<client> via Doggybrain" <client-<short id>@users.noreply.doggybrain.invalid>`,
 * committer left to GitHub (the token owner), message `<client>: <tool>
 * <path>` (≤ 72 characters) or the client's own message, and the trailers
 * `Doggybrain-Client: <id>` / `Doggybrain-Tool: <tool>`. "The token owner":
 * exactly the messages and author of before (no client name anywhere).
 */
import { createHash } from "node:crypto";
import { VaultConflictError, VaultNotFoundError } from "@/core/connector-errors";
import { getContextKVStore } from "@/core/request-context";
import type { KVStore } from "@/core/kv-store";
import { normalizeZonePath } from "@/core/vault-zones";
import { deviceDisplayName, hasDeviceName } from "@/core/device-name";
import { BRAND } from "@/core/constants/brand";
import { recordAuditEvent } from "@/core/audit";
import { getCallerMeta, type CallerMeta } from "@/core/token-scope";
import { readVaultWriteSettings, type VaultWriteSettings } from "@/core/vault-write-settings";
import type {
  CommitAuthor,
  MoveOptions,
  MoveResult,
  OverwroteInfo,
  RecentNote,
  VaultBackend,
  VaultBackendKind,
  VaultFile,
  WriteOptions,
  WriteResult,
} from "./backend";

export const SEEN_KEY_PREFIX = "vault:seen:";
export const LAST_WRITER_KEY_PREFIX = "vault:lastwriter:";
export const PREVIOUS_KEY_PREFIX = "vault:prev:";
export const SEEN_TTL_SECONDS = 7 * 24 * 3600;
export const LAST_WRITER_TTL_SECONDS = 30 * 24 * 3600;
export const PREVIOUS_TTL_SECONDS = 7 * 24 * 3600;
/** A refusal carries the whole note up to this size, else an excerpt. */
export const CONFLICT_CONTENT_MAX_BYTES = 20 * 1024;
const EXCERPT_CHARS = 4000;
/** WRT-05: commit subject length. */
export const COMMIT_SUBJECT_MAX = 72;
const LABEL_MAX = 60;
/** The label as it appears in a commit subject (the author keeps up to 60). */
const SUBJECT_LABEL_MAX = 32;
export const NOREPLY_DOMAIN = "users.noreply.doggybrain.invalid";

// ── Who writes ────────────────────────────────────────────────────────

export interface VaultWriter {
  /** Stable client id (device id, else token id): the `Doggybrain-Client` trailer. */
  id: string;
  /** What reads are remembered under: the id, plus the client software when known. */
  key: string;
  /** Owner-facing name of the client (one line, no `<>`, ≤ 60 characters). */
  label: string;
}

const ID_RE = /[^A-Za-z0-9_-]/g;

/** WRT-04: one line, without `<` `>` or control characters, at most 60 characters. */
export function cleanClientLabel(label: string): string {
  const one = label
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (one.length <= LABEL_MAX) return one || "Unnamed device";
  return `${one.slice(0, LABEL_MAX - 1).trimEnd()}…`;
}

/** The writer behind an MCP caller, or null (no token: server code, the owner on loopback). */
export function vaultWriterOf(meta: CallerMeta | null | undefined): VaultWriter | null {
  if (!meta || !meta.tokenId) return null;
  const id = (meta.deviceId ?? meta.tokenId).replace(ID_RE, "_").slice(0, 64) || "unknown";
  const ua = meta.client?.uaHash ?? null;
  const key = ua && /^[0-9a-f]{6,64}$/.test(ua) ? `${id}.${ua}` : id;
  const raw = hasDeviceName(meta.label)
    ? meta.label
    : meta.client?.name?.trim() || deviceDisplayName({ label: meta.label, tokenId: meta.tokenId });
  return { id, key, label: cleanClientLabel(raw) };
}

// ── Keys ──────────────────────────────────────────────────────────────

/** Stable hash of a vault path (compared after normalisation). */
export function pathHash(path: string): string {
  let p: string;
  try {
    p = normalizeZonePath(path);
  } catch {
    // silent-swallow-ok: hashed as given (the storage refuses a bad path).
    p = path.replace(/^(\.\/|\/)+/, "");
  }
  return createHash("sha256").update(p, "utf8").digest("hex").slice(0, 32);
}

export function seenKey(writer: Pick<VaultWriter, "key">, path: string): string {
  return `${SEEN_KEY_PREFIX}${writer.key}:${pathHash(path)}`;
}

function lastWriterKey(path: string): string {
  return `${LAST_WRITER_KEY_PREFIX}${pathHash(path)}`;
}

function previousKey(path: string): string {
  return `${PREVIOUS_KEY_PREFIX}${pathHash(path)}`;
}

const VERSION_RE = /^[0-9a-f]{16,64}$/i;

export async function rememberRead(
  kv: KVStore,
  writer: Pick<VaultWriter, "key">,
  path: string,
  version: string
): Promise<void> {
  if (!VERSION_RE.test(version)) return;
  await kv.set(seenKey(writer, path), version, SEEN_TTL_SECONDS);
}

export async function seenVersion(
  kv: KVStore,
  writer: Pick<VaultWriter, "key">,
  path: string
): Promise<string | null> {
  const v = await kv.get(seenKey(writer, path));
  return v && VERSION_RE.test(v) ? v : null;
}

export interface LastWriter {
  client: string;
  label: string;
  version: string;
  date: string;
}

function parseLastWriter(raw: string | null): LastWriter | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<LastWriter>;
    if (
      typeof v.client !== "string" ||
      typeof v.label !== "string" ||
      typeof v.version !== "string" ||
      typeof v.date !== "string"
    ) {
      return null;
    }
    return { client: v.client, label: v.label, version: v.version, date: v.date };
  } catch {
    // silent-swallow-ok: an unreadable record is no record.
    return null;
  }
}

export async function lastWriterOf(kv: KVStore, path: string): Promise<LastWriter | null> {
  return parseLastWriter(await kv.get(lastWriterKey(path)));
}

async function recordLastWriter(
  kv: KVStore,
  writer: VaultWriter,
  path: string,
  version: string
): Promise<void> {
  const value: LastWriter = {
    client: writer.id,
    label: writer.label,
    version,
    date: new Date().toISOString(),
  };
  await kv.set(lastWriterKey(path), JSON.stringify(value), LAST_WRITER_TTL_SECONDS);
}

/** KV storage: the version replaced or deleted without having been read (7 days). */
export interface PreviousVersion {
  path: string;
  sha: string;
  content: string;
  at: string;
  by: string;
}

export async function readPreviousVersion(
  path: string,
  kv: KVStore = getContextKVStore()
): Promise<PreviousVersion | null> {
  const raw = await kv.get(previousKey(path));
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PreviousVersion>;
    if (typeof v.content !== "string" || typeof v.sha !== "string") return null;
    return {
      path: typeof v.path === "string" ? v.path : path,
      sha: v.sha,
      content: v.content,
      at: typeof v.at === "string" ? v.at : "",
      by: typeof v.by === "string" ? v.by : "",
    };
  } catch {
    // silent-swallow-ok: an unreadable record is no record.
    return null;
  }
}

// ── Commit identity (WRT-04, WRT-05) ──────────────────────────────────

export function commitAuthorOf(writer: VaultWriter): CommitAuthor {
  const short =
    writer.id
      .replace(/[^A-Za-z0-9]/g, "")
      .toLowerCase()
      .slice(0, 8) || "unknown";
  return {
    name: `${writer.label} via ${BRAND.displayName}`,
    email: `client-${short}@${NOREPLY_DOMAIN}`,
  };
}

/** Shorten `s` to `max` characters by cutting its middle. */
function middleCut(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 1) return "…".slice(0, max);
  const head = Math.ceil((max - 1) / 2);
  const tail = max - 1 - head;
  return `${s.slice(0, head)}…${tail > 0 ? s.slice(s.length - tail) : ""}`;
}

/** WRT-05: `<client>: <tool> <path>`, at most 72 characters (the path is cut in the middle). */
export function defaultCommitSubject(label: string, tool: string, target: string): string {
  const who =
    label.length > SUBJECT_LABEL_MAX
      ? `${label.slice(0, SUBJECT_LABEL_MAX - 1).trimEnd()}…`
      : label;
  const prefix = `${who}: ${tool} `;
  return prefix + middleCut(target, Math.max(8, COMMIT_SUBJECT_MAX - prefix.length));
}

/** The commit message: the subject, a blank line, the trailers. */
export function commitMessageWithTrailers(
  subject: string,
  writer: VaultWriter,
  tool: string
): string {
  const s = subject.trim() || "Update";
  return `${s}\n\nDoggybrain-Client: ${writer.id}\nDoggybrain-Tool: ${tool}`;
}

interface Identity {
  message: string | undefined;
  author: CommitAuthor | undefined;
}

function identityFor(
  settings: VaultWriteSettings,
  writer: VaultWriter,
  tool: string,
  target: string,
  message: string | undefined,
  ownerMessage: string | undefined
): Identity {
  if (settings.commitAuthor === "owner") {
    // The switch: exactly as before lot A.
    return { message: message || ownerMessage, author: undefined };
  }
  const subject = message?.trim() ? message : defaultCommitSubject(writer.label, tool, target);
  return {
    message: commitMessageWithTrailers(subject, writer, tool),
    author: commitAuthorOf(writer),
  };
}

// ── Refusal ───────────────────────────────────────────────────────────

export type ConflictReason = "unread" | "changed" | "unread_destination";

export interface WriteConflictDetails {
  path: string;
  reason: ConflictReason;
  /** The note's version now (null: it no longer exists). */
  current_sha: string | null;
  /** Who changed it last through Doggybrain, and when — when known. */
  last_change: { by: string; at: string } | null;
  /** The current content: whole up to 20 KB, else an excerpt (`content_truncated`). */
  content: string | null;
  content_truncated: boolean;
  /** The content returned counts as read: the same call made again goes through. */
  counted_as_read: boolean;
  /** What to do next. */
  conduct: string;
}

const REASON_TEXT: Record<ConflictReason, string> = {
  unread:
    "you have not read this note at its current version (another client, the owner or an app may have changed it)",
  changed: "the note changed since the version (sha) you gave",
  unread_destination:
    "you have not read the note at the destination at its current version, and the move would replace it",
};

/**
 * WRT-01: a write refused because the client did not read the note at its
 * current version. A `VaultConflictError` (same code, retryable), with the
 * note's current state for the client.
 */
export class VaultWriteConflictError extends VaultConflictError {
  readonly details: WriteConflictDetails;
  constructor(details: WriteConflictDetails) {
    super(details.path);
    this.name = "VaultWriteConflictError";
    this.details = details;
    // McpToolError fields are readonly: shape the user-facing text here.
    Object.defineProperty(this, "userMessage", {
      value: `Nothing was written to "${details.path}": ${REASON_TEXT[details.reason]}.`,
    });
    Object.defineProperty(this, "recovery", { value: details.conduct });
  }
}

/** The JSON a tool answers for a refused write. */
export function writeConflictPayload(err: VaultWriteConflictError): Record<string, unknown> {
  const d = err.details;
  return {
    success: false,
    error: "conflict",
    reason: d.reason,
    message: err.userMessage,
    path: d.path,
    current_sha: d.current_sha,
    last_change: d.last_change,
    content: d.content,
    ...(d.content_truncated ? { content_truncated: true } : {}),
    counted_as_read: d.counted_as_read,
    conduct: d.conduct,
  };
}

/** A tool result for a refused write (`isError`), or null when `err` is something else. */
export function writeConflictResult(
  err: unknown
): { content: Array<{ type: "text"; text: string }>; isError: true } | null {
  if (!(err instanceof VaultWriteConflictError)) return null;
  return {
    content: [{ type: "text", text: JSON.stringify(writeConflictPayload(err), null, 2) }],
    isError: true,
  };
}

function conductFor(
  op: "write" | "delete" | "move",
  reason: ConflictReason,
  whole: boolean
): string {
  if (!whole) {
    return "The note is long: only an excerpt is shown. Read it with vault_read, then write again (or pass overwrite: true to replace it anyway).";
  }
  if (reason === "changed") {
    return "Merge your change into the current content above, then write again with sha: current_sha (or without sha: you now count as having read it).";
  }
  if (op === "delete") {
    return "Check the current content above. If it should still go, call vault_delete again: it now goes through.";
  }
  if (op === "move") {
    return "Check the note at the destination (content above). To replace it, call vault_move again with overwrite: true: it now goes through.";
  }
  return "Merge your change into the current content above and write again: the same call now goes through (you count as having read it). To replace the note without merging, pass overwrite: true.";
}

// ── The guard ─────────────────────────────────────────────────────────

export interface WriteGuardDeps {
  /** Default: the tenant's KV. */
  kv?: () => KVStore;
  /** Default: the tenant's `settings:vaultWrites`. */
  settings?: () => Promise<VaultWriteSettings>;
}

export interface WriteGuard {
  write(
    path: string,
    opts: WriteOptions | undefined,
    perform: (opts: WriteOptions) => Promise<WriteResult>
  ): Promise<WriteResult>;
  delete(
    path: string,
    opts: WriteOptions | undefined,
    perform: (opts: WriteOptions) => Promise<{ path: string }>
  ): Promise<{ path: string; overwrote?: OverwroteInfo }>;
  move(
    from: string,
    to: string,
    opts: MoveOptions | undefined,
    perform: (opts: MoveOptions) => Promise<MoveResult>
  ): Promise<MoveResult>;
  /** WRT-07: the client as the author of notes listed by `vault_recent` (KV, Drive). */
  recent(notes: RecentNote[]): Promise<RecentNote[]>;
}

/** Best effort: bookkeeping never fails a write that happened. */
async function quietly(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch {
    // silent-swallow-ok: the write itself succeeded; the server memory is a convenience.
  }
}

function recoverText(kind: VaultBackendKind, path: string, sha: string): string {
  if (kind === "github") {
    return `The replaced version is in the repository history (blob ${sha}): open the history of ${path} on GitHub.`;
  }
  if (kind === "drive") {
    return "Google Drive keeps the replaced version: open the file's version history (Manage versions) in Google Drive.";
  }
  return `Doggybrain keeps the replaced version for 7 days: read it with vault_read (path: "${path}", previous: true).`;
}

/**
 * The guard of one client's writes on `inner` (the storage as the scoped
 * wrapper sees it). `writer === null` (no token) returns null: no guard.
 */
export function createWriteGuard(
  inner: VaultBackend,
  writer: VaultWriter,
  deps: WriteGuardDeps = {}
): WriteGuard {
  const kvOf = deps.kv ?? (() => getContextKVStore());
  let settingsP: Promise<VaultWriteSettings> | null = null;
  const settings = (): Promise<VaultWriteSettings> =>
    (settingsP ??= (deps.settings ?? (() => readVaultWriteSettings(kvOf())))());

  async function readCurrent(path: string): Promise<VaultFile | null> {
    try {
      return await inner.read(path);
    } catch (err) {
      if (err instanceof VaultNotFoundError) return null;
      throw err;
    }
  }

  async function refusal(
    op: "write" | "delete" | "move",
    path: string,
    reason: ConflictReason,
    known?: VaultFile | null
  ): Promise<VaultWriteConflictError> {
    const kv = kvOf();
    const current = known !== undefined ? known : await readCurrent(path).catch(() => null);
    let lastChange: WriteConflictDetails["last_change"] = null;
    if (current) {
      const lw = await lastWriterOf(kv, path).catch(() => null);
      if (lw && lw.version === current.sha) lastChange = { by: lw.label, at: lw.date };
    }
    const whole = current
      ? Buffer.byteLength(current.content, "utf8") <= CONFLICT_CONTENT_MAX_BYTES
      : true;
    if (current && whole) await quietly(() => rememberRead(kv, writer, path, current.sha));
    return new VaultWriteConflictError({
      path,
      reason,
      current_sha: current?.sha ?? null,
      last_change: lastChange,
      content: current ? (whole ? current.content : current.content.slice(0, EXCERPT_CHARS)) : null,
      content_truncated: Boolean(current) && !whole,
      counted_as_read: Boolean(current) && whole,
      conduct: current
        ? conductFor(op, reason, whole)
        : "The note no longer exists. Check with vault_list or vault_search before writing it again.",
    });
  }

  /** Case 2 let through (overwrite: true, or protection off): trace it, keep what is replaced. */
  async function overwriting(
    op: "write" | "delete" | "move",
    path: string,
    current: VaultFile,
    tool: string,
    forced: boolean
  ): Promise<OverwroteInfo> {
    const kv = kvOf();
    const lw = await lastWriterOf(kv, path).catch(() => null);
    const known = lw && lw.version === current.sha ? lw : null;
    if (inner.kind === "kv") {
      const prev: PreviousVersion = {
        path,
        sha: current.sha,
        content: current.content,
        at: new Date().toISOString(),
        by: writer.label,
      };
      await quietly(() => kv.set(previousKey(path), JSON.stringify(prev), PREVIOUS_TTL_SECONDS));
    }
    recordAuditEvent({
      deviceId: writer.id,
      kind: "tool_call",
      tool,
      effect: "memory",
      outcome: op === "delete" ? "deleted_unread" : "overwrote_unread",
      target: path,
      reason: forced ? "overwrite" : "protection_off",
    });
    return {
      by: known?.label ?? null,
      at: known?.date ?? null,
      previous_sha: current.sha,
      recover: recoverText(inner.kind, path, current.sha),
    };
  }

  async function afterWrite(path: string, version: string, seen: boolean): Promise<void> {
    const kv = kvOf();
    await quietly(async () => {
      await recordLastWriter(kv, writer, path, version);
      if (seen) await rememberRead(kv, writer, path, version);
    });
  }

  return {
    async write(path, opts = {}, perform) {
      const tool = opts.tool || "vault_write";
      const s = await settings();
      const id = identityFor(s, writer, tool, path, opts.message, opts.ownerMessage);
      const base: WriteOptions = {
        ...(id.message !== undefined ? { message: id.message } : {}),
        ...(id.author ? { author: id.author } : {}),
      };
      const kv = kvOf();

      // Case 1: the caller names the version it read.
      if (opts.expectedVersion) {
        const before =
          tool === "vault_append" ? await seenVersion(kv, writer, path).catch(() => null) : null;
        let result: WriteResult;
        try {
          result = await perform({ ...base, expectedVersion: opts.expectedVersion });
        } catch (err) {
          // vault_append re-reads and retries itself (WRT-03).
          if (err instanceof VaultConflictError && tool !== "vault_append") {
            throw await refusal("write", path, "changed");
          }
          throw err;
        }
        // An append does not show the note: it stays "read" only if it was.
        const seen = tool === "vault_append" ? before === opts.expectedVersion : true;
        await afterWrite(result.path, result.sha, seen);
        return result;
      }

      // Case 5: a new note — never replace one created meanwhile.
      const current = opts.createOnly ? null : await readCurrent(path);
      if (!current) {
        let result: WriteResult;
        try {
          result = await perform({ ...base, createOnly: true });
        } catch (err) {
          if (err instanceof VaultConflictError && !opts.createOnly) {
            throw await refusal("write", path, "unread");
          }
          throw err;
        }
        await afterWrite(result.path, result.sha, true);
        return result;
      }

      // Cases 2, 3, 4.
      const seen = await seenVersion(kv, writer, path);
      let overwrote: OverwroteInfo | undefined;
      if (seen !== current.sha) {
        if (!opts.overwrite && s.protectUnread)
          throw await refusal("write", path, "unread", current);
        overwrote = await overwriting("write", path, current, tool, Boolean(opts.overwrite));
      }
      let result: WriteResult;
      try {
        result = await perform({ ...base, expectedVersion: current.sha });
      } catch (err) {
        if (err instanceof VaultConflictError) throw await refusal("write", path, "changed");
        throw err;
      }
      await afterWrite(result.path, result.sha, true);
      return overwrote ? { ...result, overwrote } : result;
    },

    async delete(path, opts = {}, perform) {
      const tool = opts.tool || "vault_delete";
      const s = await settings();
      const id = identityFor(s, writer, tool, path, opts.message, opts.ownerMessage);
      const base: WriteOptions = {
        ...(id.message !== undefined ? { message: id.message } : {}),
        ...(id.author ? { author: id.author } : {}),
      };
      const kv = kvOf();
      let expected = opts.expectedVersion;
      let overwrote: OverwroteInfo | undefined;
      if (!expected) {
        const current = await readCurrent(path);
        if (!current) throw new VaultNotFoundError(path);
        const seen = await seenVersion(kv, writer, path);
        if (seen !== current.sha) {
          if (!opts.overwrite && s.protectUnread) {
            throw await refusal("delete", path, "unread", current);
          }
          overwrote = await overwriting("delete", path, current, tool, Boolean(opts.overwrite));
        }
        expected = current.sha;
      }
      let result: { path: string };
      try {
        result = await perform({ ...base, expectedVersion: expected });
      } catch (err) {
        if (err instanceof VaultConflictError) throw await refusal("delete", path, "changed");
        throw err;
      }
      await quietly(async () => {
        await kv.delete(seenKey(writer, path));
        await kv.delete(lastWriterKey(path));
      });
      return overwrote ? { ...result, overwrote } : result;
    },

    async move(from, to, opts = {}, perform) {
      const tool = "vault_move";
      const s = await settings();
      const id = identityFor(s, writer, tool, `${from} → ${to}`, opts.message, opts.ownerMessage);
      const kv = kvOf();
      // The moved note keeps its version: what this client knew of it follows it.
      const source = await readCurrent(from);
      if (!source) throw new VaultNotFoundError(from);
      let overwrote: OverwroteInfo | undefined;
      if (opts.overwrite) {
        const dest = await readCurrent(to);
        if (dest) {
          const seen = await seenVersion(kv, writer, to);
          if (seen !== dest.sha) {
            if (s.protectUnread) throw await refusal("move", to, "unread_destination", dest);
            overwrote = await overwriting("move", to, dest, tool, false);
          }
        }
      }
      const result = await perform({
        ...(opts.overwrite !== undefined ? { overwrite: opts.overwrite } : {}),
        ...(id.message !== undefined ? { message: id.message } : {}),
        ...(id.author ? { author: id.author } : {}),
      });
      await quietly(async () => {
        const knew = (await seenVersion(kv, writer, from)) === source.sha;
        await recordLastWriter(kv, writer, to, source.sha);
        if (knew) await rememberRead(kv, writer, to, source.sha);
        else await kv.delete(seenKey(writer, to));
        if (result.deleteError === undefined) {
          await kv.delete(seenKey(writer, from));
          await kv.delete(lastWriterKey(from));
        }
      });
      return overwrote ? { ...result, overwrote } : result;
    },

    recent: (notes) => attachRecentAuthors(notes, inner.kind, kvOf, settings),
  };
}

/**
 * WRT-07: on KV and Drive, `vault_recent` names the client that wrote a
 * note last (when its recorded version is still the note's), as GitHub
 * does through the commit author. The internal `version` is dropped.
 */
export async function attachRecentAuthors(
  notes: RecentNote[],
  kind: VaultBackendKind,
  kvOf: () => KVStore = () => getContextKVStore(),
  settings: () => Promise<VaultWriteSettings> = () => readVaultWriteSettings(kvOf())
): Promise<RecentNote[]> {
  const strip = (n: RecentNote): RecentNote => {
    const { version: _v, ...rest } = n;
    return rest;
  };
  if (kind === "github" || notes.every((n) => !n.version)) return notes.map(strip);
  let writers: Array<LastWriter | null>;
  try {
    if ((await settings()).commitAuthor === "owner") return notes.map(strip);
    const kv = kvOf();
    const keys = notes.map((n) => lastWriterKey(n.path));
    const raws = kv.mget ? await kv.mget(keys) : await Promise.all(keys.map((k) => kv.get(k)));
    writers = raws.map(parseLastWriter);
  } catch {
    // silent-swallow-ok: the listing keeps the storage's own author.
    return notes.map(strip);
  }
  return notes.map((n, i) => {
    const w = writers[i];
    const out = strip(n);
    if (w && n.version && w.version === n.version) {
      out.author = `${w.label} via ${BRAND.displayName}`;
    }
    return out;
  });
}

/**
 * WRT-01: what `vault_read`, `vault_batch_read` and the `vault://`
 * resources call after a read — the current MCP client has now read this
 * version. Best effort, never fails the read.
 */
export async function rememberCallerRead(
  file: Pick<VaultFile, "path" | "sha">,
  kv?: KVStore
): Promise<void> {
  const writer = vaultWriterOf(getCallerMeta());
  if (!writer) return;
  await quietly(() => rememberRead(kv ?? getContextKVStore(), writer, file.path, file.sha));
}
