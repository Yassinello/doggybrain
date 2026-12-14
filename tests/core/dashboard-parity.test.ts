/**
 * MCP first, lot M4 (docs/specs/mcp-first-cdc.md §2.1, §7) — dashboard
 * parity: client profile and tools (PAR-03), AI client creation (PAR-02),
 * vault rules read and proposed (PAR-04), status with connectors and
 * health (PAR-05). On a real filesystem KV, through the in-client context
 * the transport sets (runInClientCall).
 *
 * The invariant checked throughout: a restriction may be confirmed in the
 * AI client; anything else goes through a browser link; a client's key is
 * never returned to the AI client, nor stored in a proposal, an outcome or
 * the Activity.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLIENT_CAPABILITIES_META_KEY, isInputRequiredResult } from "@modelcontextprotocol/server";
import { flushAuditWrites, listAuditEvents } from "@/core/audit";
import {
  IN_CLIENT_INPUT_KEY,
  runInClientCall,
  type McpCallContextLike,
} from "@/core/in-client-approval";
import { flushKVWrites, resetKVStoreCache } from "@/core/kv-store";
import { runWithProtocolGeneration } from "@/core/protocol-generation";
import { getContextKVStore, runWithTenant } from "@/core/request-context";
import { runWithCallerMeta, type CallerMeta } from "@/core/token-scope";
import type { ToolResult } from "@/core/types";
import {
  bindDeviceToProfile,
  createBrainProfile,
  getBrainProfile,
  synthesizedDefaultProfile,
} from "@/core/brain-profiles";
import { createManagedDevice, listDevices } from "@/core/devices";
import { decideConfigProposal } from "@/core/config-proposals";
import { readInstanceVaultRules, writeInstanceVaultRules } from "@/core/vault-rules-store";
import {
  applyVaultRuleOp,
  compareRights,
  modeNoLooser,
  rightsOfProfile,
} from "@/core/rights-changes";
import { skillsConnector } from "@/connectors/skills/manifest";
import { handleKebabConfig } from "@/connectors/house/tools/config-tool";
import { handleKebabStatus } from "@/connectors/house/tools/house-tools";
import {
  handleVaultRules,
  handleVaultRulesPropose,
  namesHiddenFolder,
} from "@/connectors/vault/tools/vault-rules";

let tmp: string;
const prevKv = process.env["MYMCP_KV_PATH"];

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "doggybrain-parity-"));
  process.env["MYMCP_KV_PATH"] = path.join(tmp, "kv.json");
  vi.stubEnv("KEBAB_PUBLIC_URL", "https://brain.test");
  resetKVStoreCache();
});

afterEach(async () => {
  await flushAuditWrites();
  await flushKVWrites();
  vi.unstubAllEnvs();
  if (prevKv === undefined) delete process.env["MYMCP_KV_PATH"];
  else process.env["MYMCP_KV_PATH"] = prevKv;
  resetKVStoreCache();
  await fs.rm(tmp, { recursive: true, force: true });
});

const meta = (over: Partial<CallerMeta> = {}): CallerMeta => ({
  tokenId: "0a1b2c3d",
  label: "Laptop",
  profile: null,
  access: "full",
  writeAllowed: true,
  tools: null,
  deviceId: "dev_lap0001",
  profileId: "default",
  profileName: "Assistant",
  ...over,
});

const ELICIT = { elicitation: { form: {} } };

function ctx(
  caps: unknown,
  retry?: { state: string; responses?: Record<string, unknown> }
): McpCallContextLike {
  return {
    mcpReq: {
      envelope: caps === undefined ? {} : { [CLIENT_CAPABILITIES_META_KEY]: caps },
      ...(retry?.responses ? { inputResponses: retry.responses } : {}),
      requestState: () => retry?.state,
    },
  };
}

function call<T>(m: CallerMeta, c: McpCallContextLike, fn: () => Promise<T>) {
  return runWithProtocolGeneration("2026", () =>
    runWithCallerMeta(m, () => runInClientCall(c, fn))
  );
}

const text = (r: unknown) => (r as ToolResult).content.map((c) => c.text).join("\n");
const structured = (r: unknown) => (r as ToolResult).structuredContent as Record<string, unknown>;
const body = (r: unknown) => JSON.parse(text(r)) as Record<string, unknown>;

/** In-client confirmation: ask, then accept. Returns what was asked and the result. */
async function confirmInClient(m: CallerMeta, fn: () => Promise<ToolResult>) {
  const first = await call(m, ctx(ELICIT), fn);
  expect(isInputRequiredResult(first)).toBe(true);
  const ir = first as unknown as {
    requestState: string;
    inputRequests: Record<string, { params: { message: string } }>;
  };
  const responses = { [IN_CLIENT_INPUT_KEY]: { action: "accept", content: { approve: true } } };
  const second = await call(m, ctx(ELICIT, { state: ir.requestState, responses }), fn);
  return {
    message: ir.inputRequests[IN_CLIENT_INPUT_KEY]!.params.message,
    result: second as ToolResult,
  };
}

/** A browser link (B2): a JSON answer with a confirmation_url, never input_required. */
async function expectLink(m: CallerMeta, fn: () => Promise<ToolResult>) {
  const r = await call(m, ctx(ELICIT), fn);
  expect(isInputRequiredResult(r)).toBe(false);
  const b = body(r);
  expect(b.changed).toBe(false);
  expect(b.confirmation_required).toBe(true);
  expect(String(b.confirmation_url)).toMatch(/^https:\/\/brain\.test\/approve\//);
  return b;
}

async function setup() {
  const work = await createBrainProfile({ name: "Work", mode: "full" });
  const reader = await createBrainProfile({ name: "Reader", mode: "read" });
  const dev = await createManagedDevice({ label: "Desk", access: "full" });
  await bindDeviceToProfile(dev.tokenId, work.id);
  return { work, reader, dev };
}

async function boundProfileOf(tokenId: string) {
  return (await listDevices()).find((d) => d.tokenId === tokenId)?.profileId ?? null;
}

// ── PAR-03 ───────────────────────────────────────────────────────────

describe("PAR-03 — a client's profile and tools", () => {
  it("a wider profile is a browser link (B2), never asked in the client", async () => {
    const { work, reader, dev } = await setup();
    await bindDeviceToProfile(dev.tokenId, reader.id);
    const b = await expectLink(meta(), () =>
      handleKebabConfig({ action: "propose", device: { id: dev.tokenId, profile: work.id } })
    );
    expect(b.confirmed_in_browser_because).toBeDefined();
    expect(String(b.next_step)).toContain("24 hours");
    expect(await boundProfileOf(dev.tokenId)).toBe(reader.id);
  });

  it("a provably narrower profile is confirmed in the client (B1) and applied", async () => {
    const { reader, dev } = await setup();
    const { message, result } = await confirmInClient(meta(), () =>
      handleKebabConfig({ action: "propose", device: { id: dev.tokenId, profile: reader.id } })
    );
    expect(message).toMatch(/restriction/);
    expect(result.isError).toBeFalsy();
    expect(await boundProfileOf(dev.tokenId)).toBe(reader.id);
  });

  it("removing tools is B1 (a rule of the profile); adding one is B2", async () => {
    const { work, dev } = await setup();
    const { result } = await confirmInClient(meta(), () =>
      handleKebabConfig({
        action: "propose",
        device: { id: dev.tokenId, tools: { remove: ["vault_write"] } },
      })
    );
    expect(result.isError).toBeFalsy();
    expect((await getBrainProfile(work.id))?.rules["vault_write"]).toBe("blocked");
    await expectLink(meta(), () =>
      handleKebabConfig({
        action: "propose",
        device: { id: dev.tokenId, tools: { add: ["vault_write"] } },
      })
    );
    expect((await getBrainProfile(work.id))?.rules["vault_write"]).toBe("blocked");
  });

  it("Asks first never proposes a client change, not even a restriction", async () => {
    const { reader, dev } = await setup();
    const r = await call(meta({ access: "assist" }), ctx(ELICIT), () =>
      handleKebabConfig({ action: "propose", device: { id: dev.tokenId, profile: reader.id } })
    );
    expect(isInputRequiredResult(r)).toBe(false);
    expect((r as ToolResult).isError).toBe(true);
    expect(await boundProfileOf(dev.tokenId)).not.toBe(reader.id);
  });
});

// ── PAR-02 ───────────────────────────────────────────────────────────

describe("PAR-02 — creating an AI client from the conversation", () => {
  it("returns a link only; the key appears once, to the owner, and nowhere else", async () => {
    const { work } = await setup();
    const b = await expectLink(meta(), () =>
      handleKebabConfig({ action: "propose", client: { name: "Tablet", profile_id: work.id } })
    );
    expect(String(b.next_step)).toMatch(/never ask for it in the conversation/);
    const id = String(b.preview_id);
    // The owner confirms in the browser (POST /api/approvals/<id>).
    const decided = await decideConfigProposal(id, "approve");
    expect(decided.ok).toBe(true);
    const created = decided.ok ? decided.created : undefined;
    expect(created?.token).toMatch(/.{16,}/);
    expect(await boundProfileOf(created!.tokenId)).toBe(work.id);
    // The AI client learns the client's id, never its key.
    const status = await call(meta(), ctx(ELICIT), () =>
      handleKebabConfig({ action: "status", preview_id: id })
    );
    expect(body(status)).toMatchObject({ status: "applied", created: true, label: "Tablet" });
    expect(text(status)).not.toContain(created!.token);
    // Nor any store: proposal, outcome, Activity (the KV holds a hash only).
    await flushAuditWrites();
    await flushKVWrites();
    const raw = await fs.readFile(process.env["MYMCP_KV_PATH"]!, "utf8");
    expect(raw).not.toContain(created!.token);
    const audit = await listAuditEvents({ limit: 1000 });
    expect(JSON.stringify(audit)).not.toContain(created!.token);
    expect(audit.some((e) => e.reason === "client_created")).toBe(true);
    // Approving again does nothing.
    expect((await decideConfigProposal(id, "approve")).ok).toBe(false);
  });

  it("at most two client proposals wait at once; Asks first and tenants are refused", async () => {
    const { work } = await setup();
    for (const name of ["A", "B"]) {
      await expectLink(meta(), () =>
        handleKebabConfig({ action: "propose", client: { name, profile_id: work.id } })
      );
    }
    const third = await call(meta(), ctx(ELICIT), () =>
      handleKebabConfig({ action: "propose", client: { name: "C", profile_id: work.id } })
    );
    expect(body(third).error).toMatch(/already wait/);
    const assist = await call(meta({ access: "assist" }), ctx(ELICIT), () =>
      handleKebabConfig({ action: "propose", client: { name: "D", profile_id: work.id } })
    );
    expect((assist as ToolResult).isError).toBe(true);
    const tenant = await runWithTenant("acme", () =>
      call(meta(), ctx(ELICIT), () =>
        handleKebabConfig({ action: "propose", client: { name: "E", profile_id: work.id } })
      )
    );
    expect((tenant as ToolResult).isError).toBe(true);
    expect(body(tenant).confirmation_url).toBeUndefined();
  });

  it("refuses a duplicate name and an unknown profile", async () => {
    const { work } = await setup();
    const dup = await call(meta(), ctx(ELICIT), () =>
      handleKebabConfig({ action: "propose", client: { name: "desk", profile_id: work.id } })
    );
    expect((dup as ToolResult).isError).toBe(true);
    const none = await call(meta(), ctx(ELICIT), () =>
      handleKebabConfig({ action: "propose", client: { name: "New", profile_id: "nope" } })
    );
    expect((none as ToolResult).isError).toBe(true);
  });
});

// ── PAR-04 ───────────────────────────────────────────────────────────

describe("PAR-04 — vault_rules and vault_rules_propose", () => {
  async function instanceBase() {
    const r = await call(meta(), ctx(ELICIT), () => handleVaultRules({}));
    return String((body(r).instance as { base: string }).base);
  }

  it("reads the lists with a base, and tests a path as this client", async () => {
    await writeInstanceVaultRules(
      [{ match: "Sources/**", mode: "read-only" }],
      getContextKVStore()
    );
    const r = body(
      await call(meta(), ctx(ELICIT), () => handleVaultRules({ path: "Sources/a.md" }))
    );
    expect((r.instance as { rules: unknown[] }).rules).toHaveLength(1);
    const t = r.test as { read: string; operations: Record<string, string> };
    expect(t.read).toBe("allowed");
    expect(t.operations.create).toBe("refused");
    const free = body(
      await call(meta(), ctx(ELICIT), () => handleVaultRules({ path: "Notes/a.md" }))
    );
    expect((free.test as { operations: Record<string, string> }).operations.create).toBe("allowed");
  });

  it("adding a rule at the end is B1, confirmed in the client", async () => {
    const base = await instanceBase();
    const { result } = await confirmInClient(meta(), () =>
      handleVaultRulesPropose({
        level: "instance",
        base,
        change: { action: "add", match: "Archive/**", mode: "read-only" },
      })
    );
    expect(result.isError).toBeFalsy();
    expect((await readInstanceVaultRules()).rules).toEqual([
      { match: "Archive/**", mode: "read-only" },
    ]);
  });

  it("removing a rule or loosening its mode is B2; a stale base is refused", async () => {
    await writeInstanceVaultRules(
      [{ match: "Sources/**", mode: "read-only" }],
      getContextKVStore()
    );
    const base = await instanceBase();
    await expectLink(meta(), () =>
      handleVaultRulesPropose({ level: "instance", base, change: { action: "remove", rule: 1 } })
    );
    await expectLink(meta(), () =>
      handleVaultRulesPropose({
        level: "instance",
        base,
        change: { action: "set_mode", rule: 1, mode: "open" },
      })
    );
    expect((await readInstanceVaultRules()).rules).toHaveLength(1);
    const stale = await call(meta(), ctx(ELICIT), () =>
      handleVaultRulesPropose({
        level: "instance",
        base: "0000000000000000",
        change: { action: "add", match: "X/**", mode: "read-only" },
      })
    );
    expect((stale as ToolResult).isError).toBe(true);
  });

  it("a rule on a folder hidden from this client is shown redacted and not changed from here", async () => {
    await createBrainProfile({
      name: "Captain",
      mode: "assist",
      vaultWrite: ["Captain"],
      hideWorkFolder: true,
    });
    await writeInstanceVaultRules(
      [{ match: "Captain/**", mode: "read-only", note: "agent folder" }],
      getContextKVStore()
    );
    const r = await call(meta(), ctx(ELICIT), () => handleVaultRules({}));
    expect(text(r)).not.toContain("Captain/**");
    expect(text(r)).toContain('"hidden": true');
    const base = String((body(r).instance as { base: string }).base);
    const refused = await call(meta(), ctx(ELICIT), () =>
      handleVaultRulesPropose({ level: "instance", base, change: { action: "remove", rule: 1 } })
    );
    expect(body(refused).error).toMatch(/hidden from this client/);
  });

  it("Asks first cannot propose vault rules", async () => {
    const r = await call(meta({ access: "assist" }), ctx(ELICIT), () =>
      handleVaultRulesPropose({
        level: "instance",
        base: "x",
        change: { action: "add", match: "A/**", mode: "read-only" },
      })
    );
    expect(isInputRequiredResult(r)).toBe(false);
    expect((r as ToolResult).isError).toBe(true);
  });

  it("direction: only provable restrictions count as tightening", () => {
    const rules = [{ match: "A/**", mode: "open" as const }];
    expect(applyVaultRuleOp(rules, { action: "add", match: "B/**", mode: "open" })).toMatchObject({
      ok: true,
      tightening: true,
    });
    expect(
      applyVaultRuleOp(rules, { action: "add", match: "B/**", mode: "open", position: 1 })
    ).toMatchObject({ ok: true, tightening: false });
    expect(
      applyVaultRuleOp(rules, { action: "add", match: "B/**", mode: "read-only", position: 1 })
    ).toMatchObject({ ok: true, tightening: true });
    expect(applyVaultRuleOp(rules, { action: "remove", rule: 1 })).toMatchObject({
      ok: true,
      tightening: false,
    });
    expect(modeNoLooser("open", "approval")).toBe(true);
    expect(modeNoLooser("read-only", "append-only")).toBe(false);
    expect(namesHiddenFolder("Captain/**", ["Captain"])).toBe(true);
    expect(namesHiddenFolder("Notes/**", ["Captain"])).toBe(false);
  });
});

// ── PAR-05 ───────────────────────────────────────────────────────────

describe("PAR-05 — kebab_status with connectors and health", () => {
  it("the default answer is unchanged; detail health adds statuses and dashboard links, no secret", async () => {
    // Built by concatenation: no literal token-shaped string in the repository.
    const secret = "gh" + "p_" + "secretvalue_never_shown_123";
    vi.stubEnv("GITHUB_TOKEN", secret);
    const plain = await call(meta(), ctx(ELICIT), () => handleKebabStatus());
    expect(structured(plain).health).toBeUndefined();
    expect(text(plain)).not.toContain("## Connectors");
    const r = await call(meta(), ctx(ELICIT), () => handleKebabStatus({ detail: "health" }));
    const out = text(r);
    expect(out).not.toContain(secret);
    expect(JSON.stringify(structured(r))).not.toContain(secret);
    const health = structured(r).health as {
      connectors: { id: string; setup_link?: string }[];
      instance?: { health_link: string };
    };
    expect(Array.isArray(health.connectors)).toBe(true);
    for (const c of health.connectors) {
      if (c.setup_link) {
        expect(c.setup_link).toMatch(/^https:\/\/brain\.test\/config\?tab=connectors/);
      }
    }
    expect(health.instance?.health_link).toBe(
      "https://brain.test/config?tab=settings&section=health"
    );
  });

  it("a restricted client sees no instance section", async () => {
    const r = await call(meta({ access: "read", writeAllowed: false }), ctx(ELICIT), () =>
      handleKebabStatus({ detail: "health" })
    );
    expect((structured(r).health as { instance?: unknown }).instance).toBeUndefined();
  });
});

// ── Security review of lot M4 ────────────────────────────────────────

describe("security review of lot M4", () => {
  const captain = () =>
    createBrainProfile({
      name: "Captain",
      mode: "assist",
      vaultWrite: ["Captain"],
      hideWorkFolder: true,
    });

  it("M1: a profile whose folders sit inside another profile's hidden folder is not a restriction", async () => {
    await captain();
    const all = await createBrainProfile({ name: "All", mode: "full" });
    const reviewer = await createBrainProfile({
      name: "Reviewer",
      mode: "read",
      vaultRead: ["Captain"],
    });
    const notes = await createBrainProfile({ name: "Notes", mode: "read", vaultRead: ["Notes"] });
    const dev = await createManagedDevice({ label: "Desk", access: "full" });
    await bindDeviceToProfile(dev.tokenId, all.id);
    const b = await expectLink(meta(), () =>
      handleKebabConfig({ action: "propose", device: { id: dev.tokenId, profile: reviewer.id } })
    );
    expect(b.confirmed_in_browser_because).toContain("a hidden work folder it cannot see now");
    expect(await boundProfileOf(dev.tokenId)).toBe(all.id);
    // The same narrowing outside the hidden folder stays a restriction.
    const { result } = await confirmInClient(meta(), () =>
      handleKebabConfig({ action: "propose", device: { id: dev.tokenId, profile: notes.id } })
    );
    expect(result.isError).toBeFalsy();
    expect(await boundProfileOf(dev.tokenId)).toBe(notes.id);
  });

  it("M1: a read folder inside the agents folder is not a restriction either", async () => {
    const all = rightsOfProfile({ ...synthesizedDefaultProfile(), id: "all", mode: "full" });
    const agentNotes = rightsOfProfile({
      ...synthesizedDefaultProfile(),
      id: "agent-reader",
      mode: "read",
      vaultRead: ["Agents/cos"],
    });
    const cmp = await compareRights(all, agentNotes, "confirm");
    expect(cmp.why).toContain("a hidden work folder it cannot see now");
  });

  it("L1: tools outside the current list, and looser rules on unknown tools or groups, are widenings", async () => {
    const base = { ...synthesizedDefaultProfile(), id: "p", mode: "full" as const };
    const from = rightsOfProfile({ ...base, tools: ["vault_read", "vault_search"] });
    const extra = rightsOfProfile({ ...base, tools: ["vault_read", "custom_tool_not_registered"] });
    expect((await compareRights(from, extra, "confirm")).why).toContain(
      "tools outside its current tool list"
    );
    const plain = rightsOfProfile(base);
    const unknownRule = rightsOfProfile({
      ...base,
      rules: { custom_tool_not_registered: "allow" },
    });
    expect((await compareRights(plain, unknownRule, "confirm")).why).toContain(
      "rules that allow more for tools or groups"
    );
    const groupRule = rightsOfProfile({ ...base, groupRules: { "custom:write": "allow" } });
    expect((await compareRights(plain, groupRule, "confirm")).why).toContain(
      "rules that allow more for tools or groups"
    );
    const blocked = rightsOfProfile({ ...base, groupRules: { "custom:write": "blocked" } });
    expect((await compareRights(plain, blocked, "confirm")).narrower).toBe(true);
  });

  it("L1: dynamic connectors are refreshed before comparing", async () => {
    const target = skillsConnector as { refresh: () => Promise<void> };
    const spy = vi.spyOn(target, "refresh");
    const p = rightsOfProfile({ ...synthesizedDefaultProfile(), id: "p", mode: "read" });
    await compareRights(p, p, "confirm");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("L2: a wildcard rule that may match a hidden folder is redacted", () => {
    const hidden = ["Captain/"];
    expect(namesHiddenFolder("Capt*/**", hidden)).toBe(true);
    expect(namesHiddenFolder("*/Captain/**", hidden)).toBe(true);
    expect(namesHiddenFolder("**/C?ptain/notes.md", hidden)).toBe(true);
    expect(namesHiddenFolder("**", hidden)).toBe(false);
    expect(namesHiddenFolder("*/**", hidden)).toBe(false);
    expect(namesHiddenFolder("Sources/**", hidden)).toBe(false);
    expect(namesHiddenFolder("System/**", ["System/audits/"])).toBe(false);
    expect(namesHiddenFolder("System/aud*/**", ["System/audits/"])).toBe(true);
  });

  it("L2/L3: the tester answers a hidden path like any other path", async () => {
    await captain();
    await writeInstanceVaultRules(
      [
        { match: "Capt*/**", mode: "read-only", note: "agent folder" },
        { match: "Sources/**", mode: "append-only" },
      ],
      getContextKVStore()
    );
    const list = await call(meta(), ctx(ELICIT), () => handleVaultRules({}));
    expect(text(list)).not.toContain("Capt*");
    const tested = async (p: string) => {
      const r = body(await call(meta(), ctx(ELICIT), () => handleVaultRules({ path: p })));
      return r.test as Record<string, unknown>;
    };
    const hidden = await tested("Captain/plan.md");
    const open = await tested("Elsewhere/plan.md");
    expect({ ...hidden, path: "" }).toEqual({ ...open, path: "" });
    expect(hidden.read_note).toBeUndefined();
    expect(hidden.decided_by).toBeNull();
    expect(JSON.stringify(hidden)).not.toContain("hidden");
    // A shown rule still decides, numbered as in the list.
    const src = await tested("Sources/a.md");
    expect(src.decided_by).toMatchObject({ level: "instance", rule: 2, mode: "append-only" });
  });

  it("L4: a client name with an invisible character is refused; names compare after NFKC and case folding", async () => {
    const { work } = await setup();
    const zeroWidth = await call(meta(), ctx(ELICIT), () =>
      handleKebabConfig({
        action: "propose",
        client: { name: "Tab\u200blet", profile_id: work.id },
      })
    );
    expect(body(zeroWidth).error).toMatch(/The name must be/);
    const bidi = await call(meta(), ctx(ELICIT), () =>
      handleKebabConfig({
        action: "propose",
        client: { name: "Tab\u202elet", profile_id: work.id },
      })
    );
    expect(body(bidi).error).toMatch(/The name must be/);
    const fullwidth = await call(meta(), ctx(ELICIT), () =>
      handleKebabConfig({
        action: "propose",
        client: { name: "\uff24\uff25\uff33\uff2b", profile_id: work.id },
      })
    );
    expect(body(fullwidth).error).toMatch(/already named/);
  });

  it("INFO b: a new client's confirmation lists every right of its profile", async () => {
    const { work } = await setup();
    const b = await expectLink(meta(), () =>
      handleKebabConfig({ action: "propose", client: { name: "Tablet", profile_id: work.id } })
    );
    const fields = (b.changes as { field: string }[]).map((l) => l.field);
    for (const f of [
      "Connectors",
      "Accounts",
      "Skills",
      "Daily ceilings",
      "Save skills without asking",
    ]) {
      expect(fields).toContain(f);
    }
  });

  it("INFO c: a rule's note is checked like a permanent rule's text", async () => {
    const r = await call(meta(), ctx(ELICIT), () => handleVaultRules({}));
    const base = String((body(r).instance as { base: string }).base);
    for (const note of ["see https" + "://example" + ".com", "read\u200bonly"]) {
      const res = await call(meta(), ctx(ELICIT), () =>
        handleVaultRulesPropose({
          level: "instance",
          base,
          change: { action: "add", match: "Archive/**", mode: "read-only", note },
        })
      );
      expect(isInputRequiredResult(res)).toBe(false);
      expect(body(res).error).toMatch(/The note/);
    }
    expect(
      applyVaultRuleOp([], { action: "add", match: "A/**", mode: "open", note: "Ｆｕｌｌ" })
    ).toMatchObject({ ok: true, rules: [{ match: "A/**", mode: "open", note: "Full" }] });
  });
});
