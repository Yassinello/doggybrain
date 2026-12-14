/**
 * Lot M1 (docs/specs/mcp-first-cdc.md §3, §4) — confirmation requests and
 * the B1 tools: skill_save, skill_delete, skill_restore,
 * brain_proposals_decide. On a real filesystem KV, through the in-client context the
 * transport sets (runInClientCall).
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
  CONFIRMATION_TTL_SECONDS,
  MAX_CONFIRMATION_ITEMS,
  MAX_CONFIRMATIONS_PER_CLIENT_PER_DAY,
  MAX_OPEN_CONFIRMATIONS_PER_CLIENT,
  createConfirmation,
  decideConfirmation,
  getConfirmation,
  verifyConfirmationSignature,
  type ConfirmationItem,
} from "@/core/confirmations";
import {
  handleBrainProposalsAction,
  handleBrainProposalsDecide,
  handleSkillDelete,
  handleSkillRestore,
  handleSkillSave,
} from "@/connectors/context/tools/skill-write";
import { handleSkillPropose } from "@/connectors/context/tools/proposals";
import { handleSkillTemplateInstall } from "@/connectors/context/tools/setup";
import {
  _resetSkillsCacheForTests,
  getSkill,
  getSkillCurrentVersion,
  getSkillVersion,
  getTrashedSkill,
} from "@/connectors/skills/store";
import { getProposalEntry, listProposalEntries } from "@/core/brain-proposals";

let tmp: string;
const prevKv = process.env["MYMCP_KV_PATH"];

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "doggybrain-confirm-"));
  process.env["MYMCP_KV_PATH"] = path.join(tmp, "kv.json");
  vi.stubEnv("KEBAB_PUBLIC_URL", "https://brain.test");
  resetKVStoreCache();
  _resetSkillsCacheForTests();
});

afterEach(async () => {
  await flushAuditWrites();
  await flushKVWrites();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (prevKv === undefined) delete process.env["MYMCP_KV_PATH"];
  else process.env["MYMCP_KV_PATH"] = prevKv;
  resetKVStoreCache();
  _resetSkillsCacheForTests();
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

const other = () => meta({ tokenId: "9f8e7d6c", label: "Phone", deviceId: "dev_pho0001" });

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

const SKILL_MD = (name = "status-update", body = "Write the weekly status update.") =>
  `---\nname: ${name}\ndescription: Weekly status update\n---\n${body}`;

interface Asked {
  state: string;
  message: string;
  schema: { properties: Record<string, { type: string; default?: boolean }>; required: string[] };
}

function asked(r: unknown): Asked {
  expect(isInputRequiredResult(r)).toBe(true);
  const ir = r as unknown as {
    requestState: string;
    inputRequests: Record<
      string,
      { method: string; params: { message: string; requestedSchema: Asked["schema"] } }
    >;
  };
  const req = ir.inputRequests[IN_CLIENT_INPUT_KEY]!;
  expect(req.method).toBe("elicitation/create");
  return {
    state: ir.requestState,
    message: req.params.message,
    schema: req.params.requestedSchema,
  };
}

const accept = (content: Record<string, unknown> = { approve: true }) => ({
  [IN_CLIENT_INPUT_KEY]: { action: "accept", content },
});

/** Ask in the client, then answer: the two rounds of one tools/call. */
async function confirmInClient<A>(
  m: CallerMeta,
  handler: (args: A) => Promise<ToolResult>,
  args: A,
  responses: Record<string, unknown> = accept()
) {
  const first = await call(m, ctx(ELICIT), () => handler(args));
  const a = asked(first);
  const second = await call(m, ctx(ELICIT, { state: a.state, responses }), () => handler(args));
  return { asked: a, result: second as ToolResult };
}

async function createSkill(name = "status-update", body?: string) {
  const { result } = await confirmInClient(meta(), handleSkillSave, {
    skill_md: SKILL_MD(name, body),
    source: "the user asked",
  });
  expect(result.isError).toBeFalsy();
  return result;
}

async function events() {
  await flushAuditWrites();
  return (await listAuditEvents({ limit: 1000 })).filter((e) => e.kind === "confirmation");
}

// ── MCP-02 skill_save ────────────────────────────────────────────────

describe("MCP-02 — skill_save", () => {
  it("creates a skill once confirmed in the client: one box per item, the full content, the undo", async () => {
    const { asked: a, result } = await confirmInClient(meta(), handleSkillSave, {
      skill_md: SKILL_MD(),
      source: "the user asked",
    });
    expect(a.message).toContain("Laptop");
    expect(a.message).toContain('New skill "status-update"');
    expect(a.message).toContain("> Write the weekly status update.");
    expect(a.schema.properties.item_1).toMatchObject({ type: "boolean", default: true });
    expect(a.schema.properties.approve).toMatchObject({ type: "boolean" });
    expect(a.schema.required).toEqual(["approve"]);
    expect(text(result)).toContain("Created (version 1)");
    expect(text(result)).toMatch(/To undo: skill_delete \{name: "status-update", base: 1\}$/);
    expect(structured(result)).toMatchObject({ status: "confirmed", confirmed_via: "client" });
    const skill = await getSkill("status_update");
    expect(skill?.content).toBe("Write the weekly status update.");
    const v1 = await getSkillVersion("status_update", 1);
    expect(v1).toMatchObject({
      by: "Laptop (confirmed in client)",
      source: "the user asked",
      confirmedVia: "client",
    });
  });

  it("saves a new version with base = the version read, and tells how to undo", async () => {
    await createSkill();
    const { result } = await confirmInClient(meta(), handleSkillSave, {
      skill_md: SKILL_MD("status-update", "Version two."),
      base: 1,
      source: "the user asked",
    });
    expect(text(result)).toContain("Saved as version 2.");
    expect(text(result)).toContain(
      'To undo: skill_restore {name: "status-update", version: 1, base: 2}'
    );
    expect((await getSkill("status_update"))?.content).toBe("Version two.");
  });

  it("a stale or missing base is a conflict that returns the current content; nothing is asked", async () => {
    await createSkill();
    for (const base of [undefined, 7]) {
      const r = await call(meta(), ctx(ELICIT), () =>
        handleSkillSave({ skill_md: SKILL_MD("status-update", "x"), base, source: "s" })
      );
      expect(isInputRequiredResult(r)).toBe(false);
      expect((r as ToolResult).isError).toBe(true);
      expect(structured(r)).toMatchObject({ error: "conflict", current_version: 1 });
      expect(text(r)).toContain("Write the weekly status update.");
    }
  });

  it("a version saved between the question and the answer is a conflict at apply time", async () => {
    await createSkill();
    const args = { skill_md: SKILL_MD("status-update", "Mine."), base: 1, source: "s" };
    const a = asked(await call(meta(), ctx(ELICIT), () => handleSkillSave(args)));
    // Another client saves version 2 meanwhile.
    await confirmInClient(other(), handleSkillSave, {
      skill_md: SKILL_MD("status-update", "Theirs."),
      base: 1,
      source: "s",
    });
    const r = await call(meta(), ctx(ELICIT, { state: a.state, responses: accept() }), () =>
      handleSkillSave(args)
    );
    expect(text(r)).toContain("Conflict");
    expect(text(r)).toContain("Theirs.");
    expect((await getSkill("status_update"))?.content).toBe("Theirs.");
  });

  it("PRP-03 refusals are the same as skill_propose's", async () => {
    const cases: [string, Record<string, string> | undefined, string][] = [
      [
        "---\nname: x\ndescription: d\nallowed-tools: Bash\n---\nbody",
        undefined,
        "allowed_tools_refused",
      ],
      [
        "---\nname: x\ndescription: d\nmodel: opus\n---\nbody",
        undefined,
        "unknown_frontmatter_key",
      ],
      ["---\nname: Bad_Name\ndescription: d\n---\nbody", undefined, "invalid_name"],
      ["---\nname: x\n---\nbody", undefined, "invalid_description"],
      ["---\nname: x\ndescription: d\n---\n", undefined, "empty_body"],
      [SKILL_MD("x"), { "run.sh": "rm -rf /" }, "executable_file"],
    ];
    for (const [skill_md, files, code] of cases) {
      const saved = await call(meta(), ctx(ELICIT), () =>
        handleSkillSave({ skill_md, ...(files ? { files } : {}), source: "s" })
      );
      expect(isInputRequiredResult(saved)).toBe(false);
      expect(JSON.parse(text(saved))).toMatchObject({ error: code });
      const proposed = await call(meta(), ctx(undefined), () =>
        handleSkillPropose({ skill_md, ...(files ? { files } : {}), source: "s" })
      );
      expect(JSON.parse(text(proposed))).toMatchObject({ error: code });
    }
  });
});

// ── MCP-01 paths, digest, expiry, caps ───────────────────────────────

describe("MCP-01 — the three paths", () => {
  it("path 2: a client without elicitation gets one signed link; the link path applies once", async () => {
    const r = await call(meta(), ctx(undefined), () =>
      handleSkillSave({ skill_md: SKILL_MD(), source: "s" })
    );
    expect(isInputRequiredResult(r)).toBe(false);
    const s = structured(r);
    expect(s).toMatchObject({ status: "pending" });
    const id = s.confirmation_id as string;
    expect(id).toMatch(/^cfm_[a-f0-9]{32}$/);
    const url = new URL(s.confirm_url as string);
    expect(url.pathname).toBe(`/approve/${id}`);
    expect(await verifyConfirmationSignature(id, null, url.searchParams.get("sig"))).toBe(true);
    expect(await verifyConfirmationSignature(id, "other", url.searchParams.get("sig"))).toBe(false);
    expect(text(r)).toContain("signed in");
    expect(await getSkill("status_update")).toBeNull();
    const rec = (await getConfirmation(id))!;
    const done = await decideConfirmation(id, {
      decision: "confirm",
      selected: [0],
      digest: rec.digest,
      via: "link",
    });
    expect(done).toMatchObject({
      ok: true,
      request: { status: "confirmed", confirmedVia: "link" },
    });
    expect((await getSkill("status_update"))?.content).toBe("Write the weekly status update.");
    expect(
      await decideConfirmation(id, {
        decision: "confirm",
        selected: [0],
        digest: rec.digest,
        via: "link",
      })
    ).toMatchObject({ ok: false, error: "already_decided" });
    // A decided request keeps no content.
    const kept = (await getConfirmation(id))!;
    expect(JSON.stringify(kept)).not.toContain("Write the weekly status update.");
    // The tool tells the outcome.
    const st = await call(meta(), ctx(undefined), () =>
      handleBrainProposalsAction({ action: "status", confirmation_id: id })
    );
    expect(text(st)).toContain("To undo: skill_delete");
  });

  it("MCP-07: a client with 'Confirm in this client' off gets the link even if it declares elicitation", async () => {
    const r = await call(meta({ confirmInClient: false }), ctx(ELICIT), () =>
      handleSkillSave({ skill_md: SKILL_MD(), source: "s" })
    );
    expect(isInputRequiredResult(r)).toBe(false);
    expect(structured(r).confirm_url).toBeDefined();
  });

  it("a profile that approves in the Inbox gets the link", async () => {
    const r = await call(meta({ approvalChannel: "inbox" }), ctx(ELICIT), () =>
      handleSkillSave({ skill_md: SKILL_MD(), source: "s" })
    );
    expect(structured(r).confirm_url).toBeDefined();
  });

  it("over 6 000 characters: a summary and the link, never a truncated form", async () => {
    const r = await call(meta(), ctx(ELICIT), () =>
      handleSkillSave({ skill_md: SKILL_MD("big", "x".repeat(6500)), source: "s" })
    );
    expect(isInputRequiredResult(r)).toBe(false);
    expect(text(r)).toContain("too long to show in full");
    expect(text(r)).not.toContain("x".repeat(100));
  });

  it("XMF-03: Asks first never confirms — skill_save, skill_delete and skill_restore become Inbox proposals", async () => {
    await createSkill();
    const assist = meta({ access: "assist", writeAllowed: false });
    const saved = await call(assist, ctx(ELICIT), () =>
      handleSkillSave({ skill_md: SKILL_MD("status-update", "v2"), base: 1, source: "s" })
    );
    expect(isInputRequiredResult(saved)).toBe(false);
    expect(structured(saved)).toMatchObject({ status: "pending" });
    expect(structured(saved).proposal_id).toMatch(/^prp_/);
    const deleted = await call(assist, ctx(ELICIT), () =>
      handleSkillDelete({ name: "status-update", base: 1, source: "s" })
    );
    const del = (await getProposalEntry(structured(deleted).proposal_id as string))!;
    expect(del.proposal.target).toMatchObject({ kind: "skill", delete: true });
    const restored = await call(assist, ctx(ELICIT), () =>
      handleSkillRestore({ name: "status-update", version: 1, source: "s" })
    );
    expect(structured(restored).proposal_id).toMatch(/^prp_/);
    expect(await getSkillCurrentVersion("status_update")).toBe(1);
    // An Asks first client never decides.
    const decided = await call(assist, ctx(ELICIT), () =>
      handleBrainProposalsDecide({
        items: [{ id: del.proposal.id, decision: "accept" }],
        source: "s",
      })
    );
    expect(JSON.parse(text(decided))).toMatchObject({ error: "asks_first" });
  });

  it("declining in the client writes nothing; an unchecked item is skipped", async () => {
    const { result } = await confirmInClient(
      meta(),
      handleSkillSave,
      { skill_md: SKILL_MD(), source: "s" },
      { [IN_CLIENT_INPUT_KEY]: { action: "decline" } }
    );
    expect(text(result)).toContain("declined");
    expect(await getSkill("status_update")).toBeNull();
    const unchecked = await confirmInClient(
      meta(),
      handleSkillSave,
      { skill_md: SKILL_MD(), source: "s" },
      accept({ approve: true, item_1: false })
    );
    expect(structured(unchecked.result)).toMatchObject({ status: "declined" });
    expect(await getSkill("status_update")).toBeNull();
  });

  it("a retry with other arguments, or from another client, is refused", async () => {
    const args = { skill_md: SKILL_MD(), source: "s" };
    const a = asked(await call(meta(), ctx(ELICIT), () => handleSkillSave(args)));
    const changed = await call(meta(), ctx(ELICIT, { state: a.state, responses: accept() }), () =>
      handleSkillSave({ ...args, skill_md: SKILL_MD("status-update", "Something else.") })
    );
    expect(structured(changed).error).toBe("error_confirmation_arguments_changed");
    const foreign = await call(other(), ctx(ELICIT, { state: a.state, responses: accept() }), () =>
      handleSkillSave(args)
    );
    expect(structured(foreign).error).toBe("error_confirmation_state_invalid");
    expect(await getSkill("status_update")).toBeNull();
  });
});

describe("MCP-01 — digest, expiry, caps, tenants", () => {
  const item: ConfirmationItem = {
    kind: "skill_delete",
    id: "nothing",
    name: "nothing",
    base: 1,
  };
  const create = (n = 1) =>
    runWithCallerMeta(meta(), () =>
      createConfirmation({
        tool: "skill_delete",
        args: { n },
        items: Array.from({ length: n }, () => item),
        shown: Array.from({ length: n }, (_, i) => ({ title: `t${i}`, text: "x" })),
        source: "s",
      })
    );

  it("what is shown is what is applied: another digest, or a changed record, is refused", async () => {
    const c = await create();
    if (!c.ok) throw new Error("not created");
    const id = c.request.id;
    expect(
      await decideConfirmation(id, {
        decision: "confirm",
        selected: [0],
        digest: "0".repeat(64),
        via: "link",
      })
    ).toMatchObject({ ok: false, error: "digest_mismatch" });
    // The stored content changed behind the digest.
    const kv = getContextKVStore();
    const key = `confirm:${id.slice(4)}:content`;
    const rec = JSON.parse((await kv.get(key))!);
    rec.shown[0].text = "something else";
    await kv.set(key, JSON.stringify(rec));
    expect(
      await decideConfirmation(id, {
        decision: "confirm",
        selected: [0],
        digest: c.request.digest,
        via: "link",
      })
    ).toMatchObject({ ok: false, error: "digest_mismatch" });
    expect(
      (await events()).some((e) => e.outcome === "refused" && e.reason === "digest_mismatch")
    ).toBe(true);
  });

  it("expires after 24 hours without effect, and the Activity notes it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const c = await create();
    if (!c.ok) throw new Error("not created");
    vi.setSystemTime(Date.now() + CONFIRMATION_TTL_SECONDS * 1000 + 1000);
    expect(
      await decideConfirmation(c.request.id, {
        decision: "confirm",
        selected: [0],
        digest: c.request.digest,
        via: "link",
      })
    ).toMatchObject({ ok: false, error: "expired" });
    expect((await getConfirmation(c.request.id))?.status).toBe("expired");
    expect((await events()).map((e) => e.outcome)).toContain("expired");
  });

  it(`caps: ${MAX_CONFIRMATION_ITEMS} items per request, ${MAX_OPEN_CONFIRMATIONS_PER_CLIENT} open requests per client`, async () => {
    expect(await create(MAX_CONFIRMATION_ITEMS + 1)).toMatchObject({
      ok: false,
      code: "too_many_items",
    });
    for (let i = 0; i < MAX_OPEN_CONFIRMATIONS_PER_CLIENT; i++) {
      expect(await create()).toMatchObject({ ok: true });
    }
    expect(await create()).toMatchObject({ ok: false, code: "too_many_open" });
    // Another client is not affected.
    const theirs = await runWithCallerMeta(other(), () =>
      createConfirmation({
        tool: "skill_delete",
        args: {},
        items: [item],
        shown: [{ title: "t", text: "x" }],
        source: "s",
      })
    );
    expect(theirs).toMatchObject({ ok: true });
  });

  it("XMF-05: a request of one tenant does not exist in another", async () => {
    const c = await runWithTenant("alpha", () => create());
    if (!c.ok) throw new Error("not created");
    expect(await runWithTenant("alpha", () => getConfirmation(c.request.id))).not.toBeNull();
    expect(await runWithTenant("beta", () => getConfirmation(c.request.id))).toBeNull();
    expect(await getConfirmation(c.request.id)).toBeNull();
  });

  it("XMF-06: the Activity records created / confirmed and each applied item, never the skill content", async () => {
    await createSkill("status-update", "SECRET-BODY-TEXT");
    const list = await events();
    expect(list.map((e) => e.outcome).sort()).toEqual(["applied", "confirmed", "created"]);
    const applied = list.find((e) => e.outcome === "applied")!;
    expect(applied).toMatchObject({ reason: "skill_saved", channel: "client", tool: "skill_save" });
    expect(applied.target).toMatch(/^cfm_[a-f0-9]{32} · skill status-update$/);
    expect(JSON.stringify(list)).not.toContain("SECRET-BODY-TEXT");
  });
});

// ── MCP-03 delete / restore ──────────────────────────────────────────

describe("MCP-03 — skill_delete and skill_restore", () => {
  it("delete moves the skill to a 30-day trash; restore brings it back as version N+1", async () => {
    await createSkill();
    const del = await confirmInClient(meta(), handleSkillDelete, {
      name: "status-update",
      base: 1,
      source: "s",
    });
    expect(text(del.result)).toContain('To undo: skill_restore {name: "status-update"}');
    expect(await getSkill("status_update")).toBeNull();
    expect(await getTrashedSkill("status_update")).not.toBeNull();
    const res = await confirmInClient(meta(), handleSkillRestore, {
      name: "status-update",
      source: "s",
    });
    expect(text(res.result)).toContain("Restored from the trash as version 2.");
    expect((await getSkill("status_update"))?.content).toBe("Write the weekly status update.");
    expect(await getSkillCurrentVersion("status_update")).toBe(2);
    expect(await getTrashedSkill("status_update")).toBeNull();
  });

  it("restoring a version makes it version N+1; a stale base is a conflict", async () => {
    await createSkill();
    await confirmInClient(meta(), handleSkillSave, {
      skill_md: SKILL_MD("status-update", "Two."),
      base: 1,
      source: "s",
    });
    const listed = await call(meta(), ctx(ELICIT), () =>
      handleSkillRestore({ name: "status-update", source: "s" })
    );
    expect(structured(listed)).toMatchObject({ error: "version_required", versions: [1, 2] });
    const stale = await call(meta(), ctx(ELICIT), () =>
      handleSkillRestore({ name: "status-update", version: 1, base: 1, source: "s" })
    );
    expect(structured(stale)).toMatchObject({ error: "conflict", current_version: 2 });
    const r = await confirmInClient(meta(), handleSkillRestore, {
      name: "status-update",
      version: 1,
      base: 2,
      source: "s",
    });
    expect(text(r.result)).toContain("Version 1 restored as version 3.");
    expect(text(r.result)).toContain(
      'To undo: skill_restore {name: "status-update", version: 2, base: 3}'
    );
    expect((await getSkill("status_update"))?.content).toBe("Write the weekly status update.");
  });

  it("delete with a stale base is a conflict", async () => {
    await createSkill();
    const r = await call(meta(), ctx(ELICIT), () =>
      handleSkillDelete({ name: "status-update", base: 3, source: "s" })
    );
    expect(structured(r)).toMatchObject({ error: "conflict", current_version: 1 });
    expect(await getSkill("status_update")).not.toBeNull();
  });
});

// ── MCP-04 brain_proposals_decide ────────────────────────────────────

describe("MCP-04 — brain_proposals_decide", () => {
  async function propose(m: CallerMeta, name: string) {
    const r = await call(m, ctx(undefined), () =>
      handleSkillPropose({ skill_md: SKILL_MD(name, `Body of ${name}.`), source: "s" })
    );
    return structured(r).proposal_id as string;
  }

  it("a mixed batch of another client's proposals: accepted and refused, one unchecked", async () => {
    const a = await propose(other(), "alpha");
    const b = await propose(other(), "beta");
    const c = await propose(other(), "gamma");
    const { asked: q, result } = await confirmInClient(
      meta(),
      handleBrainProposalsDecide,
      {
        items: [
          { id: a, decision: "accept" },
          { id: b, decision: "reject" },
          { id: c, decision: "accept" },
        ],
        source: "s",
      },
      accept({ approve: true, item_3: false })
    );
    expect(q.message).toContain("Body of alpha.");
    expect(Object.keys(q.schema.properties)).toEqual(["item_1", "item_2", "item_3", "approve"]);
    expect(text(result)).toContain("Unchecked");
    expect((await getProposalEntry(a))!.decision?.status).toBe("accepted");
    expect((await getProposalEntry(b))!.decision?.status).toBe("rejected");
    expect((await getProposalEntry(c))!.decision).toBeNull();
    expect((await getSkill("alpha"))?.content).toBe("Body of alpha.");
    expect(await getSkill("gamma")).toBeNull();
  });

  it("a client never decides its own proposals in the client: the link, even with elicitation", async () => {
    const own = await propose(meta(), "alpha");
    const r = await call(meta(), ctx(ELICIT), () =>
      handleBrainProposalsDecide({ items: [{ id: own, decision: "accept" }], source: "s" })
    );
    expect(isInputRequiredResult(r)).toBe(false);
    expect(text(r)).toContain("never decides its own proposals");
    expect(structured(r).confirm_url).toBeDefined();
  });

  it("a proposal whose target changed is a conflict at apply time; the digest is checked", async () => {
    const p = await propose(other(), "alpha");
    const args = { items: [{ id: p, decision: "accept" as const }], source: "s" };
    const q = asked(await call(meta(), ctx(ELICIT), () => handleBrainProposalsDecide(args)));
    // The skill is created meanwhile.
    await createSkill("alpha", "Someone else's.");
    const r = await call(meta(), ctx(ELICIT, { state: q.state, responses: accept() }), () =>
      handleBrainProposalsDecide(args)
    );
    expect(text(r)).toMatch(/changed|Conflict/i);
    expect((await getProposalEntry(p))!.decision).toBeNull();
    expect((await getSkill("alpha"))?.content).toBe("Someone else's.");
  });

  it("list stays byte-identical without an action; read clients cannot decide", async () => {
    await propose(other(), "alpha");
    const listed = await call(meta(), ctx(undefined), () => handleBrainProposalsAction({}));
    expect(text(listed)).toMatch(/^1 proposal: 1 pending\./);
    const read = await call(meta({ access: "read", writeAllowed: false }), ctx(ELICIT), () =>
      handleBrainProposalsDecide({
        items: [{ id: "prp_0000000000000000", decision: "accept" }],
        source: "s",
      })
    );
    expect(JSON.parse(text(read))).toMatchObject({ error: "read_only" });
    expect((await listProposalEntries()).length).toBe(1);
  });
});

// ── MCP-06 / MCP-08 ──────────────────────────────────────────────────

describe("MCP-06 — Save skills without asking", () => {
  it("off ⇒ confirmation; on ⇒ saved at once, with a version, an Activity event and the undo", async () => {
    const off = await call(meta(), ctx(ELICIT), () =>
      handleSkillSave({ skill_md: SKILL_MD(), source: "s" })
    );
    expect(isInputRequiredResult(off)).toBe(true);
    const on = await call(meta({ saveSkillsDirectly: true }), ctx(ELICIT), () =>
      handleSkillSave({ skill_md: SKILL_MD(), source: "s" })
    );
    expect(isInputRequiredResult(on)).toBe(false);
    expect(text(on)).toContain("Saved without asking");
    expect(text(on)).toContain('To undo: skill_delete {name: "status-update", base: 1}');
    expect(await getSkillVersion("status_update", 1)).toMatchObject({
      by: "Laptop (saved without asking)",
      confirmedVia: "setting",
    });
    const applied = (await events()).find((e) => e.outcome === "applied");
    expect(applied).toMatchObject({ channel: "setting", reason: "skill_saved" });
  });
});

describe("MCP-08 — skill_template_install", () => {
  it("installs directly, with the template author, an Activity event and the undo", async () => {
    const r = await runWithCallerMeta(meta(), () =>
      handleSkillTemplateInstall({ name: "morning-brief" })
    );
    expect(text(r)).toMatch(
      /created\. Load it with skill_load .*\. To undo: skill_delete \{name: ".+", base: 1\}$/
    );
    expect(await getSkillVersion("morning_brief", 1)).toMatchObject({
      by: "template via Laptop",
      confirmedVia: "template",
    });
    const ev = (await events()).find((e) => e.reason === "template_installed");
    expect(ev).toMatchObject({
      channel: "template",
      outcome: "applied",
      tool: "skill_template_install",
    });
  });
});

// ── Security review of lot M1: one regression test per finding ───────

describe("Lot M1 review — finding 1: deciding proposals is a write, gated as one", () => {
  async function propose(m: CallerMeta, name: string, tags?: string) {
    const md = tags
      ? `---\nname: ${name}\ndescription: d\ntags: [${tags}]\n---\nBody of ${name}.`
      : SKILL_MD(name, `Body of ${name}.`);
    const r = await call(m, ctx(undefined), () =>
      handleSkillPropose({ skill_md: md, source: "s" })
    );
    return structured(r).proposal_id as string;
  }
  const decide = (m: CallerMeta, id: string) =>
    call(m, ctx(ELICIT), () =>
      handleBrainProposalsDecide({ items: [{ id, decision: "accept" }], source: "s" })
    );

  it("brain_proposals is a read without decide; brain_proposals_decide is a memory write", async () => {
    const { contextConnector } = await import("@/connectors/context/manifest");
    const list = contextConnector.tools.find((t) => t.name === "brain_proposals")!;
    const dec = contextConnector.tools.find((t) => t.name === "brain_proposals_decide")!;
    expect(list.destructive).toBe(false);
    expect(JSON.stringify(Object.keys(list.schema))).not.toContain("items");
    expect(dec).toMatchObject({ destructive: true, memoryWrite: true, effect: "memory" });
    const { decideToolAccess } = await import("@/core/tool-access");
    const gate = (access: "read" | "assist" | "memory") =>
      decideToolAccess(dec, { access, tools: null, approvalMode: "link" }, "context");
    expect(gate("read")).toMatchObject({ allowed: false });
    expect(gate("assist")).toMatchObject({ allowed: false });
    expect(gate("memory")).toMatchObject({ allowed: true, approval: false });
  });

  it("the decider's rules for the matching write tool apply: blocked, Needs approval, a blocked group", async () => {
    const id = await propose(other(), "alpha");
    const cases: [Partial<CallerMeta>, string][] = [
      [{ rules: { skill_save: "blocked" } }, "not_allowed"],
      [{ rules: { skill_save: "approval" } }, "needs_approval"],
      [{ groupRules: { "context:write": "blocked" } }, "not_allowed"],
      [{ rules: { brain_proposals_decide: "approval" } }, "needs_approval"],
    ];
    for (const [over, code] of cases) {
      const r = await decide(meta(over), id);
      expect(isInputRequiredResult(r), code).toBe(false);
      expect(structured(r).error, JSON.stringify(over)).toBe(code);
    }
    expect((await getProposalEntry(id))!.decision).toBeNull();
    expect(await getSkill("alpha")).toBeNull();
  });

  it("a fact proposal follows memory_remember's rules, and the decider's vault read folders", async () => {
    const { createProposal, proposalBudgetFor, ABSENT_BASE } =
      await import("@/core/brain-proposals");
    const p = await runWithCallerMeta(other(), async () =>
      createProposal(
        {
          type: "fact",
          author: { deviceId: "dev_pho0001", label: "Phone" },
          source: "s",
          target: {
            kind: "fact",
            subject: "Maria",
            path: "Memory/maria.md",
            replaces: null,
            tenant: null,
          },
          payload: {
            subject: "Maria",
            fact: "Likes tea",
            category: "people",
            tags: [],
            source: "s",
            date: "2026-12-14",
            line: "- Likes tea",
          },
          base: ABSENT_BASE,
        },
        await proposalBudgetFor({ tokenId: "9f8e7d6c", access: "full" })
      )
    );
    const blocked = await decide(meta({ rules: { memory_remember: "approval" } }), p.id);
    expect(structured(blocked).error).toBe("needs_approval");
    const zoned = await decide(meta({ vaultRead: ["Projects/"] }), p.id);
    expect(structured(zoned).error).toBe("not_found");
    expect(isInputRequiredResult(await decide(meta(), p.id))).toBe(true);
  });

  it("lot M2: a rule proposal follows rule_add's rules, and the decider's profile", async () => {
    const { createProposal, proposalBudgetFor, ABSENT_BASE } =
      await import("@/core/brain-proposals");
    const p = await runWithCallerMeta(other(), async () =>
      createProposal(
        {
          type: "rule",
          author: { deviceId: "dev_pho0001", label: "Phone" },
          source: "s",
          target: { kind: "rule", action: "add", ruleId: null, tenant: null },
          payload: { text: "Answer in French.", scope: { profiles: ["writer"] } },
          base: ABSENT_BASE,
        },
        await proposalBudgetFor({ tokenId: "9f8e7d6c", access: "full" })
      )
    );
    expect(structured(await decide(meta({ rules: { rule_add: "blocked" } }), p.id)).error).toBe(
      "not_allowed"
    );
    expect(structured(await decide(meta({ rules: { rule_add: "approval" } }), p.id)).error).toBe(
      "needs_approval"
    );
    // A memory client bound to "default" does not see a rule for "writer".
    const hidden = await decide(meta({ access: "memory" }), p.id);
    expect(structured(hidden).error).toBe("not_found");
    expect(text(hidden)).not.toContain("Answer in French.");
    expect(isInputRequiredResult(await decide(meta(), p.id))).toBe(true);
  });

  it("a skill outside the decider's skill scope is unknown to it: never shown in the question", async () => {
    const { runWithSkillScope } = await import("@/core/token-scope");
    const id = await propose(other(), "secret-skill", "finance");
    const r = await runWithSkillScope(["work"], () => decide(meta(), id));
    expect(isInputRequiredResult(r)).toBe(false);
    expect(structured(r).error).toBe("not_found");
    expect(text(r)).not.toContain("Body of secret-skill.");
  });
});

describe("Lot M1 review — finding 2: a Needs approval rule on a B1 tool sends it to the Inbox", () => {
  it("skill_save, skill_delete and skill_restore propose under a Needs approval rule, even with Save skills directly", async () => {
    await createSkill();
    const saved = await call(
      meta({ rules: { skill_save: "approval" }, saveSkillsDirectly: true }),
      ctx(ELICIT),
      () => handleSkillSave({ skill_md: SKILL_MD("status-update", "v2"), base: 1, source: "s" })
    );
    expect(isInputRequiredResult(saved)).toBe(false);
    expect(structured(saved).proposal_id).toMatch(/^prp_/);
    const deleted = await call(meta({ rules: { skill_delete: "approval" } }), ctx(ELICIT), () =>
      handleSkillDelete({ name: "status-update", base: 1, source: "s" })
    );
    expect(structured(deleted).proposal_id).toMatch(/^prp_/);
    const restored = await call(
      meta({ groupRules: { "context:write": "approval" } }),
      ctx(ELICIT),
      () => handleSkillRestore({ name: "status-update", version: 1, base: 1, source: "s" })
    );
    expect(structured(restored).proposal_id).toMatch(/^prp_/);
    expect(await getSkillCurrentVersion("status_update")).toBe(1);
    expect((await getSkill("status_update"))?.content).toBe("Write the weekly status update.");
  });

  it("the grid shows Needs approval for brain_proposals_decide under that rule, with no transport approval", async () => {
    const { describeToolState } = await import("@/core/tool-rules");
    const { decideToolAccess } = await import("@/core/tool-access");
    const tool = {
      name: "brain_proposals_decide",
      destructive: true,
      memoryWrite: true,
      effect: "memory" as const,
    };
    const c = {
      access: "full" as const,
      tools: null,
      approvalMode: "confirm" as const,
      rules: { brain_proposals_decide: "approval" as const },
    };
    expect(describeToolState(tool, c, "context").state).toBe("approval");
    expect(decideToolAccess(tool, c, "context")).toEqual({ allowed: true, approval: false });
  });
});

describe("Lot M1 review — finding 3: no skill content kept in confirmation records", () => {
  it("an apply-time conflict stores no content; only the live answer has it", async () => {
    await createSkill();
    const first = await call(meta(), ctx(undefined), () =>
      handleSkillSave({ skill_md: SKILL_MD("status-update", "Mine."), base: 1, source: "s" })
    );
    const id = structured(first).confirmation_id as string;
    await confirmInClient(other(), handleSkillSave, {
      skill_md: SKILL_MD("status-update", "Theirs-SECRET."),
      base: 1,
      source: "s",
    });
    const rec = (await getConfirmation(id))!;
    const done = await decideConfirmation(id, {
      decision: "confirm",
      selected: [0],
      digest: rec.digest,
      via: "link",
    });
    if (!done.ok) throw new Error(done.error);
    expect(done.request.results?.[0]).toMatchObject({ outcome: "conflict" });
    // Live (the owner's browser has no skill scope): the current content.
    expect(done.request.results?.[0]?.current).toContain("Theirs-SECRET.");
    expect(done.request.results?.[0]?.message).not.toContain("Theirs-SECRET.");
    const kv = getContextKVStore();
    expect(await kv.get(`confirm:${id.slice(4)}`)).not.toContain("Theirs-SECRET.");
    expect(await kv.get(`confirm:${id.slice(4)}:content`)).toBeNull();
    const st = await call(meta(), ctx(undefined), () =>
      handleBrainProposalsAction({ action: "status", confirmation_id: id })
    );
    expect(text(st)).toContain("Conflict");
    expect(text(st)).not.toContain("Theirs-SECRET.");
  });

  it("a skill the client cannot see any more: no content in the retry, nor in an apply-time conflict", async () => {
    const { runWithSkillScope } = await import("@/core/token-scope");
    await createSkill("status-update", "Old.");
    const args = { skill_md: SKILL_MD("status-update", "Mine."), base: 1, source: "s" };
    const a = asked(await call(meta(), ctx(ELICIT), () => handleSkillSave(args)));
    await confirmInClient(other(), handleSkillSave, {
      skill_md: `---\nname: status-update\ndescription: d\ntags: [finance]\n---\nHidden-NOW.`,
      base: 1,
      source: "s",
    });
    const r = await runWithSkillScope(["work"], () =>
      call(meta(), ctx(ELICIT, { state: a.state, responses: accept() }), () =>
        handleSkillSave(args)
      )
    );
    expect((r as ToolResult).isError).toBe(true);
    expect(text(r)).not.toContain("Hidden-NOW.");
    expect((await getSkill("status_update"))?.content).toBe("Hidden-NOW.");
    const { applyConfirmationItem } = await import("@/core/confirmation-items");
    const out = await runWithSkillScope(["work"], () =>
      applyConfirmationItem(
        { kind: "skill_delete", id: "status_update", name: "status-update", base: 1 },
        { author: { deviceId: "dev_lap0001", label: "Laptop" }, source: "s", via: "client" }
      )
    );
    expect(out.outcome).toBe("conflict");
    expect(out.current).toBeUndefined();
    expect(out.message).not.toContain("Hidden-NOW.");
  });

  it("a pending request keeps its content only until it expires, read or not", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const r = await call(meta(), ctx(undefined), () =>
      handleSkillSave({ skill_md: SKILL_MD("pending", "PENDING-BODY."), source: "s" })
    );
    const hex = (structured(r).confirmation_id as string).slice(4);
    const kv = getContextKVStore();
    expect(await kv.get(`confirm:${hex}`)).not.toContain("PENDING-BODY.");
    expect(await kv.get(`confirm:${hex}:content`)).toContain("PENDING-BODY.");
    vi.setSystemTime(Date.now() + CONFIRMATION_TTL_SECONDS * 1000 + 1000);
    expect(await kv.get(`confirm:${hex}:content`)).toBeNull();
    expect(await kv.get(`confirm:${hex}`)).not.toBeNull();
  });
});

describe("Lot M1 review — finding 4: the in-client limit measures the rendered question", () => {
  it("raw text under 6 000 characters that renders over it gets the link", async () => {
    const body = Array.from({ length: 1500 }, () => "ab").join("\n");
    const md = SKILL_MD("many-lines", body);
    expect(md.length).toBeLessThan(6000);
    const r = await call(meta(), ctx(ELICIT), () => handleSkillSave({ skill_md: md, source: "s" }));
    expect(isInputRequiredResult(r)).toBe(false);
    expect(text(r)).toContain("too long to show in full");
  });
});

describe("Lot M1 review — finding 5: requests per client are capped per day", () => {
  it(`at most ${MAX_CONFIRMATIONS_PER_CLIENT_PER_DAY} requests a day, decided ones included`, async () => {
    const make = (m: CallerMeta) =>
      runWithCallerMeta(m, () =>
        createConfirmation({
          tool: "skill_delete",
          args: {},
          items: [{ kind: "skill_delete", id: "x", name: "x", base: 1 }],
          shown: [{ title: "t", text: "x" }],
          source: "s",
        })
      );
    for (let i = 0; i < MAX_CONFIRMATIONS_PER_CLIENT_PER_DAY; i++) {
      const c = await make(meta());
      if (!c.ok) throw new Error(`refused at ${i}: ${c.code}`);
      await decideConfirmation(c.request.id, {
        decision: "decline",
        digest: c.request.digest,
        via: "link",
      });
    }
    expect(await make(meta())).toMatchObject({ ok: false, code: "too_many_today" });
    expect(await make(other())).toMatchObject({ ok: true });
    // 50 creations and 50 decisions on the file KV (atomic renames): ~17 s
    // on a CI runner, so this one test gets a longer budget than the 15 s default.
  }, 60_000);
});

describe("Lot M1 review — finding 6: the approve page shows the claimed source as plain text", () => {
  it("renders rec.source through PlainText", async () => {
    const src = await fs.readFile(path.join(process.cwd(), "app/approve/[id]/page.tsx"), "utf8");
    expect(src).toContain("<PlainText text={rec.source} />");
    expect(src).not.toMatch(/>\{rec\.source\}</);
  });
});

describe("Lot M1 review — finding 7: skill_restore brings back tags and arguments", () => {
  it("restores the tags and arguments of the version, and says files are kept", async () => {
    await confirmInClient(meta(), handleSkillSave, {
      skill_md: `---\nname: tagged\ndescription: d\ntags: [work]\narguments:\n  - name: topic\n    description: the topic\n---\nOne.`,
      source: "s",
    });
    await confirmInClient(meta(), handleSkillSave, {
      skill_md: `---\nname: tagged\ndescription: d\ntags: [home]\n---\nTwo.`,
      base: 1,
      source: "s",
    });
    expect((await getSkill("tagged"))?.tags).toEqual(["home"]);
    const r = await confirmInClient(meta(), handleSkillRestore, {
      name: "tagged",
      version: 1,
      base: 2,
      source: "s",
    });
    expect(r.asked.message).toContain("bundled files");
    expect(text(r.result)).toContain("Not restored, kept as they are now: bundled files");
    const skill = (await getSkill("tagged"))!;
    expect(skill.content).toBe("One.");
    expect(skill.tags).toEqual(["work"]);
    expect(skill.arguments.map((a) => a.name)).toEqual(["topic"]);
  });
});
