/**
 * Vault spec lot D (RUL-01, RUL-05, RUL-06): /api/admin/vault/rules —
 * Memory → Rules. An instance without rules lists none; the rules save
 * validated (a bad pattern refused, naming the rule); the warnings of
 * RUL-05; the tester names the deciding rule, evaluates drafts, and puts
 * the zone checks of an Asks first profile before the rules; a write
 * needs the browser session.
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

import { GET, POST } from "../../app/api/admin/vault/rules/route";
import { VAULT_RULES_KEY } from "@/core/vault-rules-store";
import { createBrainProfile, updateBrainProfile } from "@/core/brain-profiles";
import { resetInstanceConfigCache } from "@/core/config";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const ORIGIN = "https://kebab.test";

function req(method: string, body?: unknown, browser = true): Request {
  return new Request(`${ORIGIN}/api/admin/vault/rules`, {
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
  resetInstanceConfigCache();
});

describe("/api/admin/vault/rules", () => {
  it("GET: no rule on an existing instance; the modes and the layout", async () => {
    const d = (await (await GET(req("GET"))).json()) as Json;
    expect(d).toMatchObject({ ok: true, rules: [], warnings: [], updatedAt: null });
    expect(d.modes.map((m: Json) => m.mode)).toEqual([
      "open",
      "read-only",
      "create-only",
      "append-only",
      "approval",
    ]);
    expect(d.layout.memoryDir).toBe("Memory/");
  });

  it("POST: saves validated rules, with the RUL-05 warnings; an empty list removes them", async () => {
    const r = await post({
      rules: [
        { match: "Sources/**", mode: "create-only", note: "Add a new one." },
        { match: "**", mode: "approval" },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.data.rules).toHaveLength(2);
    expect(r.data.warnings).toHaveLength(1);
    expect(r.data.warnings[0]).toMatch(
      /^Rule 2 \("\*\*", approval\) also covers the memory folder/
    );
    expect(JSON.parse(mem.map.get(VAULT_RULES_KEY)!).rules[0]).toEqual({
      match: "Sources/**",
      mode: "create-only",
      note: "Add a new one.",
    });
    const cleared = await post({ rules: [] });
    expect(cleared.data.rules).toEqual([]);
    expect(mem.map.has(VAULT_RULES_KEY)).toBe(false);
  });

  it("POST: a bad pattern is refused, naming the rule; a write needs the browser session", async () => {
    const bad = await post({
      rules: [
        { match: "a", mode: "open" },
        { match: "x/../y", mode: "read-only" },
      ],
    });
    expect(bad.status).toBe(400);
    expect(bad.data).toMatchObject({ error: "invalid", index: 2 });
    expect(bad.data.message).toMatch(/^Rule 2: invalid pattern/);
    expect((await post({ rules: [] }, false)).status).toBe(403);
    expect((await post({ action: "nope" })).status).toBe(400);
    expect(mem.map.has(VAULT_RULES_KEY)).toBe(false);
  });

  it("check: the warnings of a draft, nothing saved", async () => {
    const r = await post({ action: "check", rules: [{ match: "System/", mode: "read-only" }] });
    expect(r.data.warnings[0]).toMatch(/profile note/);
    expect(mem.map.has(VAULT_RULES_KEY)).toBe(false);
  });

  it("test: the deciding rule and what each change gets, on drafts", async () => {
    const r = await post({
      action: "test",
      path: "Sources/2026/a.md",
      rules: [
        { match: "Inbox/**", mode: "open" },
        { match: "Sources/**", mode: "create-only" },
      ],
    });
    expect(r.data.result).toMatchObject({
      path: "Sources/2026/a.md",
      before: null,
      mode: "create-only",
      rule: { level: "instance", index: 2, match: "Sources/**", mode: "create-only" },
      operations: {
        create: "allowed",
        rewrite: "refused",
        append: "refused",
        delete: "refused",
        move: "refused",
      },
    });
    const open = await post({ action: "test", path: "Notes/a.md" });
    expect(open.data.result).toMatchObject({ mode: "open", rule: null });
    expect(open.data.result.operations.rewrite).toBe("allowed");
    expect((await post({ action: "test", path: "" })).status).toBe(400);
    expect((await post({ action: "test", path: "../x" })).status).toBe(400);
  });

  it("test as a profile: its rules tighten; an Asks first profile's zone comes first", async () => {
    await post({ rules: [{ match: "Captain/journal/**", mode: "append-only" }] });
    const cos = await createBrainProfile({ name: "Captain", mode: "assist" });
    await updateBrainProfile(cos.id, {
      vaultWrite: ["Captain/"],
      vaultRules: [{ match: "Captain/rules.md", mode: "read-only" }],
    });
    const journal = await post({ action: "test", path: "Captain/journal/d.md", profileId: cos.id });
    expect(journal.data.result.rule).toMatchObject({ level: "instance", mode: "append-only" });
    const rules = await post({ action: "test", path: "Captain/rules.md", profileId: cos.id });
    expect(rules.data.result.rule).toMatchObject({
      level: "profile",
      profileName: "Captain",
      mode: "read-only",
    });
    const outside = await post({ action: "test", path: "Projects/a.md", profileId: cos.id });
    expect(outside.data.result.before).toMatch(/Outside this profile's write folders/);
    expect(outside.data.result.operations.create).toBe("refused");
    const reserved = await post({ action: "test", path: "Memory/a.md", profileId: cos.id });
    expect(reserved.data.result.before).toMatch(/^Reserved/);
    // A draft of the profile's rules replaces the saved ones.
    const draft = await post({
      action: "test",
      path: "Captain/rules.md",
      profileId: cos.id,
      profileRules: [],
    });
    expect(draft.data.result.mode).toBe("open");
    expect((await post({ action: "test", path: "a.md", profileId: "nobody" })).status).toBe(400);
  });
});
