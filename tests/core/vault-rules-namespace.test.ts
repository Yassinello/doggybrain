/**
 * Vault spec lot D, security review — the namespace that governs a vault
 * (finding 4) and the fail-closed listing of the hidden work folders
 * (finding 7).
 *
 *   - A tenant header (legacy token, main key) reaching the root's vault — a
 *     GitHub repository set in the host's environment — is governed by the
 *     ROOT's instance rules and hidden folders, never by the tenant's
 *     (empty) ones. A vault the tenant owns (KV, Drive, a repository it
 *     saved) keeps the tenant's rules and hides nothing of the root's.
 *   - A stored profile that cannot be read refuses the listing of the
 *     hidden work folders, instead of being skipped (fail closed).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { makeMemoryKV } from "../helpers/memory-kv";

const root = makeMemoryKV();
const tenant = makeMemoryKV();
const h = vi.hoisted(() => ({
  tenantId: null as string | null,
  kind: "github" as "github" | "kv" | "drive",
  source: "env" as "env" | "connectors" | "setting" | null,
}));

vi.mock("@/core/kv-store", async (orig) => ({
  ...(await orig<typeof import("@/core/kv-store")>()),
  getKVStore: () => root.kv,
  getTenantKVStore: (t: string | null) => (t === null ? root.kv : tenant.kv),
}));
vi.mock("@/core/request-context", async (orig) => ({
  ...(await orig<typeof import("@/core/request-context")>()),
  getContextKVStore: () => (h.tenantId === null ? root.kv : tenant.kv),
  getCurrentTenantId: () => h.tenantId,
}));
vi.mock("@/connectors/vault/lib/select", async (orig) => ({
  ...(await orig<typeof import("@/connectors/vault/lib/select")>()),
  resolveVaultBackendKind: () => ({ kind: h.kind, reason: "setting", githubConfigured: true }),
  githubStorageTarget: () =>
    h.source === null
      ? null
      : { pat: "t", repo: "me/notes", branch: "main", root: "", source: h.source },
}));

import { callerRuleLevels, governingVaultKv, VAULT_RULES_KEY } from "@/core/vault-rules-store";
import { hiddenFoldersFor } from "@/core/vault-hidden";
import { listBrainProfiles, UnreadableBrainProfileError } from "@/core/brain-profiles";
import { callerVaultRuleChecker } from "@/connectors/vault/lib/scoped";
import { runWithCallerMeta, type CallerMeta } from "@/core/token-scope";
import { VaultNotFoundError } from "@/core/connector-errors";

const rulesValue = (match: string) =>
  JSON.stringify({ rules: [{ match, mode: "read-only" }], updatedAt: "2026-12-05T00:00:00Z" });

function captain(): string {
  return JSON.stringify({
    id: "captain",
    name: "Captain",
    mode: "assist",
    rules: {},
    tools: null,
    connectors: null,
    accounts: {},
    skillTags: null,
    contextDocs: [],
    vaultRead: null,
    vaultWrite: ["Captain/"],
    budgets: null,
    approvalTtlSeconds: null,
    hideWorkFolder: true,
    origin: "owner",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  });
}

beforeEach(async () => {
  root.reset();
  tenant.reset();
  h.tenantId = null;
  h.kind = "github";
  h.source = "env";
  await root.kv.set(VAULT_RULES_KEY, rulesValue("Root/**"));
  await tenant.kv.set(VAULT_RULES_KEY, rulesValue("Tenant/**"));
  await root.kv.set("brainprofile:captain", captain());
});

const matches = async () =>
  (await callerRuleLevels(null)).flatMap((l) => l.rules.map((r) => r.match));

describe("finding 4 — the namespace that owns the vault governs it", () => {
  it("a root request: the root's rules and hidden folders", async () => {
    expect(await matches()).toEqual(["Root/**"]);
    expect(await hiddenFoldersFor(null)).toEqual(["Captain/"]);
  });

  it("a tenant header on the host's GitHub repository: the ROOT's rules and hidden folders", async () => {
    h.tenantId = "acme";
    expect(await governingVaultKv()).toBe(root.kv);
    expect(await matches()).toEqual(["Root/**"]);
    expect(await hiddenFoldersFor(null)).toEqual(["Captain/"]);
    // The wrapper's rules (here the checker of the tools without the wrapper).
    const inner = {
      read: async (p: string) => {
        throw new VaultNotFoundError(p);
      },
    };
    const meta = { tokenId: "legacy01", label: "Legacy", access: "full" } as CallerMeta;
    const checker = runWithCallerMeta(meta, () => callerVaultRuleChecker(inner))!;
    await expect(
      runWithCallerMeta(meta, () => checker.rulesOnWrite("Root/a.md", "x", undefined))
    ).rejects.toThrow(/Refused by vault rule 1 of the instance \("Root\/\*\*", read-only\)/);
    await expect(
      runWithCallerMeta(meta, () => checker.rulesOnWrite("Tenant/a.md", "x", undefined))
    ).resolves.toMatchObject({ forcedCreate: null });
  });

  it.each([
    ["kv", null],
    ["drive", null],
    ["github", "setting"],
    ["github", "connectors"],
  ] as const)(
    "a tenant's own vault (%s, %s): the tenant's rules, nothing hidden",
    async (kind, source) => {
      h.tenantId = "acme";
      h.kind = kind;
      h.source = source;
      expect(await governingVaultKv()).toBe(tenant.kv);
      expect(await matches()).toEqual(["Tenant/**"]);
      expect(await hiddenFoldersFor(null)).toEqual([]);
    }
  );
});

describe("finding 7 — an unreadable profile refuses the hidden folders (fail closed)", () => {
  it("the strict listing throws; the ordinary listing still skips it", async () => {
    await root.kv.set("brainprofile:broken", "{not json");
    await expect(hiddenFoldersFor(null)).rejects.toBeInstanceOf(UnreadableBrainProfileError);
    await expect(listBrainProfiles({ strict: true })).rejects.toThrow(/"broken" cannot be read/);
    const ids = (await listBrainProfiles()).map((p) => p.id);
    expect(ids).toContain("captain");
    expect(ids).not.toContain("broken");
  });

  it("a readable list: the hidden folders as before", async () => {
    expect(await hiddenFoldersFor("captain")).toEqual([]);
    expect(await hiddenFoldersFor("other")).toEqual(["Captain/"]);
  });
});
