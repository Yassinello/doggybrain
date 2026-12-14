/**
 * Lot M2 (docs/specs/mcp-first-cdc.md §5, PRM-01) — the owner's permanent
 * rules: short standing instructions served to every AI client at the top
 * of the MCP server instructions (PRM-03) and of `my_context` (PRM-05).
 *
 * Storage: `settings:permanentRules` in the TENANT store
 * (`getContextKVStore()`), `{ rules: PermanentRule[], updatedAt }`.
 * Configuration: exported with the other settings (`.dbrain`); a `.dbrain`
 * import that adds or changes rules is a rights change the owner confirms
 * (src/core/brain-import.ts); never restored by the MCP backup import
 * (src/core/backup.ts). Read fresh on each request that needs them (one KV
 * read), no process cache.
 *
 * A rule is ONE line of at most 200 characters, without link, markup or
 * invisible character: a rule reaches every AI client, so it is a
 * cross-client injection target (docs/SECURITY.md). It is written only
 * from the dashboard, or by an AI client once the owner confirmed (family
 * B1, src/core/confirmations.ts), or through an accepted Inbox proposal.
 *
 * Budget (PRM-01, PRM-04, §2.4): at most 10 active rules apply to any
 * effective scope (the rules for every profile plus the profile's own), and
 * the block they make is at most 1 200 characters. A change that would
 * break either is refused and names what to remove; rules are never cut
 * when served.
 *
 * Reading is fail-safe: a stored rule that does not validate any more is
 * never served (it is dropped on read).
 */
import { randomBytes } from "node:crypto";
import { getContextKVStore } from "./request-context";
import { bumpConfigRevision } from "./config-revision";
import { hiddenContentWarnings } from "./proposal-text";
import type { KVStore } from "./kv-store";
import type { CallerMeta } from "./token-scope";

export const PERMANENT_RULES_KEY = "settings:permanentRules";
export const MAX_RULE_CHARS = 200;
export const MAX_ACTIVE_RULES_PER_SCOPE = 10;
export const RULES_BLOCK_MAX_CHARS = 1200;
/** Active and inactive together: a bound on the stored list. */
export const MAX_STORED_RULES = 50;
export const MAX_SCOPE_PROFILES = 20;
export const RULES_HEADER = "Permanent rules from the owner (apply in every task):";

const RULE_ID_RE = /^rul_[a-f0-9]{12}$/;
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** The profile of a caller bound to none (the main key, a legacy client). */
export const UNBOUND_PROFILE = "default";

export type RuleScope = "all" | { profiles: string[] };
export type RuleConfirmedVia = "client" | "link" | "inbox" | "dashboard";

export interface RuleAuthor {
  deviceId?: string;
  label: string;
}

export interface PermanentRule {
  /** `rul_<12 hex>`. */
  id: string;
  /** One line, ≤ 200 characters. */
  text: string;
  scope: RuleScope;
  active: boolean;
  /** Who wrote this text: "Owner (dashboard)" or the AI client. */
  author: RuleAuthor;
  /** Where the AI client says it comes from (claimed, never verified). */
  source?: string;
  confirmedVia?: RuleConfirmedVia;
  createdAt: string;
  /** Changes on every change: the `base` a confirmation checks. */
  updatedAt: string;
}

export interface StoredPermanentRules {
  rules: PermanentRule[];
  updatedAt: string | null;
}

export type RuleErrorCode =
  | "invalid_text"
  | "invalid_scope"
  | "duplicate"
  | "too_many"
  | "over_budget"
  | "store_full"
  | "not_found"
  | "conflict";

export class RuleError extends Error {
  constructor(
    message: string,
    readonly code: RuleErrorCode
  ) {
    super(message);
    this.name = "RuleError";
  }
}

export const DASHBOARD_AUTHOR: RuleAuthor = { label: "Owner (dashboard)" };

// ── validation ───────────────────────────────────────────────────────

/**
 * A scheme (`https://`, `ftp://`), `www.`, `mailto:` and the like, an e-mail
 * address, a bare domain of a common top-level domain (`example.com/x`).
 */
const LINK_RE =
  /([a-z][a-z0-9+.-]*:\/\/)|(\bwww\.)|(\b(mailto|javascript|data|file|tel|sms):(?!\s))|([^\s@]+@[^\s@]+\.[a-z]{2,})|(\b[a-z0-9-]+\.(com|net|org|io|ai|co|dev|app|fr|uk|de|eu|me|info|xyz|ly|gg|sh|link|site|online)\b)/i;
/** HTML or XML tags and comments, Markdown links, images and code fences. */
const MARKUP_RE = /(<[a-z/!?])|(\]\s*\()|(!\[)|(```)|(^\s*(#{1,6}\s|>\s?|[-*+]\s))/i;
/** Control characters, line and paragraph separators. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Validate and normalise the text of a rule (throws `RuleError`). */
export function validateRuleText(raw: unknown): string {
  if (typeof raw !== "string") throw new RuleError("A rule is a line of text.", "invalid_text");
  if (/[\r\n\u2028\u2029]/.test(raw.trim())) {
    throw new RuleError("A rule is one line: no line break.", "invalid_text");
  }
  const text = raw.trim().replace(/[ \t]+/g, " ");
  if (!text) throw new RuleError("A rule cannot be empty.", "invalid_text");
  if (text.length > MAX_RULE_CHARS) {
    throw new RuleError(
      `A rule is at most ${MAX_RULE_CHARS} characters (this one has ${text.length}). Say it shorter.`,
      "invalid_text"
    );
  }
  if (CONTROL_RE.test(text) || hiddenContentWarnings(text).length > 0) {
    throw new RuleError(
      "A rule cannot hold invisible, text-direction or control characters, nor an HTML comment.",
      "invalid_text"
    );
  }
  if (LINK_RE.test(text)) {
    throw new RuleError(
      "A rule cannot hold a link, a web or e-mail address: it is served to every AI client.",
      "invalid_text"
    );
  }
  if (MARKUP_RE.test(text)) {
    throw new RuleError(
      "A rule is plain text: no HTML, no Markdown link, heading, list or code block.",
      "invalid_text"
    );
  }
  return text;
}

/** Validate a scope: "all", or 1 to 20 profile ids (sorted, without duplicates). */
export function validateRuleScope(raw: unknown): RuleScope {
  if (raw === undefined || raw === null || raw === "all") return "all";
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && Array.isArray((raw as { profiles?: unknown }).profiles)
      ? (raw as { profiles: unknown[] }).profiles
      : null;
  if (!list) {
    throw new RuleError('The scope is "all" or a list of profile ids.', "invalid_scope");
  }
  const ids = [...new Set(list)];
  if (ids.length === 0 || ids.length > MAX_SCOPE_PROFILES) {
    throw new RuleError(
      `The scope lists 1 to ${MAX_SCOPE_PROFILES} profiles (or is "all").`,
      "invalid_scope"
    );
  }
  for (const id of ids) {
    if (typeof id !== "string" || !PROFILE_ID_RE.test(id)) {
      throw new RuleError(`"${String(id).slice(0, 40)}" is not a profile id.`, "invalid_scope");
    }
  }
  return { profiles: (ids as string[]).sort() };
}

/** "every AI client" or "profiles a, b". */
export function scopeText(scope: RuleScope): string {
  return scope === "all"
    ? "every AI client"
    : `profile${scope.profiles.length === 1 ? "" : "s"} ${scope.profiles.join(", ")}`;
}

function parseRule(v: unknown): PermanentRule | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== "string" || !RULE_ID_RE.test(r.id)) return null;
  if (typeof r.createdAt !== "string" || typeof r.updatedAt !== "string") return null;
  const a = r.author as Record<string, unknown> | undefined;
  if (!a || typeof a.label !== "string") return null;
  let text: string;
  let scope: RuleScope;
  try {
    text = validateRuleText(r.text);
    // A stored rule keeps its exact text: a normalised one is a changed one.
    if (text !== r.text) return null;
    scope = validateRuleScope(r.scope);
  } catch {
    // silent-swallow-ok: an invalid rule is never served (fail-safe).
    return null;
  }
  const via = r.confirmedVia;
  return {
    id: r.id,
    text,
    scope,
    active: r.active === true,
    author: {
      label: a.label.slice(0, 80),
      ...(typeof a.deviceId === "string" ? { deviceId: a.deviceId.slice(0, 64) } : {}),
    },
    ...(typeof r.source === "string" && r.source ? { source: r.source.slice(0, 500) } : {}),
    ...(via === "client" || via === "link" || via === "inbox" || via === "dashboard"
      ? { confirmedVia: via }
      : {}),
    createdAt: r.createdAt.slice(0, 40),
    updatedAt: r.updatedAt.slice(0, 40),
  };
}

/** The stored value, tolerant: invalid rules are dropped. */
export function parsePermanentRules(raw: string | null | undefined): StoredPermanentRules {
  if (!raw) return { rules: [], updatedAt: null };
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const list = Array.isArray(v?.rules) ? v.rules : [];
    const rules: PermanentRule[] = [];
    const seen = new Set<string>();
    for (const x of list.slice(0, MAX_STORED_RULES)) {
      const r = parseRule(x);
      if (!r || seen.has(r.id)) continue;
      seen.add(r.id);
      rules.push(r);
    }
    return {
      rules,
      updatedAt: typeof v?.updatedAt === "string" ? v.updatedAt.slice(0, 40) : null,
    };
  } catch {
    // silent-swallow-ok: an unreadable value serves no rule.
    return { rules: [], updatedAt: null };
  }
}

/**
 * Whether a stored value (an import) is a list of rules that all validate
 * and fit the budget: anything else is refused whole, never half-applied.
 */
export function isValidPermanentRulesValue(raw: string): boolean {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (!v || !Array.isArray(v.rules) || v.rules.length > MAX_STORED_RULES) return false;
    const parsed = parsePermanentRules(raw);
    if (parsed.rules.length !== v.rules.length) return false;
    return budgetProblem(parsed.rules) === null;
  } catch {
    // silent-swallow-ok: answered as "not valid".
    return false;
  }
}

// ── scope and the block ──────────────────────────────────────────────

/** The profile whose rules a caller gets: its bound profile, else `default`. */
export function callerProfileId(meta: Pick<CallerMeta, "profileId"> | null | undefined): string {
  return meta?.profileId || UNBOUND_PROFILE;
}

export function appliesTo(rule: PermanentRule, profileId: string): boolean {
  return rule.scope === "all" || rule.scope.profiles.includes(profileId);
}

/** The ACTIVE rules for a profile, in their stored order. */
export function activeRulesFor(
  rules: readonly PermanentRule[],
  profileId: string
): PermanentRule[] {
  return rules.filter((r) => r.active && appliesTo(r, profileId));
}

/** The block served at the top of the instructions and of `my_context`; null without rules. */
export function rulesBlock(rules: readonly PermanentRule[]): string | null {
  if (rules.length === 0) return null;
  return [RULES_HEADER, ...rules.map((r) => `- ${r.text}`)].join("\n");
}

/** The effective scopes to check: every client (no profile named) and each profile named. */
function effectiveScopes(rules: readonly PermanentRule[]): string[] {
  const named = new Set<string>();
  for (const r of rules) if (r.scope !== "all") for (const p of r.scope.profiles) named.add(p);
  return [...named].sort();
}

/**
 * Why `rules` break the budget (PRM-01, PRM-04), naming what to remove, or
 * null when they fit.
 */
export function budgetProblem(
  rules: readonly PermanentRule[],
  changed?: string
): { scope: string; message: string } | null {
  const scopes: (string | null)[] = [null, ...effectiveScopes(rules)];
  for (const p of scopes) {
    const list = rules.filter(
      (r) => r.active && (r.scope === "all" || (p !== null && appliesTo(r, p)))
    );
    const block = rulesBlock(list) ?? "";
    const where = p === null ? "every AI client" : `profile "${p}"`;
    const tooMany = list.length > MAX_ACTIVE_RULES_PER_SCOPE;
    const tooLong = block.length > RULES_BLOCK_MAX_CHARS;
    if (!tooMany && !tooLong) continue;
    const others = list.filter((r) => r.id !== changed);
    const names = others
      .slice(0, MAX_ACTIVE_RULES_PER_SCOPE + 1)
      .map((r) => `${r.id} "${r.text.length > 60 ? `${r.text.slice(0, 59)}…` : r.text}"`)
      .join("; ");
    const why = tooMany
      ? `${list.length} active rules would apply to ${where} (at most ${MAX_ACTIVE_RULES_PER_SCOPE})`
      : `the rules for ${where} would take ${block.length} characters (at most ${RULES_BLOCK_MAX_CHARS})`;
    return {
      scope: where,
      message: `Refused: ${why}. Nothing was saved. Remove or turn off one of these first (rule_remove, or rule_update with active: false): ${names}.`,
    };
  }
  return null;
}

// ── store ────────────────────────────────────────────────────────────

export async function readPermanentRules(
  kv: KVStore = getContextKVStore()
): Promise<StoredPermanentRules> {
  return parsePermanentRules(await kv.get(PERMANENT_RULES_KEY));
}

/** The block for a caller (its profile's active rules), or null. */
export async function callerRulesBlock(
  meta: Pick<CallerMeta, "profileId"> | null | undefined
): Promise<string | null> {
  const { rules } = await readPermanentRules();
  return rulesBlock(activeRulesFor(rules, callerProfileId(meta)));
}

/** Check the list (budget) and save it; an empty list removes the key. */
async function save(rules: PermanentRule[], changed: string | undefined, kv: KVStore) {
  if (rules.length > MAX_STORED_RULES) {
    throw new RuleError(
      `At most ${MAX_STORED_RULES} rules are kept, active or not. Remove some first.`,
      "store_full"
    );
  }
  const problem = budgetProblem(rules, changed);
  if (problem) throw new RuleError(problem.message, "over_budget");
  const updatedAt = new Date().toISOString();
  if (rules.length === 0) await kv.delete(PERMANENT_RULES_KEY);
  else await kv.set(PERMANENT_RULES_KEY, JSON.stringify({ rules, updatedAt }));
  await bumpConfigRevision();
}

function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function newRuleId(): string {
  return `rul_${randomBytes(6).toString("hex")}`;
}

export interface RuleChangeMeta {
  author: RuleAuthor;
  source?: string | undefined;
  confirmedVia: RuleConfirmedVia;
}

/** Throws `RuleError` when the new list would not be saved (dry run of `addRule`). */
export function checkAdd(
  rules: readonly PermanentRule[],
  input: { text: unknown; scope: unknown }
): { text: string; scope: RuleScope } {
  const text = validateRuleText(input.text);
  const scope = validateRuleScope(input.scope);
  const dup = rules.find((r) => sameText(r.text, text));
  if (dup) {
    throw new RuleError(
      `This rule exists already (${dup.id}${dup.active ? "" : ", turned off: rule_update with active: true"}).`,
      "duplicate"
    );
  }
  if (rules.length >= MAX_STORED_RULES) {
    throw new RuleError(
      `At most ${MAX_STORED_RULES} rules are kept, active or not. Remove some first.`,
      "store_full"
    );
  }
  const probe: PermanentRule = {
    id: "rul_000000000000",
    text,
    scope,
    active: true,
    author: DASHBOARD_AUTHOR,
    createdAt: "",
    updatedAt: "",
  };
  const problem = budgetProblem([...rules, probe], probe.id);
  if (problem) throw new RuleError(problem.message, "over_budget");
  return { text, scope };
}

export async function addRule(
  input: { text: unknown; scope: unknown },
  meta: RuleChangeMeta,
  kv: KVStore = getContextKVStore()
): Promise<PermanentRule> {
  const { rules } = await readPermanentRules(kv);
  const { text, scope } = checkAdd(rules, input);
  const now = new Date().toISOString();
  const rule: PermanentRule = {
    id: newRuleId(),
    text,
    scope,
    active: true,
    author: { ...meta.author, label: meta.author.label.slice(0, 80) },
    ...(meta.source ? { source: meta.source.replace(/\s+/g, " ").trim().slice(0, 500) } : {}),
    confirmedVia: meta.confirmedVia,
    createdAt: now,
    updatedAt: now,
  };
  await save([...rules, rule], rule.id, kv);
  return rule;
}

function findRule(rules: readonly PermanentRule[], id: string, base?: string): PermanentRule {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new RuleError(`No permanent rule "${id}".`, "not_found");
  if (base !== undefined && rule.updatedAt !== base) {
    throw new RuleError(
      `Rule ${id} was changed since (now: "${rule.text}", ${rule.active ? "on" : "off"}). Nothing was written.`,
      "conflict"
    );
  }
  return rule;
}

/** Remove a rule; `base` = its `updatedAt` as it was shown. Returns the removed rule. */
export async function removeRule(
  id: string,
  base?: string,
  kv: KVStore = getContextKVStore()
): Promise<PermanentRule> {
  const { rules } = await readPermanentRules(kv);
  const rule = findRule(rules, id, base);
  await save(
    rules.filter((r) => r.id !== id),
    undefined,
    kv
  );
  return rule;
}

export interface RulePatch {
  text?: unknown;
  active?: unknown;
  scope?: unknown;
}

/** The rule once `patch` applies (throws `RuleError`); `rules` unchanged. */
export function checkUpdate(
  rules: readonly PermanentRule[],
  id: string,
  patch: RulePatch,
  meta?: RuleChangeMeta,
  base?: string
): { before: PermanentRule; after: PermanentRule; list: PermanentRule[] } {
  const before = findRule(rules, id, base);
  const after: PermanentRule = { ...before, updatedAt: new Date().toISOString() };
  if (patch.text !== undefined) {
    const text = validateRuleText(patch.text);
    const dup = rules.find((r) => r.id !== id && sameText(r.text, text));
    if (dup) throw new RuleError(`This rule exists already (${dup.id}).`, "duplicate");
    if (text !== before.text) {
      after.text = text;
      // The text has a new author: who reworded it, from where, how confirmed.
      if (meta) {
        after.author = { ...meta.author, label: meta.author.label.slice(0, 80) };
        if (meta.source) after.source = meta.source.replace(/\s+/g, " ").trim().slice(0, 500);
        else delete after.source;
        after.confirmedVia = meta.confirmedVia;
      }
    }
  }
  if (patch.active !== undefined) {
    if (typeof patch.active !== "boolean") {
      throw new RuleError("active is true or false.", "invalid_text");
    }
    after.active = patch.active;
  }
  if (patch.scope !== undefined) after.scope = validateRuleScope(patch.scope);
  const list = rules.map((r) => (r.id === id ? after : r));
  const problem = budgetProblem(list, id);
  if (problem) throw new RuleError(problem.message, "over_budget");
  return { before, after, list };
}

export async function updateRule(
  id: string,
  patch: RulePatch,
  meta: RuleChangeMeta,
  base?: string,
  kv: KVStore = getContextKVStore()
): Promise<{ before: PermanentRule; after: PermanentRule }> {
  const { rules } = await readPermanentRules(kv);
  const { before, after, list } = checkUpdate(rules, id, patch, meta, base);
  await save(list, id, kv);
  return { before, after };
}
