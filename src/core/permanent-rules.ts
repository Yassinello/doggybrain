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
import { toMsg } from "./error-utils";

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
  /**
   * Lot M2 review (finding 7): the stored value could not be read, or did
   * not parse cleanly (not JSON, a rule that does not validate any more…).
   * The valid rules are still served; writes are refused until the owner
   * repairs it (About you → Permanent rules), and a warning is shown.
   */
  damaged?: boolean;
}

/** Shown in my_context and the dashboard while the stored rules are damaged. */
export const DAMAGED_WARNING =
  "Warning: the owner's permanent rules could not be read (the stored value is damaged). Some rules may be missing. The owner checks them in Doggybrain → About you → Permanent rules.";

export type RuleErrorCode =
  | "invalid_text"
  | "invalid_scope"
  | "duplicate"
  | "too_many"
  | "over_budget"
  | "store_full"
  | "not_found"
  | "conflict"
  | "damaged"
  | "forbidden_scope";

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
 * address. Domains, IP addresses and punycode are checked word by word
 * below (lot M2 review, finding 1): no fixed list of top-level domains.
 */
const LINK_RE =
  /([\p{L}][\p{L}\p{N}+.-]*:\/\/)|(\bwww\.)|(\b(mailto|javascript|data|file|tel|sms|ftp|ssh|ws|wss):(?!\s))|([^\s@]+@[^\s@]+\.[^\s@.]{2,})|(\bxn--)/iu;
/** HTML or XML tags and comments, Markdown links, images and code fences. */
const MARKUP_RE = /(<[a-z/!?])|(\]\s*\()|(!\[)|(```)|(^\s*(#{1,6}\s|>\s?|[-*+]\s))/i;
/** Control characters, line and paragraph separators. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/**
 * Checked on the text as written, before NFKC folds them: dots that read
 * as a dot (fullwidth, halfwidth ideographic, one-dot leader, small full
 * stop; the ideographic full stop is checked as a dot below), the Braille
 * blank, and every space but the plain one and the tab (no-break, thin,
 * ideographic…), the Hangul fillers.
 */
const LOOKALIKE_RE =
  /[\uff0e\uff61\u2024\ufe52\u2800\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u115f\u1160\u3164\uffa0]/u;
/** A dotted name: labels of letters, digits and hyphens. */
const DOTTED_RE = /[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}_-]*)(?:\.[\p{L}\p{N}][\p{L}\p{N}\p{M}_-]*)+/gu;
/** An IPv4 address (with or without a port or a path after it). */
const IPV4_RE = /(?<![\p{N}.])\d{1,3}(?:\.\d{1,3}){3}(?![\p{N}])/u;
/** A run of hex digits and colons: an IPv6 candidate. */
const HEXCOLON_RE = /[0-9a-f]*(?::[0-9a-f]*){2,}/gi;
/** The longest word (whitespace-separated) a rule may hold. */
export const MAX_RULE_WORD_CHARS = 40;
/** What a rule may not say: the header of the block and the role line's opening. */
const RESERVED_RE = /permanent\s+rules\s+from\s+the\s+owner|\byou\s+work\s+as\b/i;

/** Scripts that a word may not mix (homoglyphs: a Cyrillic letter in a Latin word). */
const SCRIPTS: readonly [string, RegExp][] = [
  ["Latin", /\p{Script=Latin}/u],
  ["Cyrillic", /\p{Script=Cyrillic}/u],
  ["Greek", /\p{Script=Greek}/u],
  ["Armenian", /\p{Script=Armenian}/u],
  ["Georgian", /\p{Script=Georgian}/u],
  ["Hebrew", /\p{Script=Hebrew}/u],
  ["Arabic", /\p{Script=Arabic}/u],
  ["Cherokee", /\p{Script=Cherokee}/u],
  ["Devanagari", /\p{Script=Devanagari}/u],
  ["Thai", /\p{Script=Thai}/u],
  ["Hangul", /\p{Script=Hangul}/u],
  // Japanese and Chinese write Han, Hiragana and Katakana in one word.
  ["CJK", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u],
];

function scriptOf(ch: string): string {
  for (const [name, re] of SCRIPTS) if (re.test(ch)) return name;
  return `other:${ch}`;
}

/** Whether a word mixes letters of two scripts. */
function mixesScripts(word: string): boolean {
  const seen = new Set<string>();
  for (const ch of word) {
    if (!/\p{L}/u.test(ch)) continue;
    const s = scriptOf(ch);
    // Letters of an unlisted script count as their own script once.
    seen.add(s.startsWith("other:") ? "other" : s);
    if (seen.size > 1) return true;
  }
  return false;
}

/**
 * Whether a dotted name reads as a domain: a label after a dot with at
 * least two letters ("evil.cloud", "attacker.ru"). Spared: "e.g.", "i.e.",
 * "a.m.", "Ph.D" (one-letter labels) and version numbers ("v2.1", "3.5x").
 */
function domainLike(name: string): boolean {
  return name
    .split(".")
    .slice(1)
    .some((label) => (label.match(/\p{L}/gu) ?? []).length >= 2);
}

/** IPv6: hex groups with "::", or 4+ colons, or 2+ colons and a hex letter ("fe80::1"). */
function ipv6Like(text: string): boolean {
  for (const m of text.matchAll(HEXCOLON_RE)) {
    const t = m[0];
    const colons = (t.match(/:/g) ?? []).length;
    if (!/[0-9a-f]/i.test(t)) continue;
    if (t.includes("::") || colons >= 4 || /[a-f]/i.test(t)) return true;
  }
  return false;
}

/**
 * Combining marks: refused after a Latin, Cyrillic or Greek letter, a
 * digit, punctuation, a symbol or a space (NFKC already composed the
 * accented letters), and as a stack of three or more anywhere ("Zalgo").
 * Scripts that are written with marks (Devanagari, Thai, Arabic…) keep them.
 */
const STRAY_MARK_RE =
  /(?:^|(?<=[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}\p{P}\p{S}\p{Z}]))\p{M}|\p{Me}|\p{M}{3,}/u;

function invalid(message: string): never {
  throw new RuleError(message, "invalid_text");
}

/**
 * Validate and normalise the text of a rule (throws `RuleError`): NFKC,
 * one line of at most 200 characters, plain text, no link or address of
 * any kind, no invisible or lookalike character, no word over 40
 * characters or mixing scripts, nothing that imitates the block's header
 * or the role line.
 */
export function validateRuleText(raw: unknown): string {
  if (typeof raw !== "string") invalid("A rule is a line of text.");
  if (/[\r\n\u2028\u2029]/.test(raw.trim())) invalid("A rule is one line: no line break.");
  if (LOOKALIKE_RE.test(raw)) {
    invalid(
      "A rule cannot hold a dot lookalike (fullwidth or halfwidth), the Braille blank, or a space other than the plain one."
    );
  }
  const text = raw
    .normalize("NFKC")
    .trim()
    .replace(/[ \t]+/g, " ");
  if (!text) invalid("A rule cannot be empty.");
  if (text.length > MAX_RULE_CHARS) {
    invalid(
      `A rule is at most ${MAX_RULE_CHARS} characters (this one has ${text.length}). Say it shorter.`
    );
  }
  if (CONTROL_RE.test(text) || LOOKALIKE_RE.test(text) || hiddenContentWarnings(text).length > 0) {
    invalid(
      "A rule cannot hold invisible, text-direction or control characters, nor an HTML comment."
    );
  }
  if (STRAY_MARK_RE.test(text)) invalid("A rule cannot hold stray combining marks.");
  const linkMessage =
    'A rule cannot hold a link, a web or e-mail address, a domain name or an IP address: it is served to every AI client. Write a dotted name with spaces ("Next js").';
  if (LINK_RE.test(text) || IPV4_RE.test(text) || ipv6Like(text)) invalid(linkMessage);
  // The ideographic full stop ends Chinese and Japanese sentences; between
  // two names it reads as a dot ("evil\u3002com"): checked as one.
  for (const m of text.replace(/\u3002/g, ".").matchAll(DOTTED_RE)) {
    if (domainLike(m[0])) invalid(linkMessage);
  }
  for (const word of text.split(" ")) {
    if ([...word].length > MAX_RULE_WORD_CHARS) {
      invalid(`A rule cannot hold a word of more than ${MAX_RULE_WORD_CHARS} characters.`);
    }
    if (mixesScripts(word)) {
      invalid(
        "A rule cannot hold a word that mixes alphabets (a Cyrillic letter in a Latin word)."
      );
    }
  }
  if (RESERVED_RE.test(text)) {
    invalid(
      'A rule cannot repeat the header of the rules ("Permanent rules from the owner") nor open like the role line ("You work as").'
    );
  }
  if (MARKUP_RE.test(text)) {
    invalid("A rule is plain text: no HTML, no Markdown link, heading, list or code block.");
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

/**
 * The stored value. Invalid rules are never served; any of them, or a
 * value that is not the expected JSON, marks the result `damaged`.
 */
export function parsePermanentRules(raw: string | null | undefined): StoredPermanentRules {
  if (!raw) return { rules: [], updatedAt: null };
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (!v || typeof v !== "object" || !Array.isArray(v.rules)) {
      return { rules: [], updatedAt: null, damaged: true };
    }
    const list = v.rules as unknown[];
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
      updatedAt: typeof v.updatedAt === "string" ? v.updatedAt.slice(0, 40) : null,
      ...(rules.length !== list.length ? { damaged: true } : {}),
    };
  } catch {
    // silent-swallow-ok: reported as damaged (a warning, writes refused).
    return { rules: [], updatedAt: null, damaged: true };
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
  changed?: string,
  viewer?: string | null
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
    // Lot M2 review (finding 2): a client without full access learns
    // nothing of another profile's rules, not even that profile's id.
    if (viewer != null && p !== null && p !== viewer) {
      return {
        scope: "another profile",
        message:
          "Refused: the change would put another profile over its budget of permanent rules (10 active rules, 1200 characters). Nothing was saved. The owner can make room in Doggybrain → About you → Permanent rules.",
      };
    }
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

/**
 * The stored rules. A store that cannot be read answers `damaged` with no
 * rule (rules are guidance: the instructions are served without them), and
 * is logged; so is a damaged value.
 */
export async function readPermanentRules(
  kv: KVStore = getContextKVStore()
): Promise<StoredPermanentRules> {
  let raw: string | null;
  try {
    raw = await kv.get(PERMANENT_RULES_KEY);
  } catch (err) {
    console.warn(`[Doggybrain] permanent rules could not be read: ${toMsg(err)}`);
    return { rules: [], updatedAt: null, damaged: true };
  }
  const parsed = parsePermanentRules(raw);
  if (parsed.damaged) {
    console.warn(
      "[Doggybrain] permanent rules: the stored value is damaged (some rules not served)."
    );
  }
  return parsed;
}

/** The block for a caller (its profile's active rules), or null. */
export async function callerRulesBlock(
  meta: Pick<CallerMeta, "profileId"> | null | undefined
): Promise<string | null> {
  const { rules } = await readPermanentRules();
  return rulesBlock(activeRulesFor(rules, callerProfileId(meta)));
}

/** The rules for a write: refused while the stored value is damaged (never overwritten). */
async function readForWrite(kv: KVStore): Promise<PermanentRule[]> {
  const stored = await readPermanentRules(kv);
  if (stored.damaged) {
    throw new RuleError(
      "The stored permanent rules could not be read cleanly: nothing was written. The owner repairs them in Doggybrain → About you → Permanent rules.",
      "damaged"
    );
  }
  return stored.rules;
}

/**
 * The owner's explicit repair (dashboard only): keep the rules that still
 * validate, drop the rest. Returns how many were dropped.
 */
export async function repairPermanentRules(
  kv: KVStore = getContextKVStore()
): Promise<{ kept: number; dropped: number | null }> {
  const raw = await kv.get(PERMANENT_RULES_KEY);
  const parsed = parsePermanentRules(raw);
  if (!parsed.damaged) return { kept: parsed.rules.length, dropped: 0 };
  let total: number | null;
  try {
    const v = JSON.parse(raw ?? "") as { rules?: unknown };
    total = Array.isArray(v?.rules) ? v.rules.length : null;
  } catch {
    // silent-swallow-ok: not JSON at all; the count of dropped rules is unknown.
    total = null;
  }
  // The budget may not hold for what is left: turn the extra rules off.
  const rules = parsed.rules.map((r) => ({ ...r }));
  for (let i = rules.length - 1; i >= 0 && budgetProblem(rules); i--) rules[i]!.active = false;
  await writeRules(rules, kv);
  return { kept: rules.length, dropped: total === null ? null : total - rules.length };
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
  await writeRules(rules, kv);
}

async function writeRules(rules: PermanentRule[], kv: KVStore): Promise<void> {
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

/**
 * The rules a viewer may learn about: all of them for full access
 * (`viewer` null or undefined), else those that apply to its profile.
 */
function seenBy(rules: readonly PermanentRule[], viewer?: string | null): PermanentRule[] {
  return viewer == null ? [...rules] : rules.filter((r) => appliesTo(r, viewer));
}

/**
 * Throws `RuleError` when the new list would not be saved (dry run of
 * `addRule`). `viewer`: the profile of a caller without full access (its
 * refusals name no rule it cannot see, and its scope is "all" or its own
 * profile); null or undefined for the owner and full access.
 */
export function checkAdd(
  rules: readonly PermanentRule[],
  input: { text: unknown; scope: unknown },
  viewer?: string | null
): { text: string; scope: RuleScope } {
  const text = validateRuleText(input.text);
  const scope = validateRuleScope(input.scope);
  checkViewerScope(scope, viewer);
  const dup = seenBy(rules, viewer).find((r) => sameText(r.text, text));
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
  const problem = budgetProblem([...rules, probe], probe.id, viewer);
  if (problem) throw new RuleError(problem.message, "over_budget");
  return { text, scope };
}

/** Lot M2 review (finding 6): a client without full access targets "all" or its own profile. */
export function checkViewerScope(scope: RuleScope, viewer?: string | null): void {
  if (viewer == null || scope === "all") return;
  if (scope.profiles.length !== 1 || scope.profiles[0] !== viewer) {
    throw new RuleError(
      `This client can only add a rule for every AI client ("all") or for its own profile (["${viewer}"]).`,
      "forbidden_scope"
    );
  }
}

export async function addRule(
  input: { text: unknown; scope: unknown },
  meta: RuleChangeMeta,
  kv: KVStore = getContextKVStore()
): Promise<PermanentRule> {
  const rules = await readForWrite(kv);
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
  const rules = await readForWrite(kv);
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
  base?: string,
  viewer?: string | null
): { before: PermanentRule; after: PermanentRule; list: PermanentRule[] } {
  const before = findRule(rules, id, base);
  const after: PermanentRule = { ...before, updatedAt: new Date().toISOString() };
  if (patch.text !== undefined) {
    const text = validateRuleText(patch.text);
    const dup = seenBy(rules, viewer).find((r) => r.id !== id && sameText(r.text, text));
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
  if (patch.scope !== undefined) {
    after.scope = validateRuleScope(patch.scope);
    checkViewerScope(after.scope, viewer);
  }
  const list = rules.map((r) => (r.id === id ? after : r));
  const problem = budgetProblem(list, id, viewer);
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
  const rules = await readForWrite(kv);
  const { before, after, list } = checkUpdate(rules, id, patch, meta, base);
  await save(list, id, kv);
  return { before, after };
}
