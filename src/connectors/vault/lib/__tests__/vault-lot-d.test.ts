/**
 * Vault spec, lot D — path rules (RUL-01…05, RUL-09) on the three storages
 * (KV, a fake GitHub, a fake Google Drive), through the tools as MCP
 * clients call them:
 *
 *   - RUL-01: each mode on every vault-writing tool, both ends of a move;
 *     a refusal case for EVERY tool that writes the vault (the contract
 *     tests/contract/vault-write-tools.test.ts requires one per tool, by
 *     the "RUL-01 refusal: <tool>" titles below);
 *   - RUL-02 (safety net): an `approval` path is written only inside an
 *     approved execution that declared it;
 *   - RUL-03: create-only is atomic — two clients creating the same note
 *     at once: one wins;
 *   - RUL-04: the refusal names the rule, then the owner's note;
 *   - RUL-05: the matrix 4 modes × 5 operations × 2 levels; a profile rule
 *     never opens what the instance closes; first match per level;
 *   - batches never allow what single operations refuse;
 *   - RUL-09: a hidden work folder leaves the other clients' searches,
 *     recent notes, listings and stats, stays readable by path (framed).
 *   - No rule: nothing changes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { KVStore } from "@/core/kv-store";
import type { CallerMeta } from "@/core/token-scope";
import { runWithCallerMeta } from "@/core/token-scope";
import type { BrainProfile } from "@/core/brain-profiles";
import { makeMemoryKV } from "./memory-kv";
import { FakeGitHub } from "../../../../../tests/helpers/fake-github";
import { FakeGoogleDrive } from "../../../../../tests/helpers/fake-google-drive";

const h = vi.hoisted(() => ({
  kv: null as unknown as KVStore,
  backend: null as unknown,
  profiles: [] as BrainProfile[],
}));

vi.mock("@/core/request-context", async (orig) => ({
  ...(await orig<typeof import("@/core/request-context")>()),
  getContextKVStore: () => h.kv,
  getCurrentTenantId: () => null,
}));
vi.mock("../select", async (orig) => ({
  ...(await orig<typeof import("../select")>()),
  getVaultBackend: () => h.backend,
  resolveVaultBackendKind: () => ({
    kind: (h.backend as { kind: string }).kind,
    reason: "setting",
    githubConfigured: false,
  }),
}));
vi.mock("@/core/audit", async (orig) => ({
  ...(await orig<typeof import("@/core/audit")>()),
  recordAuditEvent: () => undefined,
}));
vi.mock("@/core/brain-profiles", async (orig) => ({
  ...(await orig<typeof import("@/core/brain-profiles")>()),
  listBrainProfiles: async () => h.profiles,
}));
vi.mock("@/core/budgets", async (orig) => {
  const actual = await orig<typeof import("@/core/budgets")>();
  const ok = async (input: { limit: number }) => ({
    ok: true as const,
    used: 1,
    limit: input.limit,
  });
  return {
    ...actual,
    consumeBudget: ok,
    consumeBudgetMany: ok,
    releaseBudget: async () => undefined,
    readBudgetUsage: async () => ({
      outbound: 0,
      proposals: 0,
      external: 0,
      egress: 0,
      vaultWrites: 0,
    }),
  };
});

import type { DatedVaultBackend, VaultBackendKind } from "../backend";
import { createKvVaultBackend } from "../kv-backend";
import { createGithubVaultBackend } from "../github-backend";
import { createDriveVaultBackend } from "../drive-backend";
import { __setBranchRaceSleepForTests } from "../github";
import { __setBatchSleepForTests } from "../concurrency";
import { handleVaultRead } from "../../tools/vault-read";
import { handleVaultMove } from "../../tools/vault-move";
import { handleVaultWrite } from "../../tools/vault-write";
import { handleVaultDelete } from "../../tools/vault-delete";
import { handleVaultAppend } from "../../tools/vault-append";
import { handleVaultList } from "../../tools/vault-list";
import { handleVaultRecent } from "../../tools/vault-recent";
import { handleVaultStats } from "../../tools/vault-stats";
import { handleVaultSearch } from "../../tools/vault-search";
import { handleSaveArticle } from "../../tools/save-article";
import { handleVaultBatchWrite, vaultBatchWriteSchema } from "../../tools/vault-batch-write";
import { handleMemoryRemember, handleMemoryForget } from "@/connectors/memory/tools/memory";
import { handleMyContextUpdate } from "@/connectors/context/tools/my-context";
import { vaultResources } from "../../resources";
import { getCallerVaultBackend, isAppendOf, VaultRuleError } from "../scoped";
import { VAULT_RULES_KEY, runWithApprovedVaultTargets } from "@/core/vault-rules-store";
import type { PathMode, VaultRule } from "@/core/vault-rules";
import { operationsOf } from "../rules-admin";
import { runWithContentMarks, type ContentMarks } from "@/core/untrusted-content";
import { KV_CONTEXT_MODE } from "@/core/profiles";
import { __resetDisabledToolsCacheForTests } from "@/core/tool-toggles";
import { resetInstanceConfigCache } from "@/core/config";
import type { z } from "zod";

const REPO = "me/notes";
const KINDS: VaultBackendKind[] = ["kv", "github", "drive"];

const A = {
  tokenId: "aaaa1111",
  deviceId: "dev_claude01",
  label: "Claude",
  access: "full",
  writeAllowed: true,
  profile: null,
  rules: {},
} as unknown as CallerMeta;
const B = {
  tokenId: "bbbb2222",
  deviceId: "dev_chatgpt2",
  label: "ChatGPT",
  access: "full",
  writeAllowed: true,
  profile: null,
  rules: {},
} as unknown as CallerMeta;
/** An Asks first agent of the profile "captain", with its work folder. */
const COS = {
  tokenId: "cccc3333",
  deviceId: "dev_cos00001",
  label: "Captain",
  access: "assist",
  writeAllowed: true,
  profile: null,
  profileId: "captain",
  profileName: "Captain",
  rules: {},
  vaultWrite: ["Captain/"],
  budgets: { vaultWrites: 500 },
} as unknown as CallerMeta;

/** A full client whose profile carries its own rules. */
const withRules = (rules: VaultRule[], meta: CallerMeta = A): CallerMeta =>
  ({ ...meta, profileId: "work", profileName: "Work", vaultRules: rules }) as CallerMeta;

let gh: FakeGitHub;
let drive: FakeGoogleDrive;
let driveFolder: string;
let vaultKv: KVStore;
let raw: DatedVaultBackend;

function makeBackend(kind: VaultBackendKind): DatedVaultBackend {
  if (kind === "kv") return createKvVaultBackend(() => vaultKv);
  if (kind === "github") {
    return createGithubVaultBackend(() => ({ pat: "t", repo: REPO, branch: "main", root: "" }));
  }
  return createDriveVaultBackend({
    config: () => ({ account: "me", folderId: driveFolder }),
    token: async () => "token",
    fetch: drive.fetch as typeof fetch,
    sleep: async () => undefined,
    treeTtlMs: 0,
  });
}

function use(kind: VaultBackendKind): void {
  raw = makeBackend(kind);
  h.backend = raw;
}

async function seed(path: string, content: string): Promise<void> {
  await raw.write(path, content);
}

async function content(path: string): Promise<string | null> {
  try {
    return (await raw.read(path)).content;
  } catch {
    return null;
  }
}

async function setInstanceRules(rules: VaultRule[]): Promise<void> {
  await h.kv.set(VAULT_RULES_KEY, JSON.stringify({ rules, updatedAt: "2026-12-05T00:00:00Z" }));
}

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

function out(r: ToolResult): Record<string, unknown> {
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}

function as<T>(meta: CallerMeta, fn: () => Promise<T>): Promise<T> {
  return runWithCallerMeta(meta, fn);
}

/** The refusal message of a call, or null when it went through. */
async function refusal(p: Promise<unknown>): Promise<string | null> {
  try {
    const r = (await p) as ToolResult | undefined;
    if (r && typeof r === "object" && "isError" in r && r.isError) return r.content[0]!.text;
    if (r && Array.isArray((r as ToolResult).content)) {
      const text = (r as ToolResult).content[0]?.text ?? "";
      if (/Refused by vault rule/.test(text)) return text;
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

type Op = z.infer<typeof vaultBatchWriteSchema.ops>[number];
const batch = (meta: CallerMeta, ops: Op[]) =>
  as(meta, () => handleVaultBatchWrite({ ops })) as Promise<ToolResult>;

beforeEach(() => {
  h.kv = makeMemoryKV() as unknown as KVStore;
  h.profiles = [];
  vaultKv = makeMemoryKV() as unknown as KVStore;
  gh = new FakeGitHub();
  gh.addRepo(REPO, { private: true });
  gh.edit(REPO, { "README.md": "repository" }, "init");
  vi.stubGlobal("fetch", gh.fetch);
  drive = new FakeGoogleDrive();
  driveFolder = drive.addFolder("Brain");
  __setBranchRaceSleepForTests(async () => undefined);
  __setBatchSleepForTests(async () => undefined);
  __resetDisabledToolsCacheForTests();
  resetInstanceConfigCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  __setBranchRaceSleepForTests(null);
  __setBatchSleepForTests(null);
});

// ── RUL-01 / RUL-03 / RUL-04 on the three storages ────────────────────

describe.each(KINDS)("RUL-01 on %s", (kind) => {
  beforeEach(() => use(kind));

  it("read-only: no write, append, delete or move at either end; reading works", async () => {
    await setInstanceRules([{ match: "Archive/**", mode: "read-only" }]);
    await seed("Archive/a.md", "kept");
    await seed("Inbox/b.md", "loose");
    await as(A, () => handleVaultRead({ path: "Archive/a.md" }));
    await as(A, () => handleVaultRead({ path: "Inbox/b.md" }));
    const text =
      'Refused by vault rule 1 of the instance ("Archive/**", read-only): this note is read-only: no write, delete or move.';
    expect(
      await refusal(as(A, () => handleVaultWrite({ path: "Archive/a.md", content: "x" })))
    ).toBe(text);
    expect(
      await refusal(as(A, () => handleVaultWrite({ path: "Archive/new.md", content: "x" })))
    ).toBe(text);
    expect(
      await refusal(as(A, () => handleVaultAppend({ path: "Archive/a.md", content: "x" })))
    ).toBe(text);
    expect(await refusal(as(A, () => handleVaultDelete({ path: "Archive/a.md" })))).toBe(text);
    expect(
      await refusal(as(A, () => handleVaultMove({ from: "Archive/a.md", to: "Inbox/a.md" })))
    ).toBe(text);
    expect(
      await refusal(as(A, () => handleVaultMove({ from: "Inbox/b.md", to: "Archive/b.md" })))
    ).toBe(text);
    expect(await content("Archive/a.md")).toBe("kept");
    expect(await content("Archive/b.md")).toBeNull();
    expect(await content("Inbox/b.md")).toBe("loose");
  });

  it("create-only: a new note is created; an existing one is never changed, deleted or moved (RUL-04 text with the note)", async () => {
    await setInstanceRules([
      { match: "Inbox/**", mode: "open" },
      { match: "Sources/**", mode: "create-only", note: "Add a new source instead." },
    ]);
    await seed("Sources/old.md", "the source");
    await as(A, () => handleVaultRead({ path: "Sources/old.md" }));
    const exists =
      'Refused by vault rule 2 of the instance ("Sources/**", create-only): this note already exists. Add a new source instead.';
    expect(
      await refusal(as(A, () => handleVaultWrite({ path: "Sources/old.md", content: "changed" })))
    ).toBe(exists);
    expect(
      await refusal(
        as(A, () =>
          handleVaultWrite({ path: "Sources/old.md", content: "changed", overwrite: true })
        )
      )
    ).toBe(exists);
    expect(
      await refusal(as(A, () => handleVaultAppend({ path: "Sources/old.md", content: "more" })))
    ).toBe(exists);
    expect(await refusal(as(A, () => handleVaultDelete({ path: "Sources/old.md" })))).toMatch(
      /^Refused by vault rule 2 of the instance \("Sources\/\*\*", create-only\): notes here can only be created/
    );
    expect(
      await refusal(as(A, () => handleVaultMove({ from: "Sources/old.md", to: "Inbox/old.md" })))
    ).toMatch(/create-only/);
    expect(await content("Sources/old.md")).toBe("the source");
    // A new note is created, through the atomic create.
    const r = out(
      (await as(A, () =>
        handleVaultWrite({ path: "Sources/new.md", content: "fresh" })
      )) as ToolResult
    );
    expect(r).toMatchObject({ success: true, action: "created" });
    // A move INTO the folder creates a note there: allowed, without overwrite.
    await seed("Inbox/c.md", "c");
    expect(
      await refusal(as(A, () => handleVaultMove({ from: "Inbox/c.md", to: "Sources/c.md" })))
    ).toBeNull();
    expect(await content("Sources/c.md")).toBe("c");
  });

  it("RUL-03: two clients creating the same note at once — one wins, the other is refused", async () => {
    await setInstanceRules([{ match: "Sources/**", mode: "create-only" }]);
    const results = await Promise.all([
      refusal(as(A, () => handleVaultWrite({ path: "Sources/same.md", content: "from A" }))),
      refusal(as(B, () => handleVaultWrite({ path: "Sources/same.md", content: "from B" }))),
    ]);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.find((r) => r !== null)).toMatch(/create-only\): this note already exists\./);
    const body = await content("Sources/same.md");
    expect(body).toMatch(/from (A|B)/);
  });

  it("append-only: creating and appending work; rewriting, deleting or moving is refused", async () => {
    await setInstanceRules([{ match: "Journal/**", mode: "append-only" }]);
    expect(
      await refusal(
        as(A, () =>
          handleVaultAppend({ path: "Journal/day.md", content: "first", create_if_missing: true })
        )
      )
    ).toBeNull();
    expect(
      await refusal(as(B, () => handleVaultAppend({ path: "Journal/day.md", content: "second" })))
    ).toBeNull();
    const now = (await content("Journal/day.md"))!;
    expect(now).toMatch(/first[\s\S]*second/);
    await as(A, () => handleVaultRead({ path: "Journal/day.md" }));
    expect(
      await refusal(as(A, () => handleVaultWrite({ path: "Journal/day.md", content: "rewritten" })))
    ).toBe(
      'Refused by vault rule 1 of the instance ("Journal/**", append-only): notes here can only be created or added to at their end (vault_append), never rewritten.'
    );
    expect(await refusal(as(A, () => handleVaultDelete({ path: "Journal/day.md" })))).toMatch(
      /append-only\): notes here can only be created or added to, never deleted or moved/
    );
    expect(
      await refusal(as(A, () => handleVaultMove({ from: "Journal/day.md", to: "Old/day.md" })))
    ).toMatch(/append-only/);
    expect(await content("Journal/day.md")).toBe(now);
    // A write that only adds at the end is an append.
    expect(
      await refusal(
        as(A, () => handleVaultWrite({ path: "Journal/day.md", content: `${now}\n\nthird` }))
      )
    ).toBeNull();
  });

  it("approval (safety net): refused outside an approved execution that declared the path", async () => {
    await setInstanceRules([{ match: "Clients/**", mode: "approval" }]);
    expect(
      await refusal(as(A, () => handleVaultWrite({ path: "Clients/acme.md", content: "x" })))
    ).toMatch(
      /^Refused by vault rule 1 of the instance \("Clients\/\*\*", approval\): each change here needs the owner's approval/
    );
    // Approved for another path: still refused.
    expect(
      await refusal(
        runWithApprovedVaultTargets(["Clients/other.md"], () =>
          as(A, () => handleVaultWrite({ path: "Clients/acme.md", content: "x" }))
        )
      )
    ).toMatch(/approval/);
    expect(
      await refusal(
        runWithApprovedVaultTargets(["Clients/acme.md"], () =>
          as(A, () => handleVaultWrite({ path: "Clients/acme.md", content: "x" }))
        )
      )
    ).toBeNull();
    expect(await content("Clients/acme.md")).toMatch(/x/);
  });

  it("no rule: nothing changes", async () => {
    await seed("Sources/a.md", "a");
    await as(A, () => handleVaultRead({ path: "Sources/a.md" }));
    expect(
      await refusal(as(A, () => handleVaultWrite({ path: "Sources/a.md", content: "b" })))
    ).toBeNull();
    expect(await refusal(as(A, () => handleVaultDelete({ path: "Sources/a.md" })))).toBeNull();
  });
});

// ── A refusal for every tool that writes the vault (contract) ─────────

describe("RUL-01 — every vault-writing tool is refused by a rule (KV)", () => {
  beforeEach(async () => {
    use("kv");
    await setInstanceRules([{ match: "**", mode: "read-only" }]);
  });

  const RO = /^Refused by vault rule 1 of the instance \("\*\*", read-only\)/;

  it("RUL-01 refusal: vault_write", async () => {
    expect(await refusal(as(A, () => handleVaultWrite({ path: "a.md", content: "x" })))).toMatch(
      RO
    );
  });
  it("RUL-01 refusal: vault_append", async () => {
    expect(
      await refusal(
        as(A, () => handleVaultAppend({ path: "a.md", content: "x", create_if_missing: true }))
      )
    ).toMatch(RO);
  });
  it("RUL-01 refusal: vault_delete", async () => {
    await seed("a.md", "a");
    expect(await refusal(as(A, () => handleVaultDelete({ path: "a.md" })))).toMatch(RO);
  });
  it("RUL-01 refusal: vault_move", async () => {
    await seed("a.md", "a");
    expect(await refusal(as(A, () => handleVaultMove({ from: "a.md", to: "b.md" })))).toMatch(RO);
  });
  it("RUL-01 refusal: vault_batch_write", async () => {
    const r = await batch(A, [{ op: "write", path: "a.md", content: "x" }]);
    expect(r.isError).toBe(true);
    expect(out(r)).toMatchObject({ error: "refused", op_index: 0 });
    expect(String(out(r).message)).toMatch(
      /Refused by vault rule 1 of the instance \("\*\*", read-only\)/
    );
  });
  it("RUL-01 refusal: save_article", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Title: An article\n\nBody of the article."))
    );
    expect(
      await refusal(as(A, () => handleSaveArticle({ url: "https://blog.example/p" })))
    ).toMatch(RO);
    expect(await raw.tree()).toEqual([]);
  });
  it("RUL-01 refusal: memory_remember", async () => {
    const r = await refusal(
      as(A, () =>
        handleMemoryRemember({
          subject: "Maria",
          fact: "prefers mornings",
          category: "preference",
          source: "this conversation",
        })
      )
    );
    expect(r).toMatch(/Refused by vault rule 1 of the instance/);
    expect(await raw.tree()).toEqual([]);
  });
  it("RUL-01 refusal: memory_forget", async () => {
    await h.kv.delete(VAULT_RULES_KEY);
    const remembered = await as(A, () =>
      handleMemoryRemember({
        subject: "Maria",
        fact: "prefers mornings",
        category: "preference",
        source: "this conversation",
      })
    );
    const id = String(remembered.structuredContent?.id);
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    const [note] = await raw.tree();
    const before = (await raw.read(note!.path)).content;
    await setInstanceRules([{ match: "**", mode: "read-only" }]);
    expect(await refusal(as(A, () => handleMemoryForget({ id })))).toMatch(
      /Refused by vault rule 1 of the instance/
    );
    expect((await raw.read(note!.path)).content).toBe(before);
  });
  it("RUL-01 refusal: my_context_update", async () => {
    await h.kv.set(KV_CONTEXT_MODE, "vault");
    await seed("System/context.md", "# About me");
    const r = await as(A, () => handleMyContextUpdate({ content: "More about me" }));
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Refused by vault rule 1 of the instance/);
    expect(await content("System/context.md")).toBe("# About me");
  });
});

// ── RUL-05: levels, first match, the matrix ───────────────────────────

type OpName = "create" | "rewrite" | "append" | "delete" | "move";
const OPS: OpName[] = ["create", "rewrite", "append", "delete", "move"];

/** Run one operation on `P/` (an existing `P/x.md`, read first; `P/new.md` absent). */
async function runOp(meta: CallerMeta, op: OpName): Promise<string | null> {
  await seed("P/x.md", "base");
  await as(meta, () => handleVaultRead({ path: "P/x.md" }));
  switch (op) {
    case "create":
      return refusal(as(meta, () => handleVaultWrite({ path: "P/new.md", content: "n" })));
    case "rewrite":
      return refusal(as(meta, () => handleVaultWrite({ path: "P/x.md", content: "other" })));
    case "append":
      return refusal(as(meta, () => handleVaultAppend({ path: "P/x.md", content: "more" })));
    case "delete":
      return refusal(as(meta, () => handleVaultDelete({ path: "P/x.md" })));
    case "move":
      return refusal(as(meta, () => handleVaultMove({ from: "P/x.md", to: "Q/x.md" })));
  }
}

const RESTRICTING: PathMode[] = ["read-only", "create-only", "append-only", "approval"];

describe("RUL-05 — matrix: 4 modes × 5 operations × 2 levels (KV)", () => {
  beforeEach(() => use("kv"));

  for (const level of ["instance", "profile"] as const) {
    for (const mode of RESTRICTING) {
      for (const op of OPS) {
        const expected = operationsOf(mode)[op];
        it(`${level} ${mode}: ${op} is ${expected === "allowed" ? "allowed" : "refused"}`, async () => {
          const rule: VaultRule = { match: "P/**", mode };
          let meta = A;
          if (level === "instance") await setInstanceRules([rule]);
          else meta = withRules([rule]);
          const r = await runOp(meta, op);
          if (expected === "allowed") expect(r).toBeNull();
          else {
            const where = level === "instance" ? "the instance" : 'the profile "Work"';
            expect(r).toContain(`Refused by vault rule 1 of ${where} ("P/**", ${mode})`);
          }
        });
      }
    }
  }

  it("a profile rule never opens what the instance closes (strictest wins)", async () => {
    await setInstanceRules([{ match: "P/**", mode: "read-only" }]);
    const meta = withRules([{ match: "P/**", mode: "open" }]);
    expect(await runOp(meta, "create")).toMatch(/rule 1 of the instance/);
  });

  it("a profile rule tightens the instance's; the strictest names its level", async () => {
    await setInstanceRules([{ match: "P/**", mode: "append-only" }]);
    const meta = withRules([{ match: "P/x.md", mode: "read-only" }]);
    expect(await runOp(meta, "append")).toMatch(
      /rule 1 of the profile "Work" \("P\/x.md", read-only\)/
    );
    // Another client of the instance keeps append-only.
    expect(await runOp(B, "append")).toBeNull();
  });

  it("within a level, the first rule that matches decides (an exception above a wider rule)", async () => {
    await setInstanceRules([
      { match: "P/x.md", mode: "open" },
      { match: "P/**", mode: "read-only" },
    ]);
    expect(await runOp(A, "rewrite")).toBeNull();
    expect(await runOp(A, "create")).toMatch(/rule 2 of the instance/);
  });

  it("an Asks first client: the rules add to its work folder", async () => {
    const cos = {
      ...COS,
      vaultRules: [{ match: "Captain/rules.md", mode: "read-only" }],
    } as CallerMeta;
    await seed("Captain/rules.md", "my rules");
    await as(cos, () => handleVaultRead({ path: "Captain/rules.md" }));
    expect(
      await refusal(as(cos, () => handleVaultWrite({ path: "Captain/rules.md", content: "x" })))
    ).toMatch(/rule 1 of the profile "Captain" \("Captain\/rules.md", read-only\)/);
    expect(
      await refusal(as(cos, () => handleVaultWrite({ path: "Captain/state.md", content: "s" })))
    ).toBeNull();
    // Outside its folder, the zone refuses first (no rule is named).
    const outside = await refusal(
      as(cos, () => handleVaultWrite({ path: "P/a.md", content: "x" }))
    );
    expect(outside).not.toBeNull();
    expect(outside).not.toMatch(/vault rule/);
  });

  it("the main key is covered by the instance rules; the dashboard is not (no token)", async () => {
    await setInstanceRules([{ match: "P/**", mode: "read-only" }]);
    const main = { ...A, tokenId: "main0000", label: "Main key" } as CallerMeta;
    expect(await runOp(main, "create")).toMatch(/read-only/);
    // The dashboard writes through the unscoped backend (no caller).
    await raw.write("P/owner.md", "the owner");
    expect(await content("P/owner.md")).toBe("the owner");
  });

  it("an unreadable stored list applies as everything read-only (fail closed)", async () => {
    await h.kv.set(VAULT_RULES_KEY, "{not json");
    expect(await runOp(A, "create")).toMatch(/read-only\).*Memory → Rules/);
  });
});

// ── Batches never allow what single operations refuse ─────────────────

describe("RUL-01 — batch parity (KV)", () => {
  beforeEach(() => use("kv"));

  const cases: Array<[PathMode, Op]> = [
    ["read-only", { op: "write", path: "P/new.md", content: "x" }],
    ["read-only", { op: "append", path: "P/x.md", content: "x" }],
    ["read-only", { op: "move", from: "Q/y.md", to: "P/y.md" }],
    ["create-only", { op: "write", path: "P/x.md", content: "x", overwrite: true }],
    ["create-only", { op: "append", path: "P/x.md", content: "x" }],
    ["create-only", { op: "delete", path: "P/x.md" }],
    ["append-only", { op: "write", path: "P/x.md", content: "rewritten", overwrite: true }],
    ["append-only", { op: "move", from: "P/x.md", to: "Q/x.md" }],
    ["approval", { op: "write", path: "P/new.md", content: "x" }],
  ];
  for (const [mode, op] of cases) {
    it(`${mode}: a batch ${op.op} is refused like the single tool, nothing written`, async () => {
      await setInstanceRules([{ match: "P/**", mode }]);
      await seed("P/x.md", "base");
      await seed("Q/y.md", "y");
      await as(A, () => handleVaultRead({ path: "P/x.md" }));
      const r = await batch(A, [{ op: "write", path: "Free/ok.md", content: "fine" }, op]);
      expect(r.isError).toBe(true);
      expect(out(r)).toMatchObject({ error: "refused", op_index: 1 });
      expect(String(out(r).message)).toMatch(
        new RegExp(`Refused by vault rule 1 of the instance \\("P/\\*\\*", ${mode}\\)`)
      );
      expect(await content("Free/ok.md")).toBeNull();
      expect(await content("P/x.md")).toBe("base");
    });
  }

  it("append-only: a batch append and a batch create go through", async () => {
    await setInstanceRules([{ match: "P/**", mode: "append-only" }]);
    await seed("P/x.md", "base");
    const r = await batch(A, [
      { op: "append", path: "P/x.md", content: "more" },
      { op: "write", path: "P/fresh.md", content: "new" },
    ]);
    expect(r.isError).toBeUndefined();
    expect(await content("P/x.md")).toMatch(/base[\s\S]*more/);
  });
});

// ── RUL-09: the hidden work folder ────────────────────────────────────

function captainProfile(hide: boolean): BrainProfile {
  return {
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
    origin: "owner",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    ...(hide ? { hideWorkFolder: true } : {}),
  } as BrainProfile;
}

describe("RUL-09 — hide its work folder from other clients (KV)", () => {
  beforeEach(async () => {
    // One store for the notes and the search index (as an instance on the Doggybrain storage).
    vaultKv = h.kv;
    use("kv");
    await seed("Captain/x.md", "captain brief about lighthouse");
    await seed("Projects/a.md", "project about lighthouse");
  });

  const paths = (r: ToolResult) => JSON.stringify(out(r));

  it("absent from another client's search, recent notes, listings, tree and stats; present for Captain", async () => {
    h.profiles = [captainProfile(true)];
    // A first search may run while the index builds (the legacy search), the
    // next one on the search index: both leave the hidden folder out.
    const methods = new Set<unknown>();
    const legacy = (await as(A, () => handleVaultSearch({ query: "lighthouse" }))) as ToolResult;
    methods.add(out(legacy).method);
    expect(paths(legacy)).not.toContain("Captain/x.md");
    expect(paths(legacy)).toContain("Projects/a.md");
    const search = (await as(A, () => handleVaultSearch({ query: "lighthouse" }))) as ToolResult;
    methods.add(out(search).method);
    expect(methods.has("index")).toBe(true);
    expect(paths(search)).not.toContain("Captain/x.md");
    expect(paths(search)).toContain("Projects/a.md");
    const recent = (await as(A, () => handleVaultRecent({ n: 10 }))) as ToolResult;
    expect(paths(recent)).not.toContain("Captain/");
    const list = (await as(A, () => handleVaultList({}))) as ToolResult;
    expect(paths(list)).not.toContain("Captain");
    const inFolder = (await as(A, () => handleVaultList({ folder: "Captain" }))) as ToolResult;
    expect(paths(inFolder)).not.toContain("x.md");
    // The storage's own search (the legacy path of vault_search), backlink and due candidates.
    const legacySearch = await as(A, () =>
      getCallerVaultBackend().search("lighthouse", { limit: 10, page: 1 })
    );
    expect(legacySearch.results.map((r) => r.path)).toEqual(["Projects/a.md"]);
    const links = await as(A, () => getCallerVaultBackend().linkCandidates!("Projects/a.md"));
    expect(links).not.toContain("Captain/x.md");
    const due = await as(A, () => getCallerVaultBackend().dueCandidates!());
    expect(due).not.toContain("Captain/x.md");
    const stats = (await as(A, () => handleVaultStats({}))) as ToolResult;
    expect(paths(stats)).not.toContain("Captain");
    expect(out(stats).totalNotes).toBe(1);
    const resources = await as(A, () => vaultResources.list());
    expect(JSON.stringify(resources)).not.toContain("Captain/x.md");

    // Captain sees its own folder.
    const own = (await as(COS, () => handleVaultSearch({ query: "lighthouse" }))) as ToolResult;
    expect(paths(own)).toContain("Captain/x.md");
    const ownList = (await as(COS, () => handleVaultList({ folder: "Captain" }))) as ToolResult;
    expect(paths(ownList)).toContain("x.md");
  });

  it("readable by explicit path, marked as agent content (framed by the transport)", async () => {
    h.profiles = [captainProfile(true)];
    const marks: ContentMarks = { agent: false };
    const r = (await runWithContentMarks(marks, () =>
      as(A, () => handleVaultRead({ path: "Captain/x.md" }))
    )) as ToolResult;
    expect(r.content[0]!.text).toContain("captain brief");
    expect(marks.agent).toBe(true);
    // The owner's own clients of that profile: not marked by RUL-09.
    const own: ContentMarks = { agent: false };
    await runWithContentMarks(own, () => as(COS, () => handleVaultRead({ path: "Captain/x.md" })));
    expect(own.agent).toBe(false);
  });

  it("option off: the current behaviour (visible to every client)", async () => {
    h.profiles = [captainProfile(false)];
    const search = (await as(A, () => handleVaultSearch({ query: "lighthouse" }))) as ToolResult;
    expect(paths(search)).toContain("Captain/x.md");
    const list = (await as(A, () => handleVaultList({}))) as ToolResult;
    expect(paths(list)).toContain("Captain");
    const marks: ContentMarks = { agent: false };
    await runWithContentMarks(marks, () => as(A, () => handleVaultRead({ path: "Captain/x.md" })));
    expect(marks.agent).toBe(false);
  });

  it("the option belongs to Asks first: another mode hides nothing", async () => {
    h.profiles = [{ ...captainProfile(true), mode: "full" } as BrainProfile];
    const search = (await as(A, () => handleVaultSearch({ query: "lighthouse" }))) as ToolResult;
    expect(paths(search)).toContain("Captain/x.md");
  });
});

// ── Unit: what counts as an append ─────────────────────────────────────

describe("isAppendOf", () => {
  it("accepts text added at the end (trailing spaces of the note aside)", () => {
    expect(isAppendOf("a\n", "a\n\nb")).toBe(true);
    expect(isAppendOf("a", "a")).toBe(true);
    expect(isAppendOf("abc", "ab")).toBe(false);
    expect(isAppendOf("abc", "xabc")).toBe(false);
  });

  it("accepts the provenance line the write tools add", () => {
    expect(isAppendOf("Body", "---\nprovenance: assistant\n---\n\nBody\n\nmore")).toBe(true);
  });

  it("VaultRuleError is a zone error that names the rule", () => {
    const e = new VaultRuleError(
      {
        level: "profile",
        profileName: "Captain",
        index: 3,
        match: "Captain/rules.md",
        mode: "read-only",
      },
      "read-only"
    );
    expect(e.message).toBe(
      'Refused by vault rule 3 of the profile "Captain" ("Captain/rules.md", read-only): this note is read-only: no write, delete or move.'
    );
  });
});
