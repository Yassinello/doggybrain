/**
 * Vault spec lot B (§5.1, BAT-04) at the REAL transport (auth step, token
 * scope, KV, access gate, approval store, audit). Only the registry is a
 * deterministic vault pack: the four single-note tools and
 * `vault_batch_write` with its real `composedOf` and approval text (the
 * handlers record what ran; the vault itself is tested in
 * src/connectors/vault/lib/__tests__/vault-lot-b.test.ts).
 *
 *   - the rule of a batch is the strictest of its own and its single
 *     tools': a blocked or refused single tool refuses the batch that uses
 *     it (and only that one), at every level;
 *   - a single tool under approval puts the whole batch under ONE approval
 *     (the listing offers preview_id), with one readable line per
 *     operation; once approved, the STORED batch runs once and arguments
 *     passed then are ignored;
 *   - the audit names the batch by its size, never its content.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const MCP_URL = "https://kebab.test/api/mcp";

const ran: { tool: string; args: Record<string, unknown> }[] = [];

const { overrides, mod } = vi.hoisted(() => ({
  overrides: new Map<string, Record<string, unknown>>(),
  /** The real tool module, loaded in beforeAll (it imports the registry: not in the mock factory). */
  mod: {} as { batch?: typeof import("@/connectors/vault/tools/vault-batch-write") },
}));

vi.mock("@/core/token-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/core/token-scope")>();
  return {
    ...actual,
    resolveCallerMeta: async (...args: Parameters<typeof actual.resolveCallerMeta>) => {
      const meta = await actual.resolveCallerMeta(...args);
      return { ...meta, ...(overrides.get(args[0] ?? "") ?? {}) };
    },
  };
});

vi.mock("@/core/registry", async () => {
  const { z } = await import("zod");
  const record = (name: string) => async (args: Record<string, unknown>) => {
    ran.push({ tool: name, args });
    return { content: [{ type: "text" as const, text: JSON.stringify({ success: true }) }] };
  };
  // The flags of the single tools (vault-lot-b.test.ts checks BATCH_UNIT_GATES equals the manifest's).
  const UNITS: Record<string, Record<string, unknown>> = {
    vault_write: { destructive: true, memoryWrite: true, effect: "memory" },
    vault_append: { destructive: true, memoryWrite: true, effect: "memory" },
    vault_move: { destructive: true, memoryWrite: true, effect: "memory" },
    vault_delete: { destructive: true, effect: "open" },
  };
  const main = {
    id: "vault",
    label: "Memory Vault",
    description: "test",
    requiredEnvVars: [] as string[],
    tools: [
      ...Object.entries(UNITS).map(([name, flags]) => ({
        name,
        description: `Test ${name}.`,
        schema: { path: z.string().optional() },
        handler: record(name),
        ...flags,
      })),
      {
        name: "vault_batch_write",
        description: "Test batch.",
        schema: {
          ops: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
          message: z.string().optional(),
        },
        handler: record("vault_batch_write"),
        destructive: true,
        memoryWrite: true,
        effect: "memory",
        composedOf: {
          tools: Object.keys(UNITS),
          of: (args: Record<string, unknown>) => mod.batch!.batchUnitTools(args),
        },
        approvalSummary: (args: Record<string, unknown>) => mod.batch!.describeVaultBatch(args),
      },
    ],
  };
  const packs = async () => [{ manifest: main, enabled: true, reason: "active" }];
  return {
    getEnabledPacksLazy: packs,
    logRegistryState: async () => undefined,
    resolveRegistryAsync: packs,
    isCoreConnector: (id: string) => ["skills", "admin"].includes(id),
    getKnownConnectorIds: () => ["vault", "skills", "admin"],
    CORE_CONNECTOR_IDS: ["skills", "admin"],
    ALL_CONNECTOR_LOADERS: [],
  };
});

type JsonRpc = { result?: Record<string, unknown>; error?: { code: number; message: string } };

let POST: (req: Request) => Promise<Response>;
let tmp: string;
let kv: { set(k: string, v: string): Promise<void> };
let idOf: (token: string) => string;
let approvals: typeof import("@/core/approvals");
let audit: typeof import("@/core/audit");

async function readRpc(res: Response): Promise<JsonRpc> {
  const body = await res.text();
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = body
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(data[data.length - 1]!) as JsonRpc;
  }
  return JSON.parse(body) as JsonRpc;
}

let nextId = 1;
function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  return POST(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    })
  );
}

async function listTools(token: string) {
  const msg = await readRpc(await rpc(token, "tools/list"));
  return (msg.result?.tools ?? []) as Array<{
    name: string;
    description: string;
    inputSchema: { properties?: Record<string, unknown> };
  }>;
}

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const msg = await readRpc(await rpc(token, "tools/call", { name, arguments: args }));
  const result = (msg.result ?? {}) as { isError?: boolean; content?: { text?: string }[] };
  const text = result.content?.[0]?.text ?? msg.error?.message ?? "";
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { isError: result.isError === true || msg.error !== undefined, body, text };
}

const TOKENS = {
  full: "batch-full-token",
  memory: "batch-memory-token",
  assist: "batch-assist-token",
};

const ENV: Record<string, string> = {
  MCP_AUTH_TOKEN: Object.values(TOKENS).join(","),
  ADMIN_AUTH_TOKEN: "batch-suite-admin-token",
  MYMCP_RATE_LIMIT_ENABLED: "false",
  KEBAB_PUBLIC_URL: "https://kebab.test",
};
const savedEnv: Record<string, string | undefined> = {};

async function setEntry(token: string, entry: Record<string, unknown>): Promise<void> {
  await kv.set(
    `devices:${idOf(token)}`,
    JSON.stringify({ label: "Client", createdAt: "2026-11-01T00:00:00.000Z", ...entry })
  );
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kebab-batch-"));
  ENV.MYMCP_KV_PATH = path.join(tmp, "kv.json");
  for (const [k, v] of Object.entries(ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  const kvStore = await import("@/core/kv-store");
  kvStore.resetKVStoreCache();
  kv = kvStore.getKVStore();
  const { __resetFirstRunForTests } = await import("@/core/first-run");
  __resetFirstRunForTests();
  idOf = (await import("@/core/auth")).tokenId;
  approvals = await import("@/core/approvals");
  audit = await import("@/core/audit");
  mod.batch = await import("@/connectors/vault/tools/vault-batch-write");
  const route = await import("../../app/api/[transport]/route");
  POST = route.POST as (req: Request) => Promise<Response>;
}, 30_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(async () => {
  ran.length = 0;
  overrides.clear();
  delete process.env.KEBAB_APPROVAL_MODE;
  await setEntry(TOKENS.full, { access: "full", deviceId: "dev_batch_full" });
  await setEntry(TOKENS.memory, { access: "memory", deviceId: "dev_batch_mem" });
  await setEntry(TOKENS.assist, {
    access: "assist",
    deviceId: "dev_batch_cos",
    vaultWrite: ["Captain/"],
  });
});

const writes = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    op: "write",
    path: `Notes/n${i}.md`,
    content: `# Note ${i}\nbody`,
  }));

describe("§5.1 — the strictest rule: the batch's and its single tools'", () => {
  it("a blocked single tool refuses the batch that uses it, before anything runs", async () => {
    overrides.set(idOf(TOKENS.full), { rules: { vault_delete: "blocked" } });
    const r = await call(TOKENS.full, "vault_batch_write", {
      ops: [...writes(1), { op: "delete", path: "Notes/old.md" }],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/vault_batch_write is refused: one of its operations uses vault_delete/);
    expect(ran).toEqual([]);
    // Without a delete, the batch runs.
    const ok = await call(TOKENS.full, "vault_batch_write", { ops: writes(2) });
    expect(ok.isError).toBe(false);
    expect(ran.map((x) => x.tool)).toEqual(["vault_batch_write"]);
  });

  it("a level that may not delete (memory) or Asks first cannot delete through a batch", async () => {
    for (const token of [TOKENS.memory, TOKENS.assist]) {
      const r = await call(token, "vault_batch_write", {
        ops: [{ op: "delete", path: "Captain/old.md" }],
      });
      expect(r.isError, token).toBe(true);
      expect(r.text).toMatch(/vault_delete/);
    }
    expect(ran).toEqual([]);
    const ok = await call(TOKENS.assist, "vault_batch_write", {
      ops: [{ op: "append", path: "Captain/log.md", content: "x" }],
    });
    expect(ok.isError).toBe(false);
    expect(ran.map((x) => x.tool)).toEqual(["vault_batch_write"]);
  });

  it("the batch's own rule applies too", async () => {
    overrides.set(idOf(TOKENS.full), { rules: { vault_batch_write: "blocked" } });
    const r = await call(TOKENS.full, "vault_batch_write", { ops: writes(1) });
    expect(r.isError).toBe(true);
    expect(ran).toEqual([]);
  });
});

describe("BAT-04 — one approval for the whole batch", () => {
  it("a single tool under approval: one preview for 10 operations, readable; the stored batch runs once", async () => {
    overrides.set(idOf(TOKENS.full), { rules: { vault_write: "approval" } });
    const listed = (await listTools(TOKENS.full)).find((t) => t.name === "vault_batch_write")!;
    expect(Object.keys(listed.inputSchema.properties ?? {})).toContain("preview_id");

    const ops = writes(10);
    const first = await call(TOKENS.full, "vault_batch_write", { ops, message: "Tidy" });
    expect(first.body).toMatchObject({ approval_required: true, executed: false });
    expect(ran).toEqual([]);
    const id = String(first.body.preview_id);
    const rec = (await approvals.getPreview(id))!;
    expect(rec.tool).toBe("vault_batch_write");
    expect(rec.payload.args).toEqual({ ops, message: "Tidy" });
    const lines = String(rec.summary.text).split("\n");
    expect(lines[0]).toBe("10 operation(s) on your notes, applied together (10 writes):");
    expect(lines.filter((l) => /^\d+\. write "Notes\/n\d\.md"/.test(l))).toHaveLength(10);
    expect(rec.summary.details).toMatchObject({ operations: "10 (10 writes)" });
    // One preview only, in the Inbox.
    expect(
      (await approvals.listApprovalIndex()).filter((e) => e.tool === "vault_batch_write")
    ).toHaveLength(1);

    await approvals.decide(id, "approve");
    const exec = await call(TOKENS.full, "vault_batch_write", {
      preview_id: id,
      ops: [{ op: "delete", path: "Notes/everything.md" }],
    });
    expect(exec.isError).toBe(false);
    expect(ran).toEqual([{ tool: "vault_batch_write", args: { ops, message: "Tidy" } }]);
    expect(exec.body).toMatchObject({
      approval: { preview_id: id, ignored_arguments: ["ops"] },
    });
    // (The schema still needs ops: a client sends them again; they are ignored.)
    const again = await call(TOKENS.full, "vault_batch_write", { preview_id: id, ops: writes(1) });
    expect(again.body.error).toBe("error_approval_already_used");
    expect(ran).toHaveLength(1);
  });

  it("the call with preview_id is gated on the STORED operations, not the ones it carries", async () => {
    overrides.set(idOf(TOKENS.full), {
      rules: { vault_write: "approval", vault_delete: "blocked" },
    });
    const first = await call(TOKENS.full, "vault_batch_write", { ops: writes(2) });
    const id = String(first.body.preview_id);
    await approvals.decide(id, "approve");
    // Arguments carrying a blocked delete do not refuse what was approved, nor run.
    const exec = await call(TOKENS.full, "vault_batch_write", {
      preview_id: id,
      ops: [{ op: "delete", path: "Notes/x.md" }],
    });
    expect(exec.isError).toBe(false);
    expect(ran).toEqual([{ tool: "vault_batch_write", args: { ops: writes(2) } }]);
    // An unknown preview id is refused by the approval gate; nothing runs.
    const unknown = await call(TOKENS.full, "vault_batch_write", {
      preview_id: "0".repeat(32),
      ops: writes(1),
    });
    expect(unknown.body.error).toBe("error_approval_not_found");
    expect(ran).toHaveLength(1);
  });

  it("no single tool under approval: no preview, the batch runs", async () => {
    overrides.set(idOf(TOKENS.full), { rules: { vault_delete: "approval" } });
    const listed = (await listTools(TOKENS.full)).find((t) => t.name === "vault_batch_write")!;
    // The listing offers preview_id (a delete would need it)…
    expect(Object.keys(listed.inputSchema.properties ?? {})).toContain("preview_id");
    // …but a batch without a delete runs at once.
    const r = await call(TOKENS.full, "vault_batch_write", { ops: writes(2) });
    expect(r.body.approval_required).toBeUndefined();
    expect(ran.map((x) => x.tool)).toEqual(["vault_batch_write"]);
  });

  it("the audit names the batch by its size, never its content", async () => {
    overrides.set(idOf(TOKENS.full), { rules: { vault_write: "approval" } });
    await call(TOKENS.full, "vault_batch_write", { ops: writes(3) });
    await audit.flushAuditWrites();
    const events = await audit.listAuditEvents({ deviceId: "dev_batch_full" });
    const ev = events.find((e) => e.kind === "tool_call" && e.tool === "vault_batch_write")!;
    expect(ev.target).toBe("batch of 3");
    expect(JSON.stringify(events)).not.toMatch(/# Note/);
  });
});
