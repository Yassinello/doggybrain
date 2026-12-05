/**
 * Vault spec lot C (LAY-05, LAY-07): /api/admin/vault/layout on the KV
 * vault — the layout in use (classic without a setting), the daily folder
 * saved alone (nothing moves), a change of the system folders refused by
 * "save" (it needs the plan), dot folders refused, then plan → start →
 * steps to `_brain/` (notes moved, profile zones rewritten, profile path
 * and layout saved last), the undo, and writes behind the browser session.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { makeMemoryKV } from "../helpers/memory-kv";

const mem = makeMemoryKV();

vi.mock("@/core/auth", async (orig) => ({
  ...(await orig<typeof import("@/core/auth")>()),
  checkAdminAuth: async () => null,
}));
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

import { GET, POST } from "../../app/api/admin/vault/layout/route";
import { kvVaultBackend } from "@/connectors/vault/lib/kv-backend";
import { clearSearchIndexCache } from "@/connectors/vault/lib/search/lexical";
import { __resetVaultStorageSnapshotForTests } from "@/core/vault-storage";
import { __resetVaultLayoutSnapshotForTests, getVaultLayout } from "@/core/vault-layout-store";
import { resetInstanceConfigCache } from "@/core/config";
import { createBrainProfile, getBrainProfile } from "@/core/brain-profiles";
import { DEFAULT_LAYOUT, deriveLayout } from "@/core/vault-layout";
import { seedNewVaultLayout, getVaultLayoutState, zoneLayoutsOf } from "@/core/vault-layout-store";
import { isReservedForAssist } from "@/core/vault-zones";
import { ensureLayoutMatchesStorage } from "@/connectors/vault/lib/layout-admin";
import { createManagedDevice } from "@/core/devices";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const ORIGIN = "https://kebab.test";

function req(method: string, body?: unknown, browser = true): Request {
  return new Request(`${ORIGIN}/api/admin/vault/layout`, {
    method,
    headers: browser
      ? {
          "content-type": "application/json",
          host: "kebab.test",
          "sec-fetch-site": "same-origin",
          origin: ORIGIN,
        }
      : { "content-type": "application/json", host: "kebab.test", authorization: "Bearer x" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function get(): Promise<Json> {
  return (await (await GET(req("GET"))).json()) as Json;
}

async function post(body: unknown, browser = true) {
  const res = await POST(req("POST", body, browser));
  return { status: res.status, data: (await res.json()) as Json };
}

beforeEach(() => {
  mem.reset();
  clearSearchIndexCache();
  __resetVaultStorageSnapshotForTests();
  __resetVaultLayoutSnapshotForTests();
  resetInstanceConfigCache();
  for (const k of ["GITHUB_PAT", "GITHUB_REPO", "KEBAB_VAULT_BACKEND", "KEBAB_VAULT_SYSTEM_DIR"]) {
    delete process.env[k];
  }
});

describe("/api/admin/vault/layout", () => {
  it("GET: an instance without the setting has the classic layout, _brain/ is proposed", async () => {
    const d = await get();
    expect(d.layout).toEqual(DEFAULT_LAYOUT);
    expect(d.chosen).toBe(false);
    expect(d.envSystemDir).toBeNull();
    expect(d.suggestion.memoryDir).toBe("_brain/memory/");
    expect(d.storage).toBe("kv");
  });

  it("save: the daily folder alone, nothing moves; a system change needs the plan; dot folders refused", async () => {
    await kvVaultBackend.write("Inbox/2026-12-01.md", "day");
    const ok = await post({ action: "save", layout: { dailyDir: "Journal" } });
    expect(ok.status).toBe(200);
    expect(ok.data.layout.dailyDir).toBe("Journal/");
    expect((await getVaultLayout()).dailyDir).toBe("Journal/");
    expect((await kvVaultBackend.tree()).map((f) => f.path)).toEqual(["Inbox/2026-12-01.md"]);

    const move = await post({ action: "save", layout: deriveLayout("_brain/") });
    expect(move.status).toBe(409);
    expect(move.data.error).toBe("needs_reorganize");

    const dot = await post({ action: "save", layout: { dailyDir: ".daily/" } });
    expect(dot.status).toBe(400);
    expect(dot.data.message).toMatch(/dot/);

    const browserless = await post({ action: "save", layout: { dailyDir: "X/" } }, false);
    expect(browserless.status).toBe(403);
  });

  it("plan → start → steps: to _brain/, zones rewritten, profile path and layout saved last; then undo", async () => {
    await kvVaultBackend.write("Memory/lea.md", "# Léa\n- [pref] tea");
    await kvVaultBackend.write("Agents/cos/state.md", "state");
    await kvVaultBackend.write("System/context.md", "# Me");
    await kvVaultBackend.write("Notes/keep.md", "keep");
    const chief = await createBrainProfile({ name: "Chief", mode: "assist" });
    expect(chief.vaultWrite).toEqual(["Agents/chief/"]);

    const plan = await post({
      action: "plan",
      layout: { ...deriveLayout("_brain/"), dailyDir: "Journal/" },
    });
    expect(plan.status).toBe(200);
    expect(plan.data.job.phase).toBe("ready");
    expect(plan.data.job.report.moves).toBe(3);
    expect(plan.data.job.report.zones).toEqual([
      expect.objectContaining({ kind: "profile", name: "Chief", to: ["_brain/agents/chief/"] }),
    ]);
    // Nothing moved by the plan.
    expect((await kvVaultBackend.tree()).map((f) => f.path)).toContain("Memory/lea.md");

    let r = await post({ action: "start" });
    for (let i = 0; i < 10 && r.data.job.phase !== "done"; i++) r = await post({ action: "step" });
    expect(r.data.job.phase).toBe("done");
    const paths = (await kvVaultBackend.tree()).map((f) => f.path).sort();
    expect(paths).toEqual([
      "Notes/keep.md",
      "_brain/agents/cos/state.md",
      "_brain/context.md",
      "_brain/memory/lea.md",
    ]);
    const layout = await getVaultLayout();
    expect(layout).toEqual({
      ...deriveLayout("_brain/"),
      dailyDir: "Journal/",
    });
    expect(JSON.parse((await mem.kv.get("settings:vaultLayout"))!)).toEqual({
      systemDir: "_brain/",
      dailyDir: "Journal/",
    });
    expect(await mem.kv.get("settings:contextPath")).toBe("_brain/context.md");
    expect((await getBrainProfile(chief.id))!.vaultWrite).toEqual(["_brain/agents/chief/"]);

    const d = await get();
    expect(d.chosen).toBe(true);
    expect(d.undo.to.systemDir).toBe("_brain/");

    const undo = await post({ action: "undo-plan" });
    expect(undo.data.job.kind).toBe("rollback");
    r = await post({ action: "start" });
    for (let i = 0; i < 10 && r.data.job.phase !== "done"; i++) r = await post({ action: "step" });
    expect((await getVaultLayout()).memoryDir).toBe("Memory/");
    expect((await kvVaultBackend.read("Memory/lea.md")).content).toContain("tea");
    expect((await getBrainProfile(chief.id))!.vaultWrite).toEqual(["Agents/chief/"]);
  });

  it("a destination already taken: start is refused, nothing moves", async () => {
    await kvVaultBackend.write("Memory/a.md", "a");
    await kvVaultBackend.write("_brain/memory/a.md", "other");
    const plan = await post({ action: "plan", layout: deriveLayout("_brain/") });
    expect(plan.data.job.report.conflicts).toHaveLength(1);
    const start = await post({ action: "start" });
    expect(start.status).toBe(400);
    expect(start.data.error).toBe("conflicts");
    expect((await getVaultLayout()).systemDir).toBe("");
  });
});

describe("/api/admin/vault/layout — review fixes", () => {
  it("4. a _brain/ instance whose storage holds the classic folders: the layout follows the storage", async () => {
    await seedNewVaultLayout(null);
    expect((await getVaultLayout()).systemDir).toBe("_brain/");
    await kvVaultBackend.write("Memory/lea.md", "# Léa\n- [pref] tea");
    await kvVaultBackend.write("System/context.md", "# Me");
    const d = await get();
    expect(d.layout.memoryDir).toBe("Memory/");
    expect(d.notice).toMatch(/classic folders/);
    // Checked once per storage: the owner's later choice is not undone.
    expect(await ensureLayoutMatchesStorage()).toBeNull();
  });

  it("4. both layouts in the storage: both stay protected until the owner keeps one", async () => {
    await seedNewVaultLayout(null);
    await kvVaultBackend.write("Memory/old.md", "old");
    await kvVaultBackend.write("_brain/memory/new.md", "new");
    const d = await get();
    expect(d.layout.systemDir).toBe("_brain/");
    expect(d.also.memoryDir).toBe("Memory/");
    const layouts = zoneLayoutsOf(await getVaultLayoutState());
    expect(isReservedForAssist("Memory/old.md", layouts)).toBe(true);
    const kept = await post({ action: "keep-other" });
    expect(kept.data.also).toBeNull();
    expect(isReservedForAssist("Memory/old.md", zoneLayoutsOf(await getVaultLayoutState()))).toBe(
      false
    );
  });

  it("6. a read zone that would contain the new memory folder: listed, and start needs a confirmation", async () => {
    await kvVaultBackend.write("Memory/a.md", "a");
    await createManagedDevice({ label: "Reader", access: "read", vaultRead: ["System/"] });
    const plan = await post({ action: "plan", layout: deriveLayout("System/") });
    expect(plan.data.job.report.exposures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Reader", folder: "System/", exposes: "System/memory/" }),
      ])
    );
    const refused = await post({ action: "start" });
    expect(refused.status).toBe(400);
    expect(refused.data.error).toBe("exposures");
    expect((await getVaultLayout()).systemDir).toBe("");
    let r = await post({ action: "start", confirmExposures: true });
    for (let i = 0; i < 10 && r.data.job.phase !== "done"; i++) r = await post({ action: "step" });
    expect((await getVaultLayout()).systemDir).toBe("System/");
  });

  it("7. undo-plan respects KEBAB_VAULT_SYSTEM_DIR like plan and save", async () => {
    await kvVaultBackend.write("Memory/a.md", "a");
    await post({ action: "plan", layout: deriveLayout("_brain/") });
    let r = await post({ action: "start" });
    for (let i = 0; i < 10 && r.data.job.phase !== "done"; i++) r = await post({ action: "step" });
    process.env.KEBAB_VAULT_SYSTEM_DIR = "_brain/";
    const undo = await post({ action: "undo-plan" });
    expect(undo.status).toBe(400);
    expect(undo.data.error).toBe("env_override");
  });

  it("8. saving the daily folder while a plan is ready drops that plan (it would revert it)", async () => {
    await kvVaultBackend.write("Memory/a.md", "a");
    await post({ action: "plan", layout: deriveLayout("_brain/") });
    const saved = await post({ action: "save", layout: { dailyDir: "Journal/" } });
    expect(saved.status).toBe(200);
    expect(saved.data.job).toBeNull();
    const start = await post({ action: "start" });
    expect(start.status).toBe(400);
    expect((await getVaultLayout()).dailyDir).toBe("Journal/");
  });
});
