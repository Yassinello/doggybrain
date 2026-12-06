/**
 * Vault spec lot D — the path rules as a model (RUL-01, RUL-04, RUL-05):
 * validation (bad patterns refused at save time), evaluation (first match
 * per level, strictest across levels, fail closed), the refusal text, the
 * warnings, the instance store (`settings:vaultRules`, per tenant), the
 * profile fields (`vaultRules`, `hideWorkFolder`, RUL-09) and the
 * transport's approval decision (RUL-02).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { makeMemoryKV } from "../helpers/memory-kv";

const mem = makeMemoryKV();

vi.mock("@/core/kv-store", async (orig) => ({
  ...(await orig<typeof import("@/core/kv-store")>()),
  getKVStore: () => mem.kv,
  getTenantKVStore: () => mem.kv,
}));
vi.mock("@/core/request-context", async (orig) => ({
  ...(await orig<typeof import("@/core/request-context")>()),
  getContextKVStore: () => mem.kv,
  getCurrentTenantId: () => null,
}));
vi.mock("@/core/config", () => ({
  getInstanceConfigAsync: async () => ({ contextPath: "System/context.md", displayName: "Ana" }),
}));
vi.mock("@/core/first-run", () => ({
  getBootstrapAuthToken: () => null,
  isClaimer: async () => false,
}));

import {
  decideVaultPath,
  hasRuleOfMode,
  PATH_MODES,
  PATH_MODE_STRICTNESS,
  ruleRefusalText,
  rulesMayApplyUnder,
  validateVaultRules,
  vaultRuleWarnings,
  VaultRulesError,
  type PathMode,
  type VaultRule,
  type VaultRuleLevel,
} from "@/core/vault-rules";
import {
  parseVaultRulesSetting,
  readInstanceVaultRules,
  ruleLevelsOf,
  VAULT_RULES_KEY,
  writeInstanceVaultRules,
  runWithApprovedVaultTargets,
  isApprovedVaultTarget,
} from "@/core/vault-rules-store";
import { targetNeedsApproval, vaultRulesApproval } from "@/core/vault-rules-gate";
import { hiddenFoldersFor, hiddenFoldersOfProfile } from "@/core/vault-hidden";
import {
  createBrainProfile,
  getBrainProfile,
  parseBrainProfile,
  updateBrainProfile,
  BrainProfileError,
} from "@/core/brain-profiles";
import { vaultWriteTargets, memoryTargets } from "@/connectors/vault/lib/targets";

const inst = (rules: VaultRule[]): VaultRuleLevel => ({ level: "instance", rules });
const prof = (rules: VaultRule[]): VaultRuleLevel => ({
  level: "profile",
  profileName: "Captain",
  rules,
});

beforeEach(() => mem.reset());

describe("RUL-01 — validation", () => {
  it("normalises patterns and keeps the order; drops an empty note", () => {
    expect(
      validateVaultRules([
        { match: "/Sources//**", mode: "create-only", note: "  Add   one. " },
        { match: "Captain/", mode: "read-only", note: "" },
      ])
    ).toEqual([
      { match: "Sources/**", mode: "create-only", note: "Add one." },
      { match: "Captain/", mode: "read-only" },
    ]);
  });

  it("refuses a bad pattern, an unknown mode or field, naming the rule (1-based)", () => {
    const bad: Array<[unknown, RegExp, number | null]> = [
      [[{ match: "../x", mode: "open" }], /Rule 1: invalid pattern/, 1],
      [
        [
          { match: "a", mode: "open" },
          { match: "a**", mode: "open" },
        ],
        /Rule 2/,
        2,
      ],
      [[{ match: "a", mode: "write-only" }], /Rule 1: the mode must be one of/, 1],
      [[{ match: "a", mode: "open", extra: 1 }], /unknown field "extra"/, 1],
      [[{ match: "a", mode: "open", note: "x".repeat(201) }], /at most 200/, 1],
      ["nope", /must be a list/, null],
      [Array.from({ length: 51 }, () => ({ match: "a", mode: "open" })), /At most 50/, null],
    ];
    for (const [input, re, index] of bad) {
      let err: unknown;
      try {
        validateVaultRules(input);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(VaultRulesError);
      expect((err as Error).message).toMatch(re);
      expect((err as VaultRulesError).index).toBe(index);
    }
  });
});

describe("RUL-01 / RUL-05 — evaluation", () => {
  it("no rule: open, no deciding rule", () => {
    expect(decideVaultPath("a.md", [])).toEqual({ mode: "open", rule: null });
  });

  it("first match within a level", () => {
    const levels = [
      inst([
        { match: "Sources/keep.md", mode: "open" },
        { match: "Sources/**", mode: "read-only" },
      ]),
    ];
    expect(decideVaultPath("Sources/keep.md", levels).mode).toBe("open");
    expect(decideVaultPath("Sources/x.md", levels)).toMatchObject({
      mode: "read-only",
      rule: { level: "instance", index: 2, match: "Sources/**" },
    });
  });

  it("strictest across levels, for every pair of modes (a profile never opens)", () => {
    for (const a of PATH_MODES) {
      for (const b of PATH_MODES) {
        const d = decideVaultPath("P/x.md", [
          inst([{ match: "P/**", mode: a }]),
          prof([{ match: "P/**", mode: b }]),
        ]);
        const want: PathMode = PATH_MODE_STRICTNESS[b] > PATH_MODE_STRICTNESS[a] ? b : a;
        expect(d.mode, `${a} + ${b}`).toBe(want);
        if (want !== "open") {
          expect(d.rule!.level, `${a} + ${b}`).toBe(
            PATH_MODE_STRICTNESS[b] > PATH_MODE_STRICTNESS[a] ? "profile" : "instance"
          );
        }
      }
    }
  });

  it("the strictness order is read-only > approval > create-only > append-only > open", () => {
    const order = [...PATH_MODES].sort((x, y) => PATH_MODE_STRICTNESS[y] - PATH_MODE_STRICTNESS[x]);
    expect(order).toEqual(["read-only", "approval", "create-only", "append-only", "open"]);
  });

  it("a stored rule that no longer compiles matches every path, read-only (fail closed)", () => {
    const broken = { match: "a/../b", mode: "open" } as VaultRule;
    expect(decideVaultPath("x.md", [inst([broken])]).mode).toBe("read-only");
  });

  it("rulesMayApplyUnder / hasRuleOfMode", () => {
    const levels = [inst([{ match: "Memory/**", mode: "approval" }])];
    expect(rulesMayApplyUnder("Memory/", levels, "approval")).toBe(true);
    expect(rulesMayApplyUnder("Notes/", levels, "approval")).toBe(false);
    expect(hasRuleOfMode(levels, "approval")).toBe(true);
    expect(hasRuleOfMode(levels, "read-only")).toBe(false);
  });
});

describe("RUL-04 — the refusal names the rule", () => {
  it("instance and profile, with and without a note", () => {
    expect(
      ruleRefusalText(
        {
          level: "instance",
          index: 2,
          match: "Sources/**",
          mode: "create-only",
          note: "Add a new source instead.",
        },
        "exists"
      )
    ).toBe(
      'Refused by vault rule 2 of the instance ("Sources/**", create-only): this note already exists. Add a new source instead.'
    );
    expect(
      ruleRefusalText(
        {
          level: "profile",
          profileName: "Captain",
          index: 1,
          match: "Captain/rules.md",
          mode: "read-only",
        },
        "read-only"
      )
    ).toBe(
      'Refused by vault rule 1 of the profile "Captain" ("Captain/rules.md", read-only): this note is read-only: no write, delete or move.'
    );
  });
});

describe("RUL-05 — warnings", () => {
  const layout = { memoryDir: "Memory/", contextPath: "System/context.md" };
  it("warns for a rule covering the memory folder or the profile note, not for open or elsewhere", () => {
    const w = vaultRuleWarnings(
      [
        { match: "**", mode: "read-only" },
        { match: "Memory/", mode: "append-only" },
        { match: "System/*.md", mode: "approval" },
        { match: "Sources/**", mode: "create-only" },
        { match: "Memory/**", mode: "open" },
      ],
      layout
    );
    expect(w).toHaveLength(3);
    expect(w[0]).toMatch(
      /^Rule 1 \("\*\*", read-only\) also covers the memory folder \(Memory\/\) and the profile note \(System\/context.md\)/
    );
    expect(w[1]).toMatch(/^Rule 2 .*memory folder/);
    expect(w[2]).toMatch(/^Rule 3 .*profile note/);
    expect(w[0]).toMatch(/memory_remember, memory_forget and my_context_update/);
  });
});

describe("settings:vaultRules — the instance's store", () => {
  it("saves, reads, removes on an empty list", async () => {
    await writeInstanceVaultRules([{ match: "Sources/**", mode: "create-only" }]);
    expect(JSON.parse((await mem.kv.get(VAULT_RULES_KEY))!)).toMatchObject({
      rules: [{ match: "Sources/**", mode: "create-only" }],
    });
    expect((await readInstanceVaultRules()).rules).toHaveLength(1);
    await writeInstanceVaultRules([]);
    expect(await mem.kv.get(VAULT_RULES_KEY)).toBeNull();
    expect((await readInstanceVaultRules()).rules).toEqual([]);
  });

  it("refuses an invalid list; nothing is saved", async () => {
    await expect(writeInstanceVaultRules([{ match: "", mode: "open" }])).rejects.toBeInstanceOf(
      VaultRulesError
    );
    expect(await mem.kv.get(VAULT_RULES_KEY)).toBeNull();
  });

  it("an unreadable value applies as everything read-only", () => {
    for (const raw of ["{", '{"rules":[{"match":"..","mode":"open"}]}', '{"rules":3}']) {
      const { rules } = parseVaultRulesSetting(raw);
      expect(rules).toHaveLength(1);
      expect(rules[0]).toMatchObject({ match: "**", mode: "read-only" });
    }
    expect(parseVaultRulesSetting(null).rules).toEqual([]);
  });

  it("ruleLevelsOf: the instance, then the profile (named)", () => {
    expect(ruleLevelsOf([], null)).toEqual([]);
    expect(
      ruleLevelsOf([{ match: "a", mode: "open" }], {
        vaultRules: [{ match: "b", mode: "read-only" }],
        profileName: "Work",
        profileId: "work",
      })
    ).toEqual([
      { level: "instance", rules: [{ match: "a", mode: "open" }] },
      { level: "profile", profileName: "Work", rules: [{ match: "b", mode: "read-only" }] },
    ]);
  });
});

describe("RUL-02 — the approval decision", () => {
  const meta = { vaultRules: null, profileName: null, profileId: null };

  it("no approval rule: never (one KV read, no target computed)", async () => {
    const targets = vi.fn(() => ["a.md"]);
    expect(await vaultRulesApproval({ vaultTargets: targets }, { path: "a" }, meta)).toMatchObject({
      possible: false,
      approval: false,
    });
    expect(targets).not.toHaveBeenCalled();
    expect(await vaultRulesApproval({}, {}, meta)).toMatchObject({ possible: false });
  });

  it("a call touching an approval path needs it; one elsewhere does not", async () => {
    await writeInstanceVaultRules([{ match: "Clients/**", mode: "approval" }]);
    const tool = { vaultTargets: vaultWriteTargets };
    expect(await vaultRulesApproval(tool, { path: "Clients/acme" }, meta)).toMatchObject({
      possible: true,
      approval: true,
    });
    const other = await vaultRulesApproval(tool, { path: "Notes/a" }, meta);
    expect(other).toMatchObject({ possible: true, approval: false });
    expect(other.targetsOf({ path: "Clients/b" })).toEqual(["Clients/b.md"]);
  });

  it("a folder target (memory tools, save_article) needs it when a rule may match under it", async () => {
    await writeInstanceVaultRules([{ match: "Memory/people/**", mode: "approval" }]);
    const levels = ruleLevelsOf((await readInstanceVaultRules()).rules, null);
    expect(targetNeedsApproval("Memory/", levels)).toBe(true);
    expect(targetNeedsApproval("Notes/", levels)).toBe(false);
    const r = await vaultRulesApproval({ vaultTargets: memoryTargets }, {}, meta);
    expect(r.approval).toBe(true);
  });

  it("targets that cannot be computed: approval (safe side)", async () => {
    await writeInstanceVaultRules([{ match: "X/**", mode: "approval" }]);
    const r = await vaultRulesApproval(
      {
        vaultTargets: () => {
          throw new Error("boom");
        },
      },
      {},
      meta
    );
    expect(r.approval).toBe(true);
  });

  it("an approved execution covers its declared paths and folders only", () => {
    expect(isApprovedVaultTarget("a.md")).toBe(false);
    runWithApprovedVaultTargets(["a.md", "Memory/"], () => {
      expect(isApprovedVaultTarget("a.md")).toBe(true);
      expect(isApprovedVaultTarget("Memory/maria.md")).toBe(true);
      expect(isApprovedVaultTarget("b.md")).toBe(false);
    });
  });
});

describe("profile fields — vaultRules and hideWorkFolder (RUL-01, RUL-09)", () => {
  it("a profile saves its rules (validated) and clears them with null or []", async () => {
    const p = await createBrainProfile({ name: "Work", mode: "full" });
    await updateBrainProfile(p.id, {
      vaultRules: [{ match: "/Clients//**", mode: "approval" }],
    });
    expect((await getBrainProfile(p.id))!.vaultRules).toEqual([
      { match: "Clients/**", mode: "approval" },
    ]);
    await expect(
      updateBrainProfile(p.id, { vaultRules: [{ match: "../x", mode: "open" }] })
    ).rejects.toBeInstanceOf(BrainProfileError);
    await updateBrainProfile(p.id, { vaultRules: null });
    expect((await getBrainProfile(p.id))!).not.toHaveProperty("vaultRules");
  });

  it("hideWorkFolder: Asks first only, dropped when the mode changes; off by default", async () => {
    const full = await createBrainProfile({ name: "Desk", mode: "full" });
    await expect(updateBrainProfile(full.id, { hideWorkFolder: true })).rejects.toThrow(
      /Only an Asks first profile/
    );
    const cos = await createBrainProfile({ name: "Captain", mode: "assist" });
    expect(cos).not.toHaveProperty("hideWorkFolder");
    await updateBrainProfile(cos.id, { vaultWrite: ["Captain/"], hideWorkFolder: true });
    const saved = (await getBrainProfile(cos.id))!;
    expect(saved.hideWorkFolder).toBe(true);
    expect(hiddenFoldersOfProfile(saved)).toEqual(["Captain/"]);
    expect(await hiddenFoldersFor(null)).toEqual(["Captain/"]);
    // Its own clients do not hide it from themselves.
    expect(await hiddenFoldersFor(cos.id)).toEqual([]);
    await updateBrainProfile(cos.id, { mode: "full" });
    expect((await getBrainProfile(cos.id))!).not.toHaveProperty("hideWorkFolder");
    expect(await hiddenFoldersFor(null)).toEqual([]);
  });

  it("a stored profile with an unreadable rule list is refused whole by the parser", () => {
    const raw = JSON.stringify({
      id: "x",
      name: "X",
      mode: "full",
      rules: {},
      tools: null,
      connectors: null,
      accounts: {},
      skillTags: null,
      contextDocs: [],
      vaultRead: null,
      vaultWrite: null,
      budgets: null,
      approvalTtlSeconds: null,
      origin: "owner",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      vaultRules: [{ match: "..", mode: "open" }],
    });
    expect(parseBrainProfile(raw, "x")).toBeNull();
  });
});
