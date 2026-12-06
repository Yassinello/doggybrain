/**
 * Vault spec lot D (§6.1, RUL-01, RUL-04, RUL-05) — path rules: the model,
 * its validation and its evaluation. Pure module (no KV, no config).
 *
 * A rule says what AI clients may do with the notes a pattern matches:
 *
 *   open         no restriction (an exception placed before a wider rule);
 *   read-only    no write, delete or move (source or destination);
 *   create-only  only a note that does not exist yet may be created;
 *   append-only  create a note, or add at its end — never rewrite, delete
 *                or move it;
 *   approval     every change needs the owner's approval (Needs approval).
 *
 * Two levels: the instance (`settings:vaultRules`, every MCP client, the
 * main key included) and the client's profile (`BrainProfile.vaultRules`).
 * Within a level the FIRST rule that matches decides (the order is the
 * owner's); across levels the STRICTEST answer wins
 * (read-only > approval > create-only > append-only > open), so a profile
 * rule can only tighten what the instance allows.
 *
 * The rules come after the path checks, the reservations (rule 7, B-01) and
 * the profile's zones, in the scoped vault wrapper
 * (src/connectors/vault/lib/scoped.ts). The dashboard and the server's own
 * operations (migration, storage copy) are not subject to them.
 */
import { compileVaultGlob, normalizeVaultGlob, VaultGlobError, type VaultGlob } from "./vault-glob";
import { normalizeZonePath } from "./vault-zones";

export type PathMode = "open" | "read-only" | "create-only" | "append-only" | "approval";

export const PATH_MODES: readonly PathMode[] = [
  "open",
  "read-only",
  "create-only",
  "append-only",
  "approval",
];

/** How the dashboard names each mode. */
export const PATH_MODE_LABELS: Readonly<Record<PathMode, string>> = {
  open: "Open",
  "read-only": "Read only",
  "create-only": "Create only",
  "append-only": "Append only",
  approval: "Needs approval",
};

/** What each mode lets an AI client do, in one line. */
export const PATH_MODE_HINTS: Readonly<Record<PathMode, string>> = {
  open: "No restriction (use it as an exception above a wider rule).",
  "read-only": "Clients read these notes; nobody writes, deletes or moves them.",
  "create-only": "Clients add new notes; an existing note is never changed, deleted or moved.",
  "append-only":
    "Clients create notes or add at their end (a journal, a log); never rewrite, delete or move.",
  approval: "Each change waits for your approval in the Inbox (or in the AI client).",
};

/** read-only > approval > create-only > append-only > open. */
export const PATH_MODE_STRICTNESS: Readonly<Record<PathMode, number>> = {
  open: 0,
  "append-only": 1,
  "create-only": 2,
  approval: 3,
  "read-only": 4,
};

export interface VaultRule {
  /** The pattern (src/core/vault-glob.ts), normalised. */
  match: string;
  mode: PathMode;
  /** Shown at the end of a refusal (why, or what to do instead). */
  note?: string;
}

export const VAULT_RULES_MAX = 50;
export const VAULT_RULE_NOTE_MAX = 200;

export function isPathMode(v: unknown): v is PathMode {
  return typeof v === "string" && (PATH_MODES as readonly string[]).includes(v);
}

export class VaultRulesError extends Error {
  constructor(
    message: string,
    readonly index: number | null = null
  ) {
    super(message);
    this.name = "VaultRulesError";
  }
}

/**
 * Validate rules from untrusted JSON (the dashboard, an import). Throws a
 * `VaultRulesError` naming the rule (1-based) and why: a pattern that does
 * not normalise is refused at save time, never at use.
 */
export function validateVaultRules(input: unknown): VaultRule[] {
  if (!Array.isArray(input)) throw new VaultRulesError("Rules must be a list.");
  if (input.length > VAULT_RULES_MAX) {
    throw new VaultRulesError(`At most ${VAULT_RULES_MAX} rules.`);
  }
  const out: VaultRule[] = [];
  input.forEach((raw, i) => {
    const n = i + 1;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new VaultRulesError(`Rule ${n}: must be an object { match, mode, note? }.`, n);
    }
    const r = raw as Record<string, unknown>;
    for (const k of Object.keys(r)) {
      if (k !== "match" && k !== "mode" && k !== "note") {
        throw new VaultRulesError(`Rule ${n}: unknown field "${k}".`, n);
      }
    }
    let match: string;
    try {
      match = normalizeVaultGlob(typeof r.match === "string" ? r.match : "");
    } catch (err) {
      const why = err instanceof VaultGlobError ? err.message : String(err);
      throw new VaultRulesError(`Rule ${n}: invalid pattern ${JSON.stringify(r.match)}: ${why}`, n);
    }
    if (!isPathMode(r.mode)) {
      throw new VaultRulesError(`Rule ${n}: the mode must be one of ${PATH_MODES.join(", ")}.`, n);
    }
    const rule: VaultRule = { match, mode: r.mode };
    if (r.note !== undefined && r.note !== null) {
      if (typeof r.note !== "string") throw new VaultRulesError(`Rule ${n}: note is text.`, n);
      const note = r.note.replace(/\s+/g, " ").trim();
      if (note.length > VAULT_RULE_NOTE_MAX) {
        throw new VaultRulesError(
          `Rule ${n}: the note is at most ${VAULT_RULE_NOTE_MAX} characters.`,
          n
        );
      }
      if (note) rule.note = note;
    }
    out.push(rule);
  });
  return out;
}

/** Parse stored rules; anything unreadable is dropped whole (null). */
export function parseStoredVaultRules(raw: unknown): VaultRule[] | null {
  try {
    return validateVaultRules(raw);
  } catch {
    // silent-swallow-ok: the caller decides what an unreadable list means.
    return null;
  }
}

/** One level of rules, as evaluated. */
export interface VaultRuleLevel {
  level: "instance" | "profile";
  /** The profile's name (level "profile"). */
  profileName?: string | undefined;
  rules: readonly VaultRule[];
}

/** The rule that decided, for the refusal and the tester. */
export interface DecidingRule {
  level: "instance" | "profile";
  profileName?: string | undefined;
  /** 1-based position in its level. */
  index: number;
  match: string;
  mode: PathMode;
  note?: string | undefined;
}

export interface PathDecision {
  mode: PathMode;
  /** null: no rule matches (open). */
  rule: DecidingRule | null;
}

const compiled = new WeakMap<VaultRule, VaultGlob | null>();

function globOf(rule: VaultRule): VaultGlob | null {
  if (compiled.has(rule)) return compiled.get(rule) ?? null;
  let g: VaultGlob | null;
  try {
    g = compileVaultGlob(rule.match);
  } catch {
    // silent-swallow-ok: a stored pattern that no longer compiles is read
    // as matching EVERY path (fail closed) — see `decideVaultPath`.
    g = null;
  }
  compiled.set(rule, g);
  return g;
}

/** The first rule of a level that matches `path` (a broken pattern matches all). */
function firstMatch(path: string, level: VaultRuleLevel): DecidingRule | null {
  for (const [i, rule] of level.rules.entries()) {
    const g = globOf(rule);
    if (g !== null && !g.matches(path)) continue;
    return {
      level: level.level,
      ...(level.profileName !== undefined ? { profileName: level.profileName } : {}),
      index: i + 1,
      match: rule.match,
      mode: g === null ? "read-only" : rule.mode,
      ...(rule.note ? { note: rule.note } : {}),
    };
  }
  return null;
}

/**
 * The one mode shown for a (normalised) path: first match per level,
 * strictest across levels; on a tie the earlier level (the instance) is
 * named. Display only — the checks use `vaultPathConstraints` (two levels'
 * modes combine per operation).
 */
export function decideVaultPath(path: string, levels: readonly VaultRuleLevel[]): PathDecision {
  let best: DecidingRule | null = null;
  for (const level of levels) {
    const hit = firstMatch(path, level);
    if (!hit) continue;
    if (best === null || PATH_MODE_STRICTNESS[hit.mode] > PATH_MODE_STRICTNESS[best.mode]) {
      best = hit;
    }
  }
  if (best === null || best.mode === "open") return { mode: "open", rule: best };
  return { mode: best.mode, rule: best };
}

/** A mode that constrains (every mode but `open`). */
export type ConstrainingMode = Exclude<PathMode, "open">;

/**
 * Security review (lot D): the constraints of every level on one
 * (normalised) path — the first match of each level, kept per mode (the
 * instance named first when two levels agree). Modes are not ordered: an
 * operation runs only if every constraint allows it (read-only refuses
 * all; approval asks; create-only and append-only still apply once
 * approved).
 */
export type PathConstraints = Partial<Record<ConstrainingMode, DecidingRule>>;

export function vaultPathConstraints(
  path: string,
  levels: readonly VaultRuleLevel[]
): PathConstraints {
  const out: PathConstraints = {};
  for (const level of levels) {
    const hit = firstMatch(path, level);
    if (!hit || hit.mode === "open") continue;
    out[hit.mode] ??= hit;
  }
  return out;
}

/** Whether any rule of these levels can match a path under `folder` with this mode. */
export function rulesMayApplyUnder(
  folder: string,
  levels: readonly VaultRuleLevel[],
  mode: PathMode
): boolean {
  return levels.some((l) =>
    l.rules.some((r) => {
      if (r.mode !== mode) return false;
      const g = globOf(r);
      return g === null || g.mayMatchUnder(folder);
    })
  );
}

export function hasRuleOfMode(levels: readonly VaultRuleLevel[], mode: PathMode): boolean {
  return levels.some((l) => l.rules.some((r) => r.mode === mode));
}

/** What an operation tried, for the refusal text. */
export type RuleRefusalReason =
  | "read-only"
  | "exists"
  | "create-only-change"
  | "append-only-rewrite"
  | "append-only-remove"
  | "approval";

const REASON_TEXT: Readonly<Record<RuleRefusalReason, string>> = {
  "read-only": "this note is read-only: no write, delete or move",
  exists: "this note already exists",
  "create-only-change": "notes here can only be created, never changed, deleted or moved",
  "append-only-rewrite":
    "notes here can only be created or added to at their end (vault_append), never rewritten",
  "append-only-remove": "notes here can only be created or added to, never deleted or moved",
  approval:
    "each change here needs the owner's approval, and this call was not approved (call the tool again: it returns an approval request)",
};

/** RUL-04: `Refused by vault rule 2 of the instance ("Sources/**", create-only): this note already exists. <note>` */
export function ruleRefusalText(rule: DecidingRule, reason: RuleRefusalReason): string {
  const where =
    rule.level === "instance" ? "the instance" : `the profile "${rule.profileName ?? "?"}"`;
  const head = `Refused by vault rule ${rule.index} of ${where} ("${rule.match}", ${rule.mode}): ${REASON_TEXT[reason]}.`;
  return rule.note ? `${head} ${rule.note}` : head;
}

/**
 * Security review (lot D, info): a pattern whose last segment is a bare
 * name — no extension, no glob, no trailing "/" — matches only a path of
 * exactly that name: "Captain" covers nothing under Captain/, "X/rules"
 * not X/rules.md. The hint for one pattern, or null.
 */
export function vaultRuleShapeWarning(match: string): string | null {
  const m = match.trim();
  if (m === "" || m.endsWith("/")) return null;
  const last = m.slice(m.lastIndexOf("/") + 1);
  if (last.includes(".") || /[*?]/.test(last)) return null;
  return m.includes("/")
    ? `"${m}" matches only a note named exactly "${m}", not "${m}.md": write "${m}.md" for the note, or "${m}/" for a folder.`
    : `"${m}" matches only a note named exactly "${m}", nothing in a folder of that name: write "${m}/" (or "${m}/**") for the folder.`;
}

/** The shape hints of a list, one per rule concerned, 1-based. */
export function vaultRuleShapeWarnings(rules: readonly VaultRule[]): string[] {
  const out: string[] = [];
  rules.forEach((r, i) => {
    const w = vaultRuleShapeWarning(r.match);
    if (w) out.push(`Rule ${i + 1}: ${w}`);
  });
  return out;
}

/**
 * RUL-05: the rules (not `open`) that also cover the memory folder or the
 * profile note — they block `memory_remember` / `my_context_update` too.
 * One warning per rule, 1-based.
 */
export function vaultRuleWarnings(
  rules: readonly VaultRule[],
  layout: { memoryDir: string; contextPath: string }
): string[] {
  const out: string[] = [];
  let ctx: string | null = null;
  try {
    ctx = normalizeZonePath(layout.contextPath);
  } catch {
    ctx = null;
  }
  rules.forEach((r, i) => {
    if (r.mode === "open") return;
    const g = globOf(r);
    if (g === null) return;
    const what: string[] = [];
    if (g.mayMatchUnder(layout.memoryDir)) what.push(`the memory folder (${layout.memoryDir})`);
    if (ctx && (g.matches(ctx) || g.matches(`${ctx}.md`))) what.push(`the profile note (${ctx})`);
    if (what.length === 0) return;
    out.push(
      `Rule ${i + 1} ("${r.match}", ${r.mode}) also covers ${what.join(" and ")}: it applies to memory_remember, memory_forget and my_context_update as well.`
    );
  });
  return out;
}
