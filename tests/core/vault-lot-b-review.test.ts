/**
 * Vault spec lot B — security review regressions outside the vault
 * connector: the memory folder's own path, the folder of a reorganisation
 * named without its slash, and the budget of a batch (all or none, given
 * back when refused).
 */
import { describe, it, expect } from "vitest";
import type { KVStore } from "@/core/kv-store";
import { isMemoryPath, isReservedForAssist } from "@/core/vault-zones";
import { movingMappingOf, type ReorganizingState } from "@/core/vault-layout-store";
import { DEFAULT_LAYOUT } from "@/core/vault-layout";
import { budgetKey, consumeBudgetMany, releaseBudget } from "@/core/budgets";

/** A store with compare-and-set, as Upstash (one process, atomic per call). */
function casKv(): KVStore & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    kind: "upstash",
    store,
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => {
      store.set(k, v);
    },
    delete: async (k) => {
      store.delete(k);
    },
    list: async () => [...store.keys()],
    setIfNotExists: async (k, v) => {
      const cur = store.get(k);
      if (cur !== undefined) return { ok: false, existing: cur };
      store.set(k, v);
      return { ok: true };
    },
    compareAndSet: async (k, expected, v) => {
      if (store.get(k) !== expected) return false;
      store.set(k, v);
      return true;
    },
  } as KVStore & { store: Map<string, string> };
}

describe("review 1 — a folder named without its slash", () => {
  it("the memory folder's own path is reserved, case-insensitively", () => {
    const layout = { ...DEFAULT_LAYOUT, memoryDir: "Memory/" };
    for (const p of ["Memory", "memory", "MEMORY", "Memory/fact.md"]) {
      expect(isMemoryPath(p, layout), p).toBe(true);
      expect(isReservedForAssist(p, layout), p).toBe(true);
    }
    for (const p of ["Memory.md", "Memories", "Notes/Memory"]) {
      expect(isMemoryPath(p, layout), p).toBe(false);
    }
  });

  it("a folder being moved is matched by its bare name too", () => {
    const r = {
      from: DEFAULT_LAYOUT,
      to: DEFAULT_LAYOUT,
      mappings: [{ what: "memory", from: "Memory/", to: "Brain/Memory/", kind: "folder" }],
    } as unknown as ReorganizingState;
    for (const p of ["Memory", "memory", "Brain/Memory", "Memory/x.md", "Brain/Memory/x.md"]) {
      expect(movingMappingOf(p, r), p).not.toBeNull();
    }
    for (const p of ["Memory.md", "Brain", "Brain/Other.md"]) {
      expect(movingMappingOf(p, r), p).toBeNull();
    }
  });
});

describe("review 4 — the budget of a batch: all at once or none", () => {
  const dev = "dev_batch01";

  it("two batches at the same time never overspend: one is refused whole, at no cost", async () => {
    const kv = casKv();
    const take = () =>
      consumeBudgetMany({ deviceId: dev, kind: "vaultWrites", limit: 5, count: 3, kv });
    const [a, b] = await Promise.all([take(), take()]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const refused = a.ok ? b : a;
    expect(refused).toMatchObject({ ok: false, reason: "exhausted", used: 3 });
    expect(kv.store.get(budgetKey(dev, "vaultWrites"))).toBe("3");
  });

  it("a refused batch's writes are given back, never below zero", async () => {
    const kv = casKv();
    await consumeBudgetMany({ deviceId: dev, kind: "vaultWrites", limit: 10, count: 4, kv });
    await releaseBudget({ deviceId: dev, kind: "vaultWrites", count: 3, kv });
    expect(kv.store.get(budgetKey(dev, "vaultWrites"))).toBe("1");
    await releaseBudget({ deviceId: dev, kind: "vaultWrites", count: 5, kv });
    expect(kv.store.get(budgetKey(dev, "vaultWrites"))).toBe("0");
  });

  it("without compare-and-set: counted one by one, and given back when one is refused", async () => {
    const kv = casKv();
    delete (kv as Partial<KVStore>).compareAndSet;
    delete (kv as Partial<KVStore>).setIfNotExists;
    await consumeBudgetMany({ deviceId: dev, kind: "vaultWrites", limit: 5, count: 4, kv });
    const r = await consumeBudgetMany({
      deviceId: dev,
      kind: "vaultWrites",
      limit: 5,
      count: 2,
      kv,
    });
    expect(r).toMatchObject({ ok: false, reason: "exhausted", used: 4 });
    expect(kv.store.get(budgetKey(dev, "vaultWrites"))).toBe("4");
  });
});
