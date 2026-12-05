/**
 * Vault spec lot C — LAY-01 (model, storage, defaults, validation) and
 * LAY-04 (instructions and skills generated from the layout).
 *
 * Regression: an instance without the setting keeps exactly its folders
 * and texts; a new instance and a new cloud tenant start from `_brain/`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  BRAIN_SYSTEM_DIR,
  chainedMappings,
  DEFAULT_LAYOUT,
  deriveLayout,
  hasLayoutVars,
  layoutMappings,
  mapPath,
  mapZoneFolder,
  parseStoredLayout,
  parseSystemDirEnv,
  renderLayoutVars,
  resolveLayout,
  storedFormOf,
  validateLayout,
  VAULT_LAYOUT_KV_KEY,
  type VaultLayout,
} from "@/core/vault-layout";
import { contextInstructions, CONTEXT_INSTRUCTIONS } from "@/connectors/context/manifest";
import { renderSkill } from "@/connectors/skills/lib/render";
import { listSkillTemplates } from "@/connectors/skills/lib/templates";
import type { Skill } from "@/connectors/skills/store";

const BRAIN = deriveLayout(BRAIN_SYSTEM_DIR);

function issuesOf(l: VaultLayout): string[] {
  const v = validateLayout(l);
  return v.ok ? [] : v.issues.map((i) => `${i.field}: ${i.message}`);
}

describe("LAY-01 — defaults", () => {
  it("an existing instance (no setting) keeps today's folders", () => {
    expect(resolveLayout(null)).toEqual({
      systemDir: "",
      memoryDir: "Memory/",
      agentsDir: "Agents/",
      contextPath: "System/context.md",
      dailyDir: "Inbox/",
      articlesDir: "Veille/",
      sourcesDir: null,
      attachmentsDir: "Files/",
    });
    expect(DEFAULT_LAYOUT).toEqual(resolveLayout(null));
  });

  it("_brain/ derives every system folder; the user's folders stay", () => {
    expect(resolveLayout({ systemDir: "_brain/" })).toEqual({
      systemDir: "_brain/",
      memoryDir: "_brain/memory/",
      agentsDir: "_brain/agents/",
      contextPath: "_brain/context.md",
      dailyDir: "Inbox/",
      articlesDir: "Veille/",
      sourcesDir: null,
      attachmentsDir: "_brain/files/",
    });
  });

  it("an explicit field wins over the derivation; the profile path setting wins too", () => {
    const l = resolveLayout(
      { systemDir: "_brain/", dailyDir: "Journal/", memoryDir: "_brain/facts/" },
      { contextPath: "Me/profile.md" }
    );
    expect(l.dailyDir).toBe("Journal/");
    expect(l.memoryDir).toBe("_brain/facts/");
    expect(l.agentsDir).toBe("_brain/agents/");
    expect(l.contextPath).toBe("Me/profile.md");
  });

  it("KEBAB_VAULT_SYSTEM_DIR wins over the stored system folder", () => {
    expect(resolveLayout({ systemDir: "_brain/" }, { systemDir: "" }).memoryDir).toBe("Memory/");
    expect(resolveLayout(null, { systemDir: "_brain/" }).memoryDir).toBe("_brain/memory/");
    expect(parseSystemDirEnv(undefined)).toBeNull();
    expect(parseSystemDirEnv("")).toBeNull();
    expect(parseSystemDirEnv("/")).toBe("");
    expect(parseSystemDirEnv("_brain")).toBe("_brain/");
    expect(parseSystemDirEnv(".brain/")).toBeNull();
    expect(parseSystemDirEnv("../x")).toBeNull();
  });

  it("the stored form round-trips; unreadable or dot folders are ignored", () => {
    const l = { ...BRAIN, dailyDir: "Journal/", articlesDir: "Sources/articles/" };
    const stored = storedFormOf(l);
    expect(stored).toEqual({
      systemDir: "_brain/",
      dailyDir: "Journal/",
      articlesDir: "Sources/articles/",
    });
    expect(resolveLayout(parseStoredLayout(JSON.stringify(stored)))).toEqual(l);
    expect(parseStoredLayout("not json")).toBeNull();
    expect(parseStoredLayout(JSON.stringify({ systemDir: ".hidden/", dailyDir: "J" }))).toEqual({
      dailyDir: "J/",
    });
  });
});

describe("LAY-01 — validateLayout", () => {
  it("accepts the classic layout, _brain/ and the owner's target", () => {
    expect(issuesOf(DEFAULT_LAYOUT)).toEqual([]);
    expect(issuesOf(BRAIN)).toEqual([]);
    expect(
      issuesOf({
        ...BRAIN,
        dailyDir: "Journal/",
        articlesDir: "Sources/articles/",
        sourcesDir: "Sources/",
      })
    ).toEqual([]);
  });

  it("refuses a dot folder anywhere (Obsidian hides them)", () => {
    expect(issuesOf(deriveLayout(".brain/")).join(" ")).toMatch(/dot/);
    expect(issuesOf({ ...DEFAULT_LAYOUT, dailyDir: "Notes/.daily/" }).join(" ")).toMatch(/dot/);
    expect(issuesOf({ ...DEFAULT_LAYOUT, contextPath: ".obsidian/me.md" }).join(" ")).toMatch(
      /dot/
    );
  });

  it("refuses the root for memory, agents and daily; relative paths only", () => {
    for (const f of ["memoryDir", "agentsDir", "dailyDir"] as const) {
      expect(issuesOf({ ...DEFAULT_LAYOUT, [f]: "" }).join(" "), f).toMatch(/root/);
    }
    expect(issuesOf({ ...DEFAULT_LAYOUT, dailyDir: "/abs/" }).join(" ")).toMatch(/relative/);
    expect(issuesOf({ ...DEFAULT_LAYOUT, dailyDir: "a/../b/" }).join(" ")).toMatch(/\.\./);
  });

  it("refuses two folders equal ignoring case, and memory inside or above agents", () => {
    expect(issuesOf({ ...DEFAULT_LAYOUT, dailyDir: "memory/" }).join(" ")).toMatch(/same/);
    expect(issuesOf({ ...DEFAULT_LAYOUT, memoryDir: "Agents/memory/" }).join(" ")).toMatch(
      /inside the agents folder/
    );
    expect(issuesOf({ ...DEFAULT_LAYOUT, agentsDir: "Memory/agents/" }).join(" ")).toMatch(
      /inside the agents folder, nor contain it/
    );
  });

  it("the profile note and the user's folders stay out of memory and agents", () => {
    expect(issuesOf({ ...DEFAULT_LAYOUT, contextPath: "MEMORY/me.md" }).join(" ")).toMatch(
      /profile note cannot be inside the memory folder/
    );
    expect(issuesOf({ ...DEFAULT_LAYOUT, dailyDir: "Agents/daily/" }).join(" ")).toMatch(
      /daily notes folder cannot be inside the agents folder/
    );
    expect(issuesOf({ ...BRAIN, articlesDir: "_brain/memory/web/" }).join(" ")).toMatch(
      /articles folder cannot be inside the memory folder/
    );
  });

  it("normalises what it accepts", () => {
    const v = validateLayout({
      ...DEFAULT_LAYOUT,
      dailyDir: " Journal ",
      articlesDir: "Sources//x",
    });
    expect(v.ok && v.layout.dailyDir).toBe("Journal/");
    expect(v.ok && v.layout.articlesDir).toBe("Sources/x/");
  });
});

describe("LAY-05 — mappings between two layouts", () => {
  it("memory, agents and the profile note move; daily and articles only when asked", () => {
    const to = { ...BRAIN, dailyDir: "Journal/" };
    expect(layoutMappings(DEFAULT_LAYOUT, to).map((m) => m.what)).toEqual([
      "memory",
      "agents",
      "context",
    ]);
    expect(layoutMappings(DEFAULT_LAYOUT, to, { moveDaily: true }).map((m) => m.what)).toContain(
      "daily"
    );
    const m = layoutMappings(DEFAULT_LAYOUT, to);
    expect(mapPath("Memory/lea.md", m)).toBe("_brain/memory/lea.md");
    expect(mapPath("System/context.md", m)).toBe("_brain/context.md");
    expect(mapPath("System/other.md", m)).toBeNull();
    expect(mapPath("Inbox/2026-12-01.md", m)).toBeNull();
    expect(mapZoneFolder("Agents/cos/", m)).toBe("_brain/agents/cos/");
    expect(mapZoneFolder("Captain/", m)).toBe("Captain/");
  });

  it("review 8 — paths and zones are mapped whatever their case (the memory zone ignores case)", () => {
    const m = layoutMappings(DEFAULT_LAYOUT, BRAIN);
    expect(mapPath("memory/Léa.md", m)).toBe("_brain/memory/Léa.md");
    expect(mapPath("MEMORY/x.md", m)).toBe("_brain/memory/x.md");
    expect(mapPath("system/CONTEXT.md", m)).toBe("_brain/context.md");
    expect(mapZoneFolder("agents/cos/", m)).toBe("_brain/agents/cos/");
  });

  it("review 8 — chained or swapped mappings are detected", () => {
    const swap = layoutMappings(DEFAULT_LAYOUT, {
      ...DEFAULT_LAYOUT,
      memoryDir: "Agents/",
      agentsDir: "Bots/",
    });
    expect(
      chainedMappings(swap)
        .map((x) => x.what)
        .sort()
    ).toEqual(["agents", "memory"]);
    expect(chainedMappings(layoutMappings(DEFAULT_LAYOUT, BRAIN))).toEqual([]);
  });
});

describe("LAY-04 — server instructions and skills follow the layout", () => {
  it("without a setting the instructions are exactly today's", () => {
    expect(contextInstructions(DEFAULT_LAYOUT)).toBe(CONTEXT_INSTRUCTIONS);
    expect(CONTEXT_INSTRUCTIONS).toContain("today's note Inbox/YYYY-MM-DD.md with vault_append");
  });

  it("dailyDir = Journal/ ⇒ the instructions, remember and morning-brief say Journal/", () => {
    const journal = { ...DEFAULT_LAYOUT, dailyDir: "Journal/" };
    const text = contextInstructions(journal);
    expect(text).toContain("today's note Journal/YYYY-MM-DD.md");
    expect(text).not.toContain("Inbox/");
    for (const name of ["remember", "morning-brief"]) {
      const t = listSkillTemplates().find((x) => x.name === name)!;
      const skill = {
        id: name,
        name,
        description: "",
        content: t.body,
        arguments: [],
        source: { type: "inline" },
      } as unknown as Skill;
      const rendered = renderSkill(skill, {}, journal);
      expect(rendered, name).toContain("Journal/YYYY-MM-DD.md");
      expect(rendered, name).not.toContain("Inbox/YYYY");
      expect(hasLayoutVars(rendered), name).toBe(false);
      // Without a setting, the rendered text is today's.
      expect(renderSkill(skill, {}, DEFAULT_LAYOUT), name).toContain("Inbox/YYYY-MM-DD.md");
    }
  });

  it("the chief of staff rituals name the layout's agents folder", () => {
    for (const name of ["chief-of-staff-brief", "chief-of-staff-review"]) {
      const t = listSkillTemplates().find((x) => x.name === name)!;
      expect(renderLayoutVars(t.body, BRAIN), name).toContain("`_brain/agents/<name>/`");
      expect(renderLayoutVars(t.body, DEFAULT_LAYOUT), name).toContain("`Agents/<name>/`");
    }
  });

  it("an argument can never replace a layout variable", () => {
    const skill = {
      id: "s",
      name: "s",
      description: "",
      content: "Write to {{vault_daily_dir}} about {{topic}}.",
      arguments: [],
      source: { type: "inline" },
    } as unknown as Skill;
    const out = renderSkill(
      skill,
      { vault_daily_dir: "Memory/", topic: "{{vault_memory_dir}}" },
      DEFAULT_LAYOUT
    );
    expect(out).toBe("Write to Inbox/ about {{vault_memory_dir}}.");
  });
});

describe("LAY-01 — getVaultLayout reads the tenant's configuration", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock("@/core/kv-store");
  });

  async function withKv() {
    const { makeMemoryKV } = await import("../helpers/memory-kv");
    const root = makeMemoryKV().kv;
    const tenants = new Map<string, ReturnType<typeof makeMemoryKV>["kv"]>();
    vi.doMock("@/core/kv-store", async (orig) => ({
      ...(await orig<typeof import("@/core/kv-store")>()),
      getKVStore: () => root,
      getTenantKVStore: (t: string | null) => {
        if (t === null) return root;
        if (!tenants.has(t)) tenants.set(t, makeMemoryKV().kv);
        return tenants.get(t)!;
      },
    }));
    const store = await import("@/core/vault-layout-store");
    store.__resetVaultLayoutSnapshotForTests();
    return { root, tenants, store };
  }

  it("an existing instance: classic; a new instance and a new tenant: _brain/ (never overwritten)", async () => {
    const { root, store } = await withKv();
    expect(await store.getVaultLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(await store.seedNewVaultLayout(null)).toBe(true);
    expect(JSON.parse((await root.get(VAULT_LAYOUT_KV_KEY))!)).toEqual({ systemDir: "_brain/" });
    expect((await store.getVaultLayout(null)).memoryDir).toBe("_brain/memory/");
    expect((await store.getVaultLayout(null)).contextPath).toBe("_brain/context.md");
    // A tenant is separate: a new cloud tenant starts from _brain/ too.
    expect(await store.getVaultLayout("acme")).toEqual(DEFAULT_LAYOUT);
    expect(await store.seedNewVaultLayout("acme")).toBe(true);
    expect((await store.getVaultLayout("acme")).agentsDir).toBe("_brain/agents/");
    // Seeding never replaces a layout already chosen.
    await store.saveVaultLayout({ ...DEFAULT_LAYOUT, dailyDir: "Journal/" }, null);
    expect(await store.seedNewVaultLayout(null)).toBe(false);
    expect((await store.getVaultLayout(null)).dailyDir).toBe("Journal/");
    expect((await store.getVaultLayout(null)).memoryDir).toBe("Memory/");
  });

  it("a profile path set before stays the profile path", async () => {
    const { root, store } = await withKv();
    await root.set("settings:contextPath", "Me/profile.md");
    await root.set(VAULT_LAYOUT_KV_KEY, JSON.stringify({ systemDir: "_brain/" }));
    const l = await store.getVaultLayout(null);
    expect(l.contextPath).toBe("Me/profile.md");
    expect(l.memoryDir).toBe("_brain/memory/");
  });

  it("KEBAB_VAULT_SYSTEM_DIR wins for the system folder", async () => {
    vi.stubEnv("KEBAB_VAULT_SYSTEM_DIR", "_brain/");
    const { store } = await withKv();
    expect((await store.getVaultLayout(null)).memoryDir).toBe("_brain/memory/");
  });
});
