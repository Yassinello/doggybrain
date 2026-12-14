/**
 * MCP-01 (docs/specs/mcp-first-cdc.md §3) — the confirmation request: one
 * object for "the owner confirms these content changes", whatever path the
 * confirmation takes.
 *
 * A tool of family B1 (`skill_save`, `skill_delete`, `skill_restore`,
 * `brain_proposals` decide) never writes on its first call. It builds the
 * list of items it would apply and what the owner reads for each (`shown`),
 * stores both under one digest, and asks:
 *
 *   1. in the conversation — the client declares form elicitation on the
 *      request, its profile approves in the client, "Confirm in this
 *      client" is on, it is not Asks first (`canAskInClient`), the items
 *      fit in 6 000 characters and none is a decision on the client's own
 *      proposal: an `input_required` form, one box per item (all checked)
 *      plus "Approve the checked items". The retry carries the answer and
 *      the signed `requestState`, bound to this request, its digest and
 *      the call's arguments;
 *   2. otherwise, one signed link per batch, `/approve/cfm_<id>`: it opens
 *      nothing without the owner's admin session in the browser (AGT-05: an
 *      MCP token can never confirm), shows every item in plain text, with a
 *      box per item;
 *   3. Asks first never reaches this module: its tools create Inbox
 *      proposals instead (XMF-03).
 *
 * Whatever the path, what is applied is exactly what was shown: the
 * stored record is re-hashed and compared with its digest, and with the
 * digest the confirming surface sent (link) or signed into the request
 * state (client). A request lives 24 hours, then expires without effect;
 * at most 20 items per request, 10 open requests and 50 requests a day
 * per client.
 *
 * Storage: tenant-scoped (`getContextKVStore`). `confirm:<32 hex>` holds
 * the metadata (titles, status, results: never skill content, kept 30
 * days); `confirm:<32 hex>:content` holds what the owner reads and what is
 * applied, with a TTL equal to the time left before expiry, and is deleted
 * at the decision: content never outlives the 24 hours, read or not. A lock
 * `confirm:<32 hex>:lock` makes the decision single; `confirm:dev:<hash>`
 * lists one client's requests of the last 24 hours (the caps).
 *
 * Activity (XMF-06): every request (created, confirmed, declined, expired)
 * and every applied item is an audit event of kind `confirmation`, with
 * the request id, the client and the path — never skill content.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { inputResponse } from "@modelcontextprotocol/server";
import { recordAuditEvent } from "./audit";
import { toMsg } from "./error-utils";
import { getPublicOrigin } from "./approvals";
import { argumentsHash, type GateArgs } from "./approval-gate";
import { canonicalJson, type SkillPayload } from "./brain-proposals";
import {
  IN_CLIENT_INPUT_KEY,
  IN_CLIENT_WINDOW_SECONDS,
  askInClientForm,
  canAskInClient,
  canConfirmInClient,
  confirmsInClient,
  field,
  inClientRetry,
  reveal,
  signInClientState,
  verifyInClientState,
  type InClientFormSchema,
} from "./in-client-approval";
import { getContextKVStore, getCurrentTenantId } from "./request-context";
import { getSigningSecret } from "./signing-secret";
import { getCallerMeta, type CallerMeta } from "./token-scope";
import type { ToolResult } from "./types";
import type { RuleScope } from "./permanent-rules";
import type { ConfigChange } from "./config-proposals";

// ── limits ───────────────────────────────────────────────────────────

export const CONFIRMATION_TTL_SECONDS = 24 * 60 * 60;
export const CONFIRMATION_RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const MAX_CONFIRMATION_ITEMS = 20;
export const MAX_OPEN_CONFIRMATIONS_PER_CLIENT = 10;
/** Requests one client may create in 24 hours, decided ones included. */
export const MAX_CONFIRMATIONS_PER_CLIENT_PER_DAY = 50;
/** Above this many characters of the rendered question (titles, texts, client, source), the conversation gets the link. */
export const IN_CLIENT_MAX_CHARS = 6000;
const LOCK_TTL_SECONDS = 60;

const KEY_PREFIX = "confirm:";
const HEX_RE = /^[a-f0-9]{32}$/;
export const CONFIRMATION_ID_RE = /^cfm_[a-f0-9]{32}$/;
const LINK_DOMAIN = "doggybrain-confirmation-link:v1";
const TENANT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

// ── the object (§3.1) ────────────────────────────────────────────────

/** A skill as `skill_save` would write it (validated like `skill_propose`, PRP-03). */
export interface SkillDraft extends SkillPayload {
  /** The existing skill id, `null` when the save creates the skill. */
  skillId: string | null;
}

export type ConfirmationItem =
  /** `base` = the version the agent read (absent = the skill must not exist). */
  | { kind: "skill_save"; skill: SkillDraft; base?: number }
  | { kind: "skill_delete"; id: string; name: string; base: number }
  /** No `version` = bring the skill back from the trash (`base` 0: not in the library). */
  | { kind: "skill_restore"; id: string; name: string; version?: number; base: number }
  | {
      kind: "proposal_decide";
      id: string;
      decision: "accept" | "reject";
      payloadDigest: string;
      base: string;
    }
  /**
   * Lot M2 (PRM-02): a permanent rule. `base` = the rule's `updatedAt` as it
   * was shown; a decided request keeps the rule id only, never its text.
   */
  | { kind: "rule_add"; rule: { text: string; scope: RuleScope } }
  | { kind: "rule_remove"; id: string; base: string }
  | { kind: "rule_update"; id: string; base: string; text?: string; active?: boolean }
  /**
   * Lot M4 (PAR-03, PAR-04): a change of rights that was a provable
   * TIGHTENING when asked (a client's weaker mode, narrower profile, fewer
   * tools; a stricter vault rule). Applied only if it still is one.
   */
  | { kind: "config"; change: ConfigChange };

/** What the owner reads for one item: a title and the full text, never cut. */
export interface ShownItem {
  title: string;
  text: string;
}

export type ConfirmedVia = "client" | "link";
export type ConfirmationStatus = "pending" | "confirmed" | "declined" | "expired";

export interface ItemResult {
  index: number;
  title: string;
  outcome: "applied" | "skipped" | "conflict" | "failed";
  message: string;
  /**
   * On a skill conflict: the skill's current SKILL.md, for the live answer
   * only, when the asking client may see the skill. Never stored.
   */
  current?: string;
}

export interface ConfirmationAuthor {
  deviceId: string;
  label: string;
}

export interface ConfirmationRequest {
  /** `cfm_<32 hex>`. */
  id: string;
  family: "B1";
  /** The tool that asked (`skill_save`…): a retry must be the same tool. */
  tool: string;
  items: ConfirmationItem[];
  shown: ShownItem[];
  author: ConfirmationAuthor;
  /** Where the agent says this comes from — claimed, never verified. */
  source: string;
  /** `argumentsHash` of the call that asked. */
  argsHash: string;
  /** A decision on the client's own proposal: never confirmed in that client. */
  linkOnly: boolean;
  tenant: string | null;
  createdAt: string;
  expiresAt: string;
  /** Digest of items + shown: what is shown is what is applied. */
  digest: string;
  status: ConfirmationStatus;
  decidedAt?: string;
  confirmedVia?: ConfirmedVia;
  results?: ItemResult[];
}

// ── helpers ──────────────────────────────────────────────────────────

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** The digest of a request's content: its items and what the owner reads. */
export function confirmationDigest(
  items: readonly ConfirmationItem[],
  shown: readonly ShownItem[]
): string {
  return sha256(canonicalJson({ items, shown }));
}

function hexOf(id: string): string | null {
  if (CONFIRMATION_ID_RE.test(id)) return id.slice(4);
  return HEX_RE.test(id) ? id : null;
}

export function isConfirmationId(id: unknown): id is string {
  return typeof id === "string" && CONFIRMATION_ID_RE.test(id);
}

const recordKey = (hex: string) => `${KEY_PREFIX}${hex}`;
const contentKey = (hex: string) => `${KEY_PREFIX}${hex}:content`;
const lockKey = (hex: string) => `${KEY_PREFIX}${hex}:lock`;
/** One client's requests of the last 24 hours (the caps, without a scan). */
const deviceIndexKey = (deviceId: string) => `${KEY_PREFIX}dev:${sha256(deviceId).slice(0, 32)}`;
const DAY_MS = 24 * 60 * 60 * 1000;

function parse(raw: string | null): ConfirmationRequest | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as ConfirmationRequest;
    if (!r || typeof r !== "object" || !isConfirmationId(r.id) || !Array.isArray(r.items)) {
      return null;
    }
    return r;
  } catch {
    return null;
  }
}

/** The calling client as the author of a request. */
export function confirmationAuthor(meta: CallerMeta | null = getCallerMeta()): ConfirmationAuthor {
  const deviceId = meta?.deviceId ?? meta?.tokenId ?? "local";
  const label = meta?.label ?? (meta?.tokenId ? `AI client ${meta.tokenId}` : "Local client");
  return { deviceId, label: label.slice(0, 80) };
}

function itemTarget(item: ConfirmationItem): string {
  switch (item.kind) {
    case "skill_save":
      return `skill ${item.skill.name}`;
    case "skill_delete":
    case "skill_restore":
      return `skill ${item.name}`;
    case "proposal_decide":
      return item.id;
    case "rule_add":
      return "new permanent rule";
    case "rule_remove":
    case "rule_update":
      return `rule ${item.id}`;
    case "config":
      return `settings ${Object.keys(item.change)[0] ?? "change"}`;
  }
}

function audit(
  rec: Pick<ConfirmationRequest, "id" | "author" | "tool">,
  outcome: string,
  extra: { reason?: string; channel?: string; target?: string; error?: boolean } = {}
): void {
  recordAuditEvent({
    deviceId: rec.author.deviceId,
    kind: "confirmation",
    tool: rec.tool,
    outcome,
    target: extra.target ? `${rec.id} · ${extra.target}` : rec.id,
    client: rec.author.label,
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.channel ? { channel: extra.channel } : {}),
    ...(extra.error ? { error: true } : {}),
  });
}

/** A decided or expired request keeps its metadata, never the content. */
function stripped(rec: ConfirmationRequest): ConfirmationRequest {
  return {
    ...rec,
    items: rec.items.map((i) => {
      switch (i.kind) {
        case "skill_save":
          return {
            kind: "skill_save",
            skill: {
              ...i.skill,
              body: "",
              skillMd: "",
              files: null,
            },
            ...(i.base !== undefined ? { base: i.base } : {}),
          };
        // Lot M2: the rule's text is content: a decided request keeps none.
        case "rule_add":
          return { kind: "rule_add", rule: { text: "", scope: i.rule.scope } };
        case "rule_update":
          return {
            kind: "rule_update",
            id: i.id,
            base: i.base,
            ...(i.text !== undefined ? { text: "" } : {}),
            ...(i.active !== undefined ? { active: i.active } : {}),
          };
        default:
          return i;
      }
    }),
    shown: rec.shown.map((s) => ({ title: s.title, text: "" })),
    ...(rec.results
      ? {
          results: rec.results.map(({ index, title, outcome, message }) => ({
            index,
            title,
            outcome,
            message,
          })),
        }
      : {}),
  };
}

/** Seconds left before a pending request expires (at least one minute). */
function secondsLeft(rec: Pick<ConfirmationRequest, "expiresAt">): number {
  return Math.max(60, Math.ceil((Date.parse(rec.expiresAt) - Date.now()) / 1000));
}

/**
 * Store a request. Pending: the content under its own key, gone at the
 * expiry; the metadata kept until 30 days after it. Decided or expired:
 * the metadata only, and the content key is deleted.
 */
async function writeRecord(rec: ConfirmationRequest): Promise<void> {
  const kv = getContextKVStore();
  const hex = rec.id.slice(4);
  if (rec.status === "pending") {
    const left = secondsLeft(rec);
    await kv.set(contentKey(hex), JSON.stringify({ items: rec.items, shown: rec.shown }), left);
    await kv.set(
      recordKey(hex),
      JSON.stringify(stripped(rec)),
      left + CONFIRMATION_RETENTION_SECONDS
    );
    return;
  }
  await kv.set(recordKey(hex), JSON.stringify(stripped(rec)), CONFIRMATION_RETENTION_SECONDS);
  await kv.delete(contentKey(hex));
}

async function expire(rec: ConfirmationRequest): Promise<ConfirmationRequest> {
  const next: ConfirmationRequest = {
    ...stripped(rec),
    status: "expired",
    decidedAt: new Date().toISOString(),
  };
  await writeRecord(next);
  audit(rec, "expired");
  return next;
}

/** The stored metadata of a request of the current tenant (no content, no expiry). */
async function readMeta(hex: string): Promise<ConfirmationRequest | null> {
  const rec = parse(await getContextKVStore().get(recordKey(hex)));
  if (!rec || rec.tenant !== getCurrentTenantId()) return null;
  return rec;
}

function parseContent(raw: string | null): Pick<ConfirmationRequest, "items" | "shown"> | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Pick<ConfirmationRequest, "items" | "shown">;
    if (!c || !Array.isArray(c.items) || !Array.isArray(c.shown)) return null;
    return { items: c.items, shown: c.shown };
  } catch {
    return null;
  }
}

/**
 * A request of the current tenant, expired lazily (the Activity notes it).
 * A pending request comes with its content; one whose content is gone
 * (past its 24 hours) is expired.
 */
export async function getConfirmation(id: string): Promise<ConfirmationRequest | null> {
  const hex = hexOf(id);
  if (!hex) return null;
  const rec = await readMeta(hex);
  if (!rec) return null;
  if (rec.status !== "pending") return rec;
  if (Date.parse(rec.expiresAt) <= Date.now()) return expire(rec);
  const content = parseContent(await getContextKVStore().get(contentKey(hex)));
  if (!content) return expire(rec);
  return { ...rec, items: content.items, shown: content.shown };
}

interface DeviceIndexEntry {
  hex: string;
  createdAt: string;
}

async function readDeviceIndex(deviceId: string, now: number): Promise<DeviceIndexEntry[]> {
  const raw = await getContextKVStore().get(deviceIndexKey(deviceId));
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    return list.filter(
      (e): e is DeviceIndexEntry =>
        !!e &&
        typeof (e as DeviceIndexEntry).hex === "string" &&
        HEX_RE.test((e as DeviceIndexEntry).hex) &&
        typeof (e as DeviceIndexEntry).createdAt === "string" &&
        now - Date.parse((e as DeviceIndexEntry).createdAt) < DAY_MS
    );
  } catch {
    return [];
  }
}

// ── link (path 2) ────────────────────────────────────────────────────

function linkMac(secret: string, id: string, tenantId: string | null): string {
  return createHmac("sha256", secret)
    .update(`${LINK_DOMAIN}\n${tenantId ?? ""}\n${id}`)
    .digest("hex");
}

export async function verifyConfirmationSignature(
  id: string,
  tenantId: string | null,
  sig: string | null | undefined
): Promise<boolean> {
  if (!isConfirmationId(id) || typeof sig !== "string" || !/^[a-f0-9]{64}$/.test(sig)) {
    return false;
  }
  if (tenantId !== null && !TENANT_RE.test(tenantId)) return false;
  let expected: string;
  try {
    expected = linkMac(await getSigningSecret(), id, tenantId);
  } catch {
    return false;
  }
  return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"));
}

/** Absolute, signed link of a request: `/approve/cfm_<id>?sig=…[&t=tenant]`. */
export async function buildConfirmationUrl(
  id: string,
  tenantId: string | null = getCurrentTenantId()
): Promise<string> {
  const url = new URL(`/approve/${id}`, getPublicOrigin());
  url.searchParams.set("sig", linkMac(await getSigningSecret(), id, tenantId));
  if (tenantId) url.searchParams.set("t", tenantId);
  return url.toString();
}

// ── create ───────────────────────────────────────────────────────────

export type CreateResult =
  | { ok: true; request: ConfirmationRequest }
  | {
      ok: false;
      code: "too_many_items" | "too_many_open" | "too_many_today" | "empty";
      message: string;
    };

export async function createConfirmation(input: {
  tool: string;
  args: GateArgs;
  items: ConfirmationItem[];
  shown: ShownItem[];
  source: string;
  linkOnly?: boolean;
  now?: Date;
}): Promise<CreateResult> {
  const now = input.now ?? new Date();
  if (input.items.length === 0 || input.items.length !== input.shown.length) {
    return { ok: false, code: "empty", message: "Nothing to confirm." };
  }
  if (input.items.length > MAX_CONFIRMATION_ITEMS) {
    return {
      ok: false,
      code: "too_many_items",
      message: `At most ${MAX_CONFIRMATION_ITEMS} items per confirmation. Split the list.`,
    };
  }
  const author = confirmationAuthor();
  // The caps read this client's index (its requests of the last 24 hours,
  // the only ones that can still be pending), never the whole tenant.
  const index = await readDeviceIndex(author.deviceId, now.getTime());
  if (index.length >= MAX_CONFIRMATIONS_PER_CLIENT_PER_DAY) {
    return {
      ok: false,
      code: "too_many_today",
      message: `This client already asked for ${MAX_CONFIRMATIONS_PER_CLIENT_PER_DAY} confirmations in the last 24 hours. Wait, or ask the owner to make the change in their Doggybrain dashboard.`,
    };
  }
  let open = 0;
  for (const e of index) {
    const r = await readMeta(e.hex);
    if (r && r.status === "pending" && Date.parse(r.expiresAt) > now.getTime()) open++;
  }
  if (open >= MAX_OPEN_CONFIRMATIONS_PER_CLIENT) {
    return {
      ok: false,
      code: "too_many_open",
      message: `This client already has ${MAX_OPEN_CONFIRMATIONS_PER_CLIENT} confirmations waiting for the owner. Ask them to confirm or refuse those first (they expire after 24 hours).`,
    };
  }
  const hex = randomBytes(16).toString("hex");
  const rec: ConfirmationRequest = {
    id: `cfm_${hex}`,
    family: "B1",
    tool: input.tool,
    items: input.items,
    shown: input.shown,
    author,
    source: input.source.replace(/\s+/g, " ").trim().slice(0, 500),
    argsHash: argumentsHash(input.args),
    linkOnly: input.linkOnly === true,
    tenant: getCurrentTenantId(),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + CONFIRMATION_TTL_SECONDS * 1000).toISOString(),
    digest: confirmationDigest(input.items, input.shown),
    status: "pending",
  };
  await writeRecord(rec);
  await getContextKVStore().set(
    deviceIndexKey(author.deviceId),
    JSON.stringify([...index, { hex, createdAt: rec.createdAt }]),
    CONFIRMATION_TTL_SECONDS + 60
  );
  audit(rec, "created", { reason: `${rec.items.length} item${rec.items.length === 1 ? "" : "s"}` });
  return { ok: true, request: rec };
}

// ── decide ───────────────────────────────────────────────────────────

export type ApplyResult =
  | { ok: true; request: ConfirmationRequest }
  | {
      ok: false;
      error: "not_found" | "expired" | "already_decided" | "digest_mismatch" | "busy";
      message: string;
      request?: ConfirmationRequest;
    };

/** How one item is applied (src/core/confirmation-items.ts). */
async function applyItem(
  rec: ConfirmationRequest,
  index: number,
  via: ConfirmedVia | "setting"
): Promise<ItemResult> {
  const { applyConfirmationItem } = await import("./confirmation-items");
  const item = rec.items[index]!;
  const title = rec.shown[index]?.title ?? item.kind;
  try {
    const r = await applyConfirmationItem(item, { author: rec.author, source: rec.source, via });
    audit(rec, r.outcome, {
      reason: r.event,
      channel: via,
      target: itemTarget(item),
      ...(r.outcome === "applied" ? {} : { error: true }),
    });
    return {
      index,
      title,
      outcome: r.outcome,
      message: r.message,
      ...(r.current !== undefined ? { current: r.current } : {}),
    };
  } catch (err) {
    const message = toMsg(err);
    audit(rec, "failed", { channel: via, target: itemTarget(item), error: true });
    return { index, title, outcome: "failed", message: `Not applied: ${message}` };
  }
}

async function takeLock(hex: string): Promise<boolean> {
  const kv = getContextKVStore();
  if (!kv.setIfNotExists) return true;
  return (await kv.setIfNotExists(lockKey(hex), "1", { ttlSeconds: LOCK_TTL_SECONDS })).ok;
}

async function releaseLock(hex: string): Promise<void> {
  try {
    await getContextKVStore().delete(lockKey(hex));
  } catch {
    // expires by itself
  }
}

/**
 * The owner's decision on a request: `selected` are the item indexes to
 * apply (the others are skipped), `digest` the digest of what the
 * confirming surface showed. An empty selection declines the request.
 */
export async function decideConfirmation(
  id: string,
  input: {
    decision: "confirm" | "decline";
    selected?: readonly number[];
    digest: string;
    via: ConfirmedVia;
  }
): Promise<ApplyResult> {
  const hex = hexOf(id);
  const rec = hex ? await getConfirmation(hex) : null;
  if (!hex || !rec)
    return { ok: false, error: "not_found", message: "Unknown confirmation request." };
  if (rec.status === "expired") {
    return {
      ok: false,
      error: "expired",
      message: "This request expired: nothing was applied.",
      request: rec,
    };
  }
  if (rec.status !== "pending") {
    return {
      ok: false,
      error: "already_decided",
      message: "This request was already decided.",
      request: rec,
    };
  }
  // What is shown is what is applied: the stored content must still hash to
  // its digest, and to the digest the confirming surface showed.
  if (confirmationDigest(rec.items, rec.shown) !== rec.digest || input.digest !== rec.digest) {
    audit(rec, "refused", { reason: "digest_mismatch", channel: input.via, error: true });
    return {
      ok: false,
      error: "digest_mismatch",
      message: "What was shown is not this request any more. Nothing was applied.",
    };
  }
  if (!(await takeLock(hex))) {
    return { ok: false, error: "busy", message: "This request is being decided right now." };
  }
  try {
    // Re-read under the lock: decided by another surface meanwhile?
    const fresh = await getConfirmation(hex);
    if (!fresh || fresh.status !== "pending" || fresh.digest !== rec.digest) {
      return {
        ok: false,
        error: "already_decided",
        message: "This request was already decided.",
        ...(fresh ? { request: fresh } : {}),
      };
    }
    const selected = new Set(
      (input.decision === "confirm" ? (input.selected ?? []) : []).filter(
        (i) => Number.isInteger(i) && i >= 0 && i < rec.items.length
      )
    );
    const decidedAt = new Date().toISOString();
    if (selected.size === 0) {
      const next: ConfirmationRequest = {
        ...stripped(rec),
        status: "declined",
        decidedAt,
        confirmedVia: input.via,
        results: rec.shown.map((s, index) => ({
          index,
          title: s.title,
          outcome: "skipped" as const,
          message: "Not confirmed: nothing was written.",
        })),
      };
      await writeRecord(next);
      audit(rec, "declined", { channel: input.via });
      return { ok: true, request: next };
    }
    // Mark it decided BEFORE applying: a crash midway never applies twice.
    await writeRecord({ ...rec, status: "confirmed", decidedAt, confirmedVia: input.via });
    audit(rec, "confirmed", {
      channel: input.via,
      reason: `${selected.size} of ${rec.items.length}`,
    });
    const results: ItemResult[] = [];
    for (let index = 0; index < rec.items.length; index++) {
      if (!selected.has(index)) {
        results.push({
          index,
          title: rec.shown[index]?.title ?? rec.items[index]!.kind,
          outcome: "skipped",
          message: "Unchecked: nothing was written.",
        });
        continue;
      }
      results.push(await applyItem(rec, index, input.via));
    }
    const next: ConfirmationRequest = {
      ...stripped(rec),
      status: "confirmed",
      decidedAt,
      confirmedVia: input.via,
      results,
    };
    await writeRecord(next);
    return { ok: true, request: next };
  } finally {
    await releaseLock(hex);
  }
}

/**
 * MCP-06 — "Save skills without asking": apply the items right away, with
 * the same versions, Activity events and undo text as a confirmation
 * (`confirmedVia: "setting"`). Nothing is stored.
 */
export async function applyWithoutConfirmation(input: {
  tool: string;
  items: ConfirmationItem[];
  shown: ShownItem[];
  source: string;
}): Promise<ItemResult[]> {
  const rec = {
    id: "direct",
    tool: input.tool,
    items: input.items,
    shown: input.shown,
    author: confirmationAuthor(),
    source: input.source.replace(/\s+/g, " ").trim().slice(0, 500),
  } as ConfirmationRequest;
  const results: ItemResult[] = [];
  for (let i = 0; i < input.items.length; i++) results.push(await applyItem(rec, i, "setting"));
  return results;
}

// ── what the agent and the human read ────────────────────────────────

/** The elicitation message: every item in full, quoted line by line. */
export function confirmationMessage(rec: ConfirmationRequest): string {
  const n = rec.items.length;
  // Lot M4: a request of rights restrictions only (B1 tightenings).
  const rights = rec.items.every((i) => i.kind === "config");
  const lines: string[] = [
    rights
      ? `Doggybrain: the AI client ${field(rec.author.label)} asks you to confirm ${n} restriction${n === 1 ? "" : "s"} of what AI clients may do.`
      : `Doggybrain: the AI client ${field(rec.author.label)} asks you to confirm ${n} change${n === 1 ? "" : "s"} to your brain.`,
    `Source (as the AI client says): ${field(rec.source)}`,
  ];
  rec.shown.forEach((s, i) => {
    lines.push("", `${i + 1}. ${reveal(s.title)}`);
    if (s.text) {
      for (const line of s.text.split(/\r\n|\r|\n|\u2028|\u2029/)) lines.push(`> ${reveal(line)}`);
    }
  });
  lines.push(
    "",
    rights
      ? "Uncheck what you do not want, then approve the checked items. Decline to cancel everything: nothing changes until you approve. A restriction can be lifted again in your dashboard."
      : "Uncheck what you do not want, then approve the checked items. Decline to cancel everything: nothing is written until you approve. Each change keeps the previous version and can be undone."
  );
  return lines.join("\n");
}

function formSchema(rec: ConfirmationRequest): InClientFormSchema {
  const properties: InClientFormSchema["properties"] = {};
  rec.shown.forEach((s, i) => {
    properties[`item_${i + 1}`] = {
      type: "boolean",
      title: `${i + 1}. ${reveal(s.title)}`.slice(0, 120),
      default: true,
    };
  });
  properties.approve = {
    type: "boolean",
    title: "Approve the checked items",
    description: "Apply exactly the checked items above, once.",
  };
  return { type: "object", properties, required: ["approve"] };
}

function result(text: string, structured: Record<string, unknown>, isError = false): ToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  };
}

function refusal(code: string, message: string): ToolResult {
  return result(message, { error: code, message }, true);
}

/** One item's lines: its message, then (live only) the skill's current content. */
function resultLines(r: ItemResult): string[] {
  const line = `${r.index + 1}. ${r.title}: ${r.message}`;
  return r.current === undefined ? [line] : [line, "Its current content:", r.current];
}

/** The text of a decided request: one line per item, each ending with its undo. */
export function resultsText(rec: ConfirmationRequest): string {
  if (rec.status === "expired") return `Confirmation ${rec.id} expired: nothing was applied.`;
  if (rec.status === "pending") return `Confirmation ${rec.id} is waiting for the owner.`;
  const via = rec.confirmedVia === "client" ? "in the AI client" : "through the link";
  if (rec.status === "declined") {
    return `The owner declined confirmation ${rec.id} ${via}. Nothing was written. Do not try again unless the owner asks you to.`;
  }
  const lines = [`The owner confirmed ${rec.id} ${via}.`];
  for (const r of rec.results ?? []) lines.push(...resultLines(r));
  return lines.join("\n");
}

function decidedResult(rec: ConfirmationRequest): ToolResult {
  return result(resultsText(rec), {
    confirmation_id: rec.id,
    status: rec.status,
    ...(rec.confirmedVia ? { confirmed_via: rec.confirmedVia } : {}),
    ...(rec.results
      ? {
          results: rec.results.map((r) => ({
            item: r.index + 1,
            title: r.title,
            outcome: r.outcome,
            message: r.message,
            ...(r.current !== undefined ? { current_skill_md: r.current } : {}),
          })),
        }
      : {}),
  });
}

async function linkResult(rec: ConfirmationRequest, why: string | null): Promise<ToolResult> {
  const url = await buildConfirmationUrl(rec.id, rec.tenant);
  const n = rec.items.length;
  const titles = rec.shown.map((s, i) => `${i + 1}. ${s.title}`);
  return result(
    [
      `Nothing is saved yet: the owner must confirm ${n === 1 ? "this change" : `these ${n} changes`}${why ? ` (${why})` : ""}.`,
      ...titles,
      "",
      `Give the owner this link. It opens only in the browser where they are signed in to their Doggybrain dashboard, shows every item in full, and lets them uncheck any item: ${url}`,
      `It expires in 24 hours. Then check the outcome with brain_proposals {action: "status", confirmation_id: "${rec.id}"}.`,
    ].join("\n"),
    {
      confirmation_id: rec.id,
      status: "pending",
      confirm_url: url,
      expires_at: rec.expiresAt,
    }
  );
}

function retryHash(args: GateArgs, digest: string): string {
  return sha256(canonicalJson({ args: argumentsHash(args), digest }));
}

/**
 * The B1 tool side: ask the owner to confirm `items`, or, on the retry that
 * carries the in-client answer, apply what they checked. Returns the tool's
 * result (for an in-client question, the transport answers the
 * `input_required` result instead).
 */
export async function requestConfirmation(input: {
  tool: string;
  args: GateArgs;
  items: ConfirmationItem[];
  shown: ShownItem[];
  source: string;
  /** A decision on this client's own proposal: link only. */
  linkOnly?: boolean;
  /**
   * Lot M4: every item is a provable tightening of rights (B1): the tool's
   * own exclusion from in-client questions (`NEVER_IN_CLIENT_TOOLS`, which
   * guards its B2 previews) does not apply to this request.
   */
  rightsTightening?: boolean;
}): Promise<ToolResult> {
  const meta = getCallerMeta();
  const retry = inClientRetry();
  if (retry) return resolveRetry(input, retry, meta);

  const created = await createConfirmation(input);
  if (!created.ok) return refusal(created.code, created.message);
  const rec = created.request;

  const why = rec.linkOnly
    ? "a client never decides its own proposals in the conversation"
    : !(input.rightsTightening ? canConfirmInClient(meta) : canAskInClient(input.tool, meta))
      ? null
      : confirmationMessage(rec).length > IN_CLIENT_MAX_CHARS
        ? `too long to show in full in the conversation (over ${IN_CLIENT_MAX_CHARS} characters)`
        : "";
  if (why !== "") return linkResult(rec, why);

  const issuedAt = Date.now();
  const state = await signInClientState(
    { previewId: rec.id.slice(4), argsHash: retryHash(input.args, rec.digest), issuedAt },
    rec.author.deviceId,
    rec.tenant
  );
  askInClientForm(confirmationMessage(rec), formSchema(rec), state);
  // What the inner layers (logging) see; the client gets the question.
  return result(`Waiting for the owner to confirm ${rec.id} in the AI client.`, {
    confirmation_id: rec.id,
    status: "pending",
  });
}

async function resolveRetry(
  input: { tool: string; args: GateArgs },
  retry: { state: string; responses: Record<string, unknown> | undefined },
  meta: CallerMeta | null
): Promise<ToolResult> {
  const author = confirmationAuthor(meta);
  const restart = `Call ${input.tool} again to ask for a new confirmation.`;
  const state = await verifyInClientState(retry.state, author.deviceId, getCurrentTenantId());
  if (!state) {
    return refusal(
      "error_confirmation_state_invalid",
      `This confirmation answer could not be verified (it was not issued for this client, or it was changed). Nothing was written. ${restart}`
    );
  }
  const rec = await getConfirmation(state.previewId);
  if (!rec) {
    return refusal(
      "error_confirmation_not_found",
      `This confirmation request is unknown. Nothing was written. ${restart}`
    );
  }
  if (rec.tool !== input.tool || rec.author.deviceId !== author.deviceId) {
    return refusal(
      "error_confirmation_mismatch",
      `This confirmation was asked for another tool or client. Nothing was written. ${restart}`
    );
  }
  if (retryHash(input.args, rec.digest) !== state.argsHash) {
    return refusal(
      "error_confirmation_arguments_changed",
      `The arguments of this call differ from what the owner was shown. Nothing was written. ${restart}`
    );
  }
  if (rec.status !== "pending") return decidedResult(rec);
  if (rec.linkOnly || !confirmsInClient(meta)) {
    return linkResult(rec, "this client may not confirm in the conversation");
  }
  if (Date.now() - state.issuedAt > IN_CLIENT_WINDOW_SECONDS * 1000) {
    return linkResult(rec, "the owner did not answer in time in the client");
  }
  const answer = inputResponse(retry.responses, IN_CLIENT_INPUT_KEY);
  if (answer.kind !== "elicit") return linkResult(rec, "the owner was not asked in the client");
  const content = (answer.action === "accept" ? answer.content : undefined) ?? {};
  const approved = answer.action === "accept" && content.approve === true;
  const selected = approved
    ? rec.items.map((_, i) => i).filter((i) => content[`item_${i + 1}`] !== false)
    : [];
  const r = await decideConfirmation(rec.id, {
    decision: approved ? "confirm" : "decline",
    selected,
    digest: rec.digest,
    via: "client",
  });
  if (!r.ok) {
    if (r.request) return decidedResult(r.request);
    return refusal(`error_confirmation_${r.error}`, `${r.message} ${restart}`);
  }
  return decidedResult(r.request);
}

/** `brain_proposals {action: "status"}`: a request of this client (or any, for a full client). */
export async function confirmationStatus(id: string): Promise<ToolResult> {
  const meta = getCallerMeta();
  const rec = isConfirmationId(id) ? await getConfirmation(id) : null;
  const all = !meta || meta.access === "full";
  if (!rec || (!all && rec.author.deviceId !== confirmationAuthor(meta).deviceId)) {
    return refusal("not_found", `Unknown confirmation request "${id}".`);
  }
  if (rec.status === "pending") {
    return result(
      `Confirmation ${rec.id} is waiting for the owner (expires ${rec.expiresAt}). Nothing is written until they confirm.`,
      { confirmation_id: rec.id, status: "pending", expires_at: rec.expiresAt }
    );
  }
  return decidedResult(rec);
}

/** The results of a direct save (MCP-06), as a tool result. */
export function directResult(results: readonly ItemResult[]): ToolResult {
  const failed = results.some((r) => r.outcome !== "applied");
  const lines = [
    'Saved without asking (this client\'s profile has "Save skills without asking" on).',
    ...results.flatMap(resultLines),
  ];
  return result(
    lines.join("\n"),
    {
      status: failed ? "partial" : "applied",
      confirmed_via: "setting",
      results: results.map((r) => ({
        item: r.index + 1,
        title: r.title,
        outcome: r.outcome,
        message: r.message,
        ...(r.current !== undefined ? { current_skill_md: r.current } : {}),
      })),
    },
    results.every((r) => r.outcome !== "applied")
  );
}
