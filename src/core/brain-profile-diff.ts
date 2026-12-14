/**
 * B-04 (2026-11 audit) — what importing a profile would ADD to the rights
 * of the clients bound to it.
 *
 * A `.dbrain` file may come from someone else. Writing its version of an
 * existing profile ("replace", or the untouched default profile) changes
 * what every client bound to that profile may do here. The import shows
 * these changes and writes such a profile only once the owner confirmed
 * them (src/core/brain-import.ts).
 *
 * Conservative: anything that could let a client do more is listed (a
 * mode change other than to Read only, a looser tool or group rule, a rule
 * removed, a longer tool / connector / account / skill-tag list or a list
 * removed, wider vault folders, a higher budget, a longer approval, any
 * change to the vault path rules, the work folder no longer hidden, skills
 * saved without asking). A
 * narrowing is not listed. Pure module.
 */
import { MODE_LABELS } from "./brain-profiles";
import type { AccessLevel } from "./access-levels";

type Rule = "allow" | "approval" | "blocked";

/** The slice of a profile the diff reads (stored shape, possibly from a file). */
export interface ProfileRights {
  mode?: unknown;
  rules?: unknown;
  groupRules?: unknown;
  tools?: unknown;
  connectors?: unknown;
  accounts?: unknown;
  skillTags?: unknown;
  vaultRead?: unknown;
  vaultWrite?: unknown;
  budgets?: unknown;
  approvalTtlSeconds?: unknown;
  vaultRules?: unknown;
  hideWorkFolder?: unknown;
  saveSkillsDirectly?: unknown;
}

const RULE_RANK: Record<Rule, number> = { blocked: 0, approval: 1, allow: 2 };
const RULE_LABEL: Record<Rule, string> = {
  allow: "Always allow",
  approval: "Needs approval",
  blocked: "Blocked",
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function ruleOf(v: unknown): Rule | undefined {
  return v === "allow" || v === "approval" || v === "blocked" ? v : undefined;
}

function strings(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.filter((x): x is string => typeof x === "string");
}

function modeLabel(v: unknown): string {
  return typeof v === "string" && v in MODE_LABELS
    ? MODE_LABELS[v as AccessLevel]
    : JSON.stringify(v ?? null);
}

function rulesDiff(label: string, current: unknown, incoming: unknown, out: string[]): void {
  const cur = isRecord(current) ? current : {};
  const inc = isRecord(incoming) ? incoming : {};
  for (const key of [...new Set([...Object.keys(cur), ...Object.keys(inc)])].sort()) {
    const a = ruleOf(cur[key]);
    const b = ruleOf(inc[key]);
    if (b === undefined) {
      // A restriction removed: the mode's default applies again.
      if (a === "blocked" || a === "approval") {
        out.push(`${label} ${key}: ${RULE_LABEL[a]} → no rule (the mode's default)`);
      }
      continue;
    }
    if (a === undefined) {
      if (b !== "blocked") out.push(`${label} ${key}: no rule → ${RULE_LABEL[b]}`);
      continue;
    }
    if (RULE_RANK[b] > RULE_RANK[a])
      out.push(`${label} ${key}: ${RULE_LABEL[a]} → ${RULE_LABEL[b]}`);
  }
}

/** `null` = no list (everything), so null is wider than any list. */
function listDiff(label: string, current: unknown, incoming: unknown, out: string[]): void {
  const a = strings(current);
  const b = strings(incoming);
  if (b === null) {
    if (a !== null) out.push(`${label}: limited to ${a.length} → no limit`);
    return;
  }
  if (a === null) return;
  const added = b.filter((x) => !a.includes(x));
  if (added.length)
    out.push(`${label}: adds ${added.slice(0, 10).join(", ")}${added.length > 10 ? "…" : ""}`);
}

function ruleKey(r: unknown): string {
  return JSON.stringify(
    isRecord(r) ? [r.match ?? null, r.mode ?? null, r.note ?? null] : (r ?? null)
  );
}

function ruleText(r: unknown): string {
  return isRecord(r) ? `"${String(r.match)}" (${String(r.mode)})` : JSON.stringify(r ?? null);
}

/**
 * Security review (lot D): what an incoming list of vault path rules
 * changes in the current one. Conservative — a rule removed, added (an
 * `open` exception loosens) or a new order (the first match decides) is
 * listed; the same list (or none on both sides) lists nothing.
 */
export function vaultRulesWidening(label: string, current: unknown, incoming: unknown): string[] {
  const a = Array.isArray(current) ? current : [];
  const b = Array.isArray(incoming) ? incoming : [];
  const ka = a.map(ruleKey);
  const kb = b.map(ruleKey);
  if (ka.length === kb.length && ka.every((k, i) => k === kb[i])) return [];
  const removed = a.filter((_, i) => !kb.includes(ka[i]!));
  const added = b.filter((_, i) => !ka.includes(kb[i]!));
  const out: string[] = [];
  const list = (rules: unknown[]) =>
    `${rules.slice(0, 5).map(ruleText).join(", ")}${rules.length > 5 ? "…" : ""}`;
  if (removed.length) out.push(`${label}: removes ${list(removed)}`);
  if (added.length) out.push(`${label}: adds ${list(added)}`);
  if (out.length === 0) out.push(`${label}: new order (the first rule that matches decides)`);
  return out;
}

/**
 * The rights `incoming` would add to `current`, in the owner's words. Empty
 * when the incoming profile gives no client more than it has now.
 */
export function profileWidening(current: ProfileRights, incoming: ProfileRights): string[] {
  const out: string[] = [];
  if (incoming.mode !== current.mode && incoming.mode !== "read") {
    out.push(`Mode: ${modeLabel(current.mode)} → ${modeLabel(incoming.mode)}`);
  }
  rulesDiff("Tool", current.rules, incoming.rules, out);
  rulesDiff("Group", current.groupRules, incoming.groupRules, out);
  listDiff("Tools", current.tools, incoming.tools, out);
  listDiff("Connectors", current.connectors, incoming.connectors, out);
  listDiff("Skill tags", current.skillTags, incoming.skillTags, out);
  listDiff("Vault read folders", current.vaultRead, incoming.vaultRead, out);
  listDiff("Vault write folders", current.vaultWrite, incoming.vaultWrite, out);
  // Accounts per connector: a connector whose list is gone or longer.
  const accA = isRecord(current.accounts) ? current.accounts : {};
  const accB = isRecord(incoming.accounts) ? incoming.accounts : {};
  for (const key of Object.keys(accA)) {
    if (!(key in accB)) out.push(`Accounts of ${key}: limited → no limit`);
  }
  for (const [key, list] of Object.entries(accB)) {
    if (key in accA) listDiff(`Accounts of ${key}`, accA[key], list, out);
  }
  // Budgets: a ceiling raised, or gone.
  const budA = isRecord(current.budgets) ? current.budgets : null;
  const budB = isRecord(incoming.budgets) ? incoming.budgets : null;
  if (budA) {
    for (const [k, v] of Object.entries(budA)) {
      if (typeof v !== "number") continue;
      const w = budB?.[k];
      if (typeof w !== "number") out.push(`Daily budget ${k}: ${v} → the default`);
      else if (w > v) out.push(`Daily budget ${k}: ${v} → ${w}`);
    }
  }
  out.push(...vaultRulesWidening("Vault path rules", current.vaultRules, incoming.vaultRules));
  if (current.hideWorkFolder === true && incoming.hideWorkFolder !== true) {
    out.push("Work folder hidden from other clients: on → off");
  }
  // MCP-06: saving skills without asking is a widening.
  if (current.saveSkillsDirectly !== true && incoming.saveSkillsDirectly === true) {
    out.push("Save skills without asking: off → on");
  }
  const ttlA = typeof current.approvalTtlSeconds === "number" ? current.approvalTtlSeconds : null;
  const ttlB = typeof incoming.approvalTtlSeconds === "number" ? incoming.approvalTtlSeconds : null;
  if (ttlB !== null && (ttlA === null || ttlB > ttlA)) {
    out.push(`Approval links valid for ${ttlB} s${ttlA !== null ? ` (was ${ttlA} s)` : ""}`);
  }
  return out;
}
