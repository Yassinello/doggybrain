/**
 * Vault spec lot A (WRT-01, WRT-06): /api/admin/vault/writes — Memory →
 * Storage → Writes. An instance that never saved the setting (an existing
 * one) has each AI client as the commit author and the unread notes
 * protected; both switches save; bad values are refused; a write needs the
 * browser session.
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

import { GET, POST } from "../../app/api/admin/vault/writes/route";
import { VAULT_WRITES_KEY } from "@/core/vault-write-settings";
import { __resetVaultStorageSnapshotForTests } from "@/core/vault-storage";
import { resetInstanceConfigCache } from "@/core/config";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const ORIGIN = "https://kebab.test";

function req(method: string, body?: unknown, browser = true): Request {
  return new Request(`${ORIGIN}/api/admin/vault/writes`, {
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

async function post(body: unknown, browser = true) {
  const res = await POST(req("POST", body, browser));
  return { status: res.status, data: (await res.json()) as Json };
}

beforeEach(() => {
  mem.reset();
  __resetVaultStorageSnapshotForTests();
  resetInstanceConfigCache();
  for (const k of ["GITHUB_PAT", "GITHUB_REPO", "KEBAB_VAULT_BACKEND"]) delete process.env[k];
});

describe("/api/admin/vault/writes", () => {
  it("GET: without a setting (existing instance), each AI client is the author and unread notes are protected", async () => {
    const d = (await (await GET(req("GET"))).json()) as Json;
    expect(d.ok).toBe(true);
    expect(d.settings).toMatchObject({ commitAuthor: "client", protectUnread: true });
    expect(d.storage).toBe("kv");
    expect(d.public).toBeNull();
    expect(d.warning).toBeNull();
  });

  it("POST: both switches save (the token owner, protection off) and come back", async () => {
    const off = await post({ commitAuthor: "owner", protectUnread: false });
    expect(off.status).toBe(200);
    expect(off.data.settings).toMatchObject({ commitAuthor: "owner", protectUnread: false });
    expect(JSON.parse(mem.map.get(VAULT_WRITES_KEY)!)).toMatchObject({
      commitAuthor: "owner",
      protectUnread: false,
    });
    const on = await post({ commitAuthor: "client" });
    expect(on.data.settings).toMatchObject({ commitAuthor: "client", protectUnread: false });
  });

  it("POST: bad values are refused; a write needs the browser session", async () => {
    expect((await post({ commitAuthor: "everyone" })).status).toBe(400);
    expect((await post({ protectUnread: "yes" })).status).toBe(400);
    expect((await post({ commitAuthor: "owner" }, false)).status).toBe(403);
    expect(mem.map.has(VAULT_WRITES_KEY)).toBe(false);
  });
});
