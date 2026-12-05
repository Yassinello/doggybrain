/**
 * Vault spec lot C — the tools follow the vault layout (LAY-04) and the
 * reorganisation (§3.3), on the KV vault backend (in-memory KV):
 *   - save_article's default folder is the layout's articles folder
 *     (`Veille/` without a setting: unchanged);
 *   - memory_remember writes the layout's memory folder;
 *   - while the vault is reorganised, memory_remember, memory_forget and
 *     my_context_update (vault mode) answer "reorganization in progress",
 *     and a client write under a folder being moved is refused.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeMemoryKV } from "@/connectors/vault/lib/__tests__/memory-kv";
import {
  DEFAULT_LAYOUT,
  deriveLayout,
  layoutMappings,
  type VaultLayout,
} from "@/core/vault-layout";

const vaultKv = { current: makeMemoryKV() };
const layout: { current: VaultLayout } = { current: DEFAULT_LAYOUT };

vi.mock("@/core/request-context", async () => {
  const actual =
    await vi.importActual<typeof import("@/core/request-context")>("@/core/request-context");
  return { ...actual, getContextKVStore: () => vaultKv.current };
});

vi.mock("@/core/config", async (orig) => ({
  ...(await orig<typeof import("@/core/config")>()),
  getInstanceConfigAsync: async () => ({
    displayName: "x",
    timezone: "UTC",
    locale: "en",
    contextPath: layout.current.contextPath,
    vaultLayout: layout.current,
  }),
}));

vi.mock("@/core/profiles", async (orig) => ({
  ...(await orig<typeof import("@/core/profiles")>()),
  getDefaultProfileMode: async () => "vault" as const,
}));

import { runWithCallerMeta, type CallerMeta } from "@/core/token-scope";
import { handleSaveArticle } from "@/connectors/vault/tools/save-article";
import { handleVaultWrite } from "@/connectors/vault/tools/vault-write";
import { handleMemoryRemember, handleMemoryForget } from "@/connectors/memory/tools/memory";
import { handleMyContextUpdate } from "@/connectors/context/tools/my-context";
import { kvVaultBackend } from "@/connectors/vault/lib/kv-backend";
import { LAYOUT_JOB_KEY, __resetVaultLayoutSnapshotForTests } from "@/core/vault-layout-store";

const BRAIN = deriveLayout("_brain/");

const OWNER: CallerMeta = {
  tokenId: "beef5678",
  label: "Laptop",
  profile: null,
  access: "full",
  writeAllowed: true,
};

function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  return runWithCallerMeta(OWNER, fn);
}

function paths(): string[] {
  return [...vaultKv.current.store.keys()]
    .filter((k) => k.startsWith("vault:note:"))
    .map((k) => k.slice("vault:note:".length))
    .sort();
}

async function reorganizing(from: VaultLayout, to: VaultLayout): Promise<void> {
  await vaultKv.current.set(
    LAYOUT_JOB_KEY,
    JSON.stringify({ phase: "move", from, to, mappings: layoutMappings(from, to) })
  );
}

function errorOf(r: { content: Array<{ type: string; text?: string }> }): string {
  const t = r.content[0];
  return t && t.type === "text" ? String(t.text) : "";
}

beforeEach(() => {
  vaultKv.current = makeMemoryKV();
  layout.current = DEFAULT_LAYOUT;
  __resetVaultLayoutSnapshotForTests();
  for (const k of ["GITHUB_PAT", "GITHUB_REPO", "KEBAB_VAULT_BACKEND"]) delete process.env[k];
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () =>
      new Response("Title: An article\nURL Source: https://news.example/a\n\nBody", {
        status: 200,
      })
  );
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LAY-04 — save_article and memory_remember follow the layout", () => {
  it("without a setting: Veille/ and Memory/, as before", async () => {
    await asOwner(() => handleSaveArticle({ url: "https://news.example/a" }));
    await asOwner(() =>
      handleMemoryRemember({ subject: "Léa", fact: "Likes tea", category: "pref", source: "chat" })
    );
    expect(paths()).toEqual(["Memory/lea.md", "Veille/an-article.md"]);
  });

  it("the owner's target: articles in Sources/articles/, facts in _brain/memory/", async () => {
    layout.current = { ...BRAIN, articlesDir: "Sources/articles/" };
    await asOwner(() => handleSaveArticle({ url: "https://news.example/a" }));
    await asOwner(() =>
      handleMemoryRemember({ subject: "Léa", fact: "Likes tea", category: "pref", source: "chat" })
    );
    expect(paths()).toEqual(["Sources/articles/an-article.md", "_brain/memory/lea.md"]);
  });
});

describe("§3.3 — while the vault is reorganised", () => {
  it("memory_remember, memory_forget and my_context_update answer: try again in a minute", async () => {
    await reorganizing(DEFAULT_LAYOUT, BRAIN);
    const r = await asOwner(() =>
      handleMemoryRemember({ subject: "Léa", fact: "Likes tea", category: "pref", source: "chat" })
    );
    expect(r.isError).toBe(true);
    expect(errorOf(r)).toMatch(/"error":"reorganizing".*try again in a minute/);
    const f = await asOwner(() => handleMemoryForget({ id: "0123abcd" }));
    expect(errorOf(f)).toMatch(/reorganizing/);
    const c = await asOwner(() => handleMyContextUpdate({ content: "- new line" }));
    expect(c.isError).toBe(true);
    expect(errorOf(c)).toMatch(/reorganization in progress/);
    expect(paths()).toEqual([]);
  });

  it("a client write under a folder being moved is refused; elsewhere it is written", async () => {
    await kvVaultBackend.write("Memory/lea.md", "# Léa");
    await reorganizing(DEFAULT_LAYOUT, BRAIN);
    await expect(
      asOwner(() => handleVaultWrite({ path: "Memory/lea.md", content: "x" }))
    ).rejects.toThrow(/reorganization in progress/);
    await expect(
      asOwner(() => handleVaultWrite({ path: "_brain/memory/new.md", content: "x" }))
    ).rejects.toThrow(/reorganization in progress/);
    await asOwner(() => handleVaultWrite({ path: "Projects/plan.md", content: "plan" }));
    expect(paths()).toEqual(["Memory/lea.md", "Projects/plan.md"]);
  });
});
