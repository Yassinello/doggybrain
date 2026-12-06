/**
 * Vault spec lot D (RUL-02) at the REAL transport (auth step, token scope,
 * KV, access gate, approval store, audit). The registry is a deterministic
 * vault pack whose `vault_write` declares its real `vaultTargets`; its
 * handler records what ran and whether the scoped wrapper would let the
 * path through (`isApprovedVaultTarget`) — the vault itself is tested in
 * src/connectors/vault/lib/__tests__/vault-lot-d.test.ts.
 *
 *   - no rule: tools/list and calls exactly as before (no preview_id);
 *   - an `approval` rule (instance, or the profile's own) puts a call that
 *     touches its paths through the one approval path: preview, approve,
 *     the STORED arguments run once, inside an approved execution for
 *     their paths; a call elsewhere runs at once;
 *   - an Asks first client gets no link (the owner decides in the Inbox).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const MCP_URL = "https://kebab.test/api/mcp";

const ran: { tool: string; args: Record<string, unknown>; approved: boolean }[] = [];

const { overrides } = vi.hoisted(() => ({
  overrides: new Map<string, Record<string, unknown>>(),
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
  const { vaultWriteTargets } = await import("@/connectors/vault/lib/targets");
  const { isApprovedVaultTarget } = await import("@/core/vault-rules-store");
  const main = {
    id: "vault",
    label: "Memory Vault",
    description: "test",
    requiredEnvVars: [] as string[],
    tools: [
      {
        name: "vault_write",
        description: "Test vault_write.",
        schema: { path: z.string(), content: z.string() },
        handler: async (args: Record<string, unknown>) => {
          const [target] = vaultWriteTargets(args);
          ran.push({ tool: "vault_write", args, approved: isApprovedVaultTarget(target!) });
          return { content: [{ type: "text" as const, text: JSON.stringify({ success: true }) }] };
        },
        destructive: true,
        memoryWrite: true,
        effect: "memory",
        vaultTargets: vaultWriteTargets,
      },
      {
        name: "vault_read",
        description: "Test vault_read.",
        schema: { path: z.string() },
        handler: async () => ({ content: [{ type: "text" as const, text: "{}" }] }),
        destructive: false,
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
let kv: { set(k: string, v: string): Promise<void>; delete(k: string): Promise<unknown> };
let idOf: (token: string) => string;
let approvals: typeof import("@/core/approvals");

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

const TOKENS = { full: "rules-full-token", assist: "rules-assist-token" };

const ENV: Record<string, string> = {
  MCP_AUTH_TOKEN: Object.values(TOKENS).join(","),
  ADMIN_AUTH_TOKEN: "rules-suite-admin-token",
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

async function setRules(rules: unknown[]): Promise<void> {
  await kv.set("settings:vaultRules", JSON.stringify({ rules, updatedAt: "2026-12-05T00:00:00Z" }));
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kebab-rules-"));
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
  await kv.delete("settings:vaultRules");
  await setEntry(TOKENS.full, { access: "full", deviceId: "dev_rules_full" });
  await setEntry(TOKENS.assist, {
    access: "assist",
    deviceId: "dev_rules_cos",
    vaultWrite: ["Captain/"],
  });
});

describe("RUL-02 — approval paths at the transport", () => {
  it("no rule: no preview_id offered, the call runs at once (unchanged)", async () => {
    const listed = (await listTools(TOKENS.full)).find((t) => t.name === "vault_write")!;
    expect(Object.keys(listed.inputSchema.properties ?? {})).not.toContain("preview_id");
    const r = await call(TOKENS.full, "vault_write", { path: "Clients/acme", content: "x" });
    expect(r.isError).toBe(false);
    expect(ran).toEqual([
      { tool: "vault_write", args: { path: "Clients/acme", content: "x" }, approved: false },
    ]);
  });

  it("an instance approval rule: preview, approve, the STORED arguments run once, approved for their path", async () => {
    await setRules([{ match: "Clients/**", mode: "approval" }]);
    const listed = (await listTools(TOKENS.full)).find((t) => t.name === "vault_write")!;
    expect(Object.keys(listed.inputSchema.properties ?? {})).toContain("preview_id");

    // Elsewhere: runs at once, not approved (the wrapper has nothing to let through).
    const free = await call(TOKENS.full, "vault_write", { path: "Notes/a", content: "n" });
    expect(free.body.approval_required).toBeUndefined();
    expect(ran).toEqual([
      { tool: "vault_write", args: { path: "Notes/a", content: "n" }, approved: false },
    ]);
    ran.length = 0;

    const first = await call(TOKENS.full, "vault_write", { path: "Clients/acme", content: "v1" });
    expect(first.body).toMatchObject({ approval_required: true, executed: false });
    expect(ran).toEqual([]);
    const id = String(first.body.preview_id);
    expect((await approvals.getPreview(id))!.payload.args).toEqual({
      path: "Clients/acme",
      content: "v1",
    });
    await approvals.decide(id, "approve");
    const exec = await call(TOKENS.full, "vault_write", {
      preview_id: id,
      path: "Elsewhere/x",
      content: "other",
    });
    expect(exec.isError).toBe(false);
    expect(ran).toEqual([
      { tool: "vault_write", args: { path: "Clients/acme", content: "v1" }, approved: true },
    ]);
    const again = await call(TOKENS.full, "vault_write", {
      preview_id: id,
      path: "Clients/acme",
      content: "v1",
    });
    expect(again.body.error).toBe("error_approval_already_used");
    expect(ran).toHaveLength(1);
  });

  it("the profile's own approval rule applies to its clients only", async () => {
    overrides.set(idOf(TOKENS.full), {
      vaultRules: [{ match: "Clients/**", mode: "approval" }],
      profileName: "Work",
      profileId: "work",
    });
    const first = await call(TOKENS.full, "vault_write", { path: "Clients/acme", content: "x" });
    expect(first.body).toMatchObject({ approval_required: true });
    expect(ran).toEqual([]);
  });

  it("Asks first: the approval goes to the Inbox, no link to the agent", async () => {
    await setRules([{ match: "Captain/rules.md", mode: "approval" }]);
    const first = await call(TOKENS.assist, "vault_write", {
      path: "Captain/rules.md",
      content: "new rules",
    });
    expect(first.body).toMatchObject({ approval_required: true });
    expect(JSON.stringify(first.body)).not.toMatch(/https:\/\/kebab\.test\/approve/);
    expect(ran).toEqual([]);
    const id = String(first.body.preview_id);
    await approvals.decide(id, "approve");
    const exec = await call(TOKENS.assist, "vault_write", {
      preview_id: id,
      path: "Captain/rules.md",
      content: "ignored",
    });
    expect(exec.isError).toBe(false);
    expect(ran).toEqual([
      {
        tool: "vault_write",
        args: { path: "Captain/rules.md", content: "new rules" },
        approved: true,
      },
    ]);
  });
});
