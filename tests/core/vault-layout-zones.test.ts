/**
 * Vault spec lot C (LAY-03) — the security zones follow the vault layout:
 * rule 7 (an Asks first client never writes the memory folder nor the
 * profile note, in any case), rule 8 (other agents' notes leave the
 * listings), B-01 (the memory folder reserved to memory_remember when it is
 * not "Always allow") and the zone validation, for the classic layout AND
 * for `_brain/`; then during a reorganisation (both layouts reserved, writes
 * under a moving folder refused) and after it (the old folder is ordinary).
 */
import { describe, it, expect, vi } from "vitest";
import type { VaultBackend } from "@/connectors/vault/lib/backend";
import { createKvVaultBackend } from "@/connectors/vault/lib/kv-backend";
import { makeMemoryKV } from "@/connectors/vault/lib/__tests__/memory-kv";
import {
  scopedVaultBackend,
  vaultReadFilter,
  VaultZoneError,
  type VaultCallerScope,
} from "@/connectors/vault/lib/scoped";
import {
  DEFAULT_LAYOUT,
  deriveLayout,
  layoutMappings,
  type VaultLayout,
} from "@/core/vault-layout";
import {
  VaultReorganizingError,
  zoneLayoutsOf,
  type VaultLayoutState,
} from "@/core/vault-layout-store";
import { isAgentsPath, isReservedForAssist, reservedZoneFolder } from "@/core/vault-zones";

const BRAIN = deriveLayout("_brain/");

function scope(over: Partial<VaultCallerScope> = {}): VaultCallerScope {
  return {
    access: "assist",
    write: null,
    read: null,
    agentLabel: "Captain",
    deviceId: "dev_captain",
    vaultWritesLimit: 500,
    ...over,
  };
}

async function vaultWith(
  state: VaultLayoutState,
  s: VaultCallerScope,
  notes: Record<string, string> = {}
): Promise<{ vault: VaultBackend; inner: VaultBackend }> {
  const kv = makeMemoryKV();
  const inner = createKvVaultBackend(() => kv);
  for (const [p, c] of Object.entries(notes)) await inner.write(p, c);
  const vault = scopedVaultBackend(inner, s, {
    layoutState: async () => state,
    consumeVaultWrite: vi.fn(async () => ({ ok: true as const, used: 1, limit: 500 })),
  });
  return { vault, inner };
}

async function refusal(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (err) {
    if (err instanceof VaultZoneError || err instanceof VaultReorganizingError) return err.name;
    throw err;
  }
}

const LAYOUTS: Array<[string, VaultLayout]> = [
  ["classic", DEFAULT_LAYOUT],
  ["_brain/", BRAIN],
];

describe.each(LAYOUTS)("LAY-03 — zones with the %s layout", (_name, layout) => {
  const state: VaultLayoutState = { layout, reorganizing: null };
  const mem = (f: string) => `${layout.memoryDir}${f}`;
  const agents = (f: string) => `${layout.agentsDir}${f}`;

  it("rule 7: an Asks first client never writes the memory folder nor the profile note, in any case", async () => {
    // A zone that (wrongly) covers the reserved paths is not enough.
    const top = layout.systemDir || "";
    const zone = top ? [top] : [layout.memoryDir, "System/"];
    const { vault } = await vaultWith(state, scope({ write: zone }));
    expect(await refusal(vault.write(mem("x.md"), "x"))).toBe("VaultZoneError");
    expect(await refusal(vault.write(mem("x.md").toUpperCase(), "x"))).toBe("VaultZoneError");
    expect(await refusal(vault.write(layout.contextPath, "x"))).toBe("VaultZoneError");
    expect(isReservedForAssist(mem("lea.md").toUpperCase(), layout)).toBe(true);
    expect(isReservedForAssist(layout.contextPath.replace(/\.md$/, ""), layout)).toBe(true);
  });

  it("rule 7 at configuration time: a zone holding the memory folder or the profile note is refused", () => {
    expect(reservedZoneFolder([layout.memoryDir], layout)).toBe(layout.memoryDir);
    expect(reservedZoneFolder([agents("cos/")], layout)).toBeNull();
    expect(reservedZoneFolder(["Captain/"], layout)).toBeNull();
    const ctxFolder = layout.contextPath.split("/")[0] + "/";
    expect(reservedZoneFolder([ctxFolder], layout)).toBe(ctxFolder);
  });

  it("an Asks first client writes its own work folder, in or out of the agents folder", async () => {
    const { vault, inner } = await vaultWith(state, scope({ write: [agents("cos/"), "Captain/"] }));
    expect(await refusal(vault.write(agents("cos/state.md"), "s"))).toBeNull();
    expect(await refusal(vault.write("Captain/journal.md", "j"))).toBeNull();
    expect((await inner.read(agents("cos/state.md"))).content).toMatch(/agent: Captain/);
  });

  it("rule 8: another agent's notes under the agents folder leave the listings, stay readable", async () => {
    const notes = {
      [agents("cos/brief.md")]: "brief",
      "Projects/a.md": "project",
    };
    const { vault } = await vaultWith(state, scope({ access: "full", write: null }), notes);
    const tree = (await vault.tree()).map((f) => f.path);
    expect(tree).toEqual(["Projects/a.md"]);
    expect((await vault.read(agents("cos/brief.md"))).content).toBe("brief");
    expect(isAgentsPath(agents("x.md"), layout)).toBe(true);
    // The read filter of the search index says the same.
    const filter = vaultReadFilter(scope({ access: "full" }), [layout]);
    expect(filter.visible(agents("cos/brief.md"))).toBe(false);
    expect(filter.visible("Projects/a.md")).toBe(true);
  });

  it("B-01: memory_remember needing approval reserves the memory folder to it", async () => {
    const { vault } = await vaultWith(
      state,
      scope({ access: "full", reserved: { memory: "approval" } })
    );
    expect(await refusal(vault.write(mem("lea.md"), "x"))).toBe("VaultZoneError");
    expect(await refusal(vault.write("Projects/lea.md", "x"))).toBeNull();
  });
});

describe("LAY-03 — during and after a reorganisation (classic → _brain/)", () => {
  const mappings = layoutMappings(DEFAULT_LAYOUT, BRAIN);
  const during: VaultLayoutState = {
    layout: DEFAULT_LAYOUT,
    reorganizing: { from: DEFAULT_LAYOUT, to: BRAIN, mappings },
  };
  const after: VaultLayoutState = { layout: BRAIN, reorganizing: null };

  it("both memory folders and both profile notes are reserved: no window where one is writable", async () => {
    expect(zoneLayoutsOf(during)).toEqual([DEFAULT_LAYOUT, BRAIN]);
    for (const p of [
      "Memory/x.md",
      "_brain/memory/x.md",
      "_BRAIN/MEMORY/x.md",
      "System/context.md",
      "_brain/context.md",
    ]) {
      expect(isReservedForAssist(p, zoneLayoutsOf(during)), p).toBe(true);
    }
    expect(reservedZoneFolder(["Memory/"], zoneLayoutsOf(during))).toBe("Memory/");
    expect(reservedZoneFolder(["_brain/"], zoneLayoutsOf(during))).toBe("_brain/");
  });

  it("a write under a folder being moved is refused, even for a full client; elsewhere it passes", async () => {
    const { vault } = await vaultWith(during, scope({ access: "full" }));
    expect(await refusal(vault.write("Memory/x.md", "x"))).toBe("VaultReorganizingError");
    expect(await refusal(vault.write("_brain/memory/x.md", "x"))).toBe("VaultReorganizingError");
    expect(await refusal(vault.write("Agents/cos/x.md", "x"))).toBe("VaultReorganizingError");
    expect(await refusal(vault.write("System/context.md", "x"))).toBe("VaultReorganizingError");
    expect(await refusal(vault.write("Projects/x.md", "x"))).toBeNull();
    const { vault: captain } = await vaultWith(during, scope({ write: ["Captain/"] }));
    expect(await refusal(captain.write("Captain/journal.md", "j"))).toBeNull();
  });

  it("rule 8 hides both agents folders while moving", async () => {
    const filter = vaultReadFilter(scope({ access: "full" }), zoneLayoutsOf(during));
    expect(filter.visible("Agents/cos/a.md")).toBe(false);
    expect(filter.visible("_brain/agents/cos/a.md")).toBe(false);
  });

  it("after the switch, Memory/ is an ordinary folder and _brain/memory/ is reserved", async () => {
    expect(isReservedForAssist("Memory/x.md", zoneLayoutsOf(after))).toBe(false);
    expect(isReservedForAssist("_BRAIN/Memory/x.md", zoneLayoutsOf(after))).toBe(true);
    const { vault } = await vaultWith(after, scope({ write: ["Memory/", "_brain/"] }));
    expect(await refusal(vault.write("Memory/x.md", "x"))).toBeNull();
    expect(await refusal(vault.write("_brain/memory/x.md", "x"))).toBe("VaultZoneError");
    expect(await refusal(vault.write("_BRAIN/Memory/x.md", "x"))).toBe("VaultZoneError");
  });
});

describe("review 5 — cancelling a reorganisation keeps both layouts protected", () => {
  it("a cancel (from the new folders back to the old ones) hides and reserves the new folders too", async () => {
    const back = layoutMappings(BRAIN, DEFAULT_LAYOUT);
    const cancelling: VaultLayoutState = {
      layout: DEFAULT_LAYOUT,
      reorganizing: { from: BRAIN, to: DEFAULT_LAYOUT, mappings: back },
    };
    expect(zoneLayoutsOf(cancelling)).toEqual([DEFAULT_LAYOUT, BRAIN]);
    const filter = vaultReadFilter(scope({ access: "full" }), zoneLayoutsOf(cancelling));
    expect(filter.visible("_brain/agents/cos/a.md")).toBe(false);
    expect(isReservedForAssist("_brain/memory/x.md", zoneLayoutsOf(cancelling))).toBe(true);
  });

  it("a second layout found in the storage stays reserved and hidden until the owner chooses", () => {
    const state: VaultLayoutState = { layout: BRAIN, reorganizing: null, also: DEFAULT_LAYOUT };
    expect(isReservedForAssist("Memory/x.md", zoneLayoutsOf(state))).toBe(true);
    expect(isAgentsPath("Agents/cos/x.md", zoneLayoutsOf(state))).toBe(true);
  });
});
