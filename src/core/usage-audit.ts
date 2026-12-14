/**
 * Lot M3 (docs/specs/mcp-first-cdc.md §6) — the server side of the usage
 * audit: the report note (AUD-04) and the summary the next audit compares
 * with.
 *
 * The audit runs in the AI client, on the owner's machine (the
 * `usage-audit` skill template and its read-only script). Doggybrain never
 * receives the history: it receives counts, reworded themes and
 * proposals, through `audit_propose`. This module checks what it receives
 * (one line each, no quotation marks, no link, nothing that looks like a
 * secret), renders the report without any quote, and keeps the last
 * summaries (tenant KV) so a monthly re-run compares with the previous one
 * from data Doggybrain wrote itself, not from a note any client could edit.
 *
 * The report lives at `<systemDir>audits/YYYY-MM-DD.md` (`auditsDirOf`):
 * hidden from every AI client (src/core/vault-hidden.ts), visible to the
 * owner in the dashboard.
 */
import { getContextKVStore } from "./request-context";
import { RuleError, validateRuleText } from "./permanent-rules";
import { auditsDirOf, type VaultLayout } from "./vault-layout";

// ── limits ───────────────────────────────────────────────────────────

export const MAX_AUDIT_THEMES = 20;
export const MAX_AUDIT_PROPOSALS = 10;
export const MAX_AUDIT_TOOL_FINDINGS = 10;
export const MAX_AUDIT_SECRETS = 50;
export const MAX_THEME_CHARS = 120;
export const MAX_FINDING_CHARS = 200;
/** Summaries kept for the comparisons (about a year of monthly audits). */
export const MAX_AUDIT_HISTORY = 12;
export const AUDIT_HISTORY_KEY = "audit:reports";
/** Security review: submissions a day per client (each writes a report). */
export const MAX_AUDIT_SUBMITS_PER_DAY = 3;

export function auditSubmitKey(client: string, date: string): string {
  return `audit:submits:${client}:${date}`;
}

// ── what the audit sends ─────────────────────────────────────────────

export interface AuditTheme {
  theme: string;
  count: number;
  sessions: number;
}

export interface AuditSecret {
  type: string;
  date: string;
}

export interface AuditProposalLine {
  index: number;
  kind: "skill" | "rule";
  /** Skill name, or the rule's text (reworded by the AI, never a message). */
  label: string;
  count: number;
  sessions: number;
  /** What happened to it at submission. */
  sent: "confirmation" | "inbox" | "not_chosen";
}

export interface AuditReportInput {
  date: string;
  client: string;
  method: "script" | "summary";
  period: { from: string; to: string };
  volume: {
    messages: number;
    sessions: number;
    filesRead?: number | undefined;
    filesSkipped?: number | undefined;
    approximate?: boolean | undefined;
  };
  repeated: AuditTheme[];
  secrets: AuditSecret[];
  toolsShould: string[];
  proposals: AuditProposalLine[];
  writtenBy: string;
  confirmationId?: string | null;
}

/** What is kept for the next audit: counts and reworded themes only. */
export interface AuditSummary {
  date: string;
  path: string | null;
  client: string;
  method: "script" | "summary";
  period: { from: string; to: string };
  volume: { messages: number; sessions: number; approximate?: boolean };
  repeated: AuditTheme[];
  toolsShould: string[];
  proposals: AuditProposalLine[];
  confirmationId?: string | null;
  /**
   * Security review (decision 8): who ran it. A client without full access
   * sees only the audits of its own profile; older summaries without an
   * author are shown to full access only.
   */
  author?: { deviceId: string | null; profileId: string };
}

// ── guards ───────────────────────────────────────────────────────────

/**
 * Probable secrets (the same families as the script masks). The server
 * refuses them: a report or a proposal never carries one, masked or not
 * (`[SECRET:…]` markers are refused too: name the type in `secrets`).
 */
const SECRET_RES: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bsk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,})/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\b4\/0[A-Za-z0-9_-]{20,}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]+:[^\s/?#@]+@/i,
  /[?&#](?:code|token|access_token|refresh_token|id_token|key|api_key|apikey|secret|client_secret|password|sig|signature)=[^&\s#]{6,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/,
  /\[SECRET:/i,
  // Security review: hex tokens, vendor prefixes, a password said in words.
  /\b[0-9a-f]{32,}\b/i,
  /\b(?:hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{40,}|xapp-[A-Za-z0-9-]{10,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|(?:shpat|shpss|dop_v1|lin_api|vercel|vcp|vci|vca|vcr|vck)_[A-Za-z0-9_-]{20,}|PMAK-[A-Za-z0-9-]{20,}|SK[0-9a-f]{32})/,
  /\b(?:password|passcode|passphrase|pwd)\s+(?:is|was)\s+\S{4,}/i,
  /\b(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[0-9])[A-Za-z0-9+/_-]{40,}/,
];

export function looksLikeSecret(text: string): boolean {
  return SECRET_RES.some((re) => re.test(text));
}

/** Quotation marks of the common languages: a reworded theme needs none. */
const QUOTE_RE = /["“”„«»‹›「」『』]|(^|\s)'|'(\s|$)|`/;
const LINK_RE = /\b(?:https?:\/\/|www\.)|\]\(/i;
// eslint-disable-next-line no-control-regex -- control characters are what is refused
const CONTROL_RE = /[\u0000-\u001f\u007f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

export class AuditInputError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
    this.name = "AuditInputError";
  }
}

/**
 * A theme or a finding: one line of plain text, reworded by the AI. No
 * quotation marks (it would be a quote), no link, no control or invisible
 * character, nothing that looks like a secret.
 */
/** HTML comments, autolinks (`<…:…>`), wikilinks and embeds: never in a line Doggybrain writes. */
const MARKUP_RE = /<!--|-->|<[^<>\s]*[:@][^<>\s]*>|!?\[\[|\]\]/;

export function checkAuditLine(raw: string, what: string, max: number): string {
  const text = raw.trim();
  if (!text) throw new AuditInputError(`${what} is empty.`, "invalid_line");
  if (text.length > max) {
    throw new AuditInputError(`${what} is over ${max} characters: shorten it.`, "invalid_line");
  }
  if (CONTROL_RE.test(text)) {
    throw new AuditInputError(
      `${what} must be one line of plain text (no line break, control or invisible character).`,
      "invalid_line"
    );
  }
  if (QUOTE_RE.test(text)) {
    throw new AuditInputError(
      `${what} contains quotation marks. The audit never quotes a message: reword it in your own words, without quotes.`,
      "quote_refused"
    );
  }
  if (LINK_RE.test(text)) {
    throw new AuditInputError(`${what} contains a link: describe it instead.`, "link_refused");
  }
  if (looksLikeSecret(text)) {
    throw new AuditInputError(
      `${what} looks like it contains a secret. Never copy one: name its type and date in secrets.`,
      "secret_refused"
    );
  }
  if (MARKUP_RE.test(text)) {
    throw new AuditInputError(
      `${what} is plain text: no HTML comment, no <…> link, no [[wikilink]] or embed.`,
      "invalid_line"
    );
  }
  // Security review: the same text checks as a permanent rule (NFKC, links
  // and domains of any form, lookalike and hidden characters, mixed
  // alphabets, markup).
  try {
    return validateRuleText(text);
  } catch (err) {
    if (!(err instanceof RuleError)) throw err;
    const message = err.message.replace(/^A rule\b/, "It");
    throw new AuditInputError(
      `${what}: ${message}`,
      /link|address|domain/i.test(message) ? "link_refused" : "invalid_line"
    );
  }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isAuditDay(s: string): boolean {
  if (!DAY_RE.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

// ── the report note ──────────────────────────────────────────────────

/** `<systemDir>audits/YYYY-MM-DD.md`. */
export function auditReportPath(layout: Pick<VaultLayout, "systemDir">, date: string): string {
  return `${auditsDirOf(layout)}${date}.md`;
}

function times(n: number): string {
  return `${n} time${n === 1 ? "" : "s"}`;
}

function evidence(x: { count: number; sessions: number }): string {
  return `${times(x.count)} in ${x.sessions} session${x.sessions === 1 ? "" : "s"}`;
}

const SENT_TEXT: Record<AuditProposalLine["sent"], string> = {
  confirmation: "sent for confirmation",
  inbox: "sent to the Inbox",
  not_chosen: "not chosen",
};

/** A frontmatter value on one line, quoted when needed. */
function yamlValue(s: string): string {
  return /^[\w .:@()/+-]*$/.test(s) && !/^\s|\s$/.test(s) ? s : JSON.stringify(s);
}

export function themeKey(theme: string): string {
  return theme
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The comparison with the previous audit: counts only. */
export function compareAudits(prev: AuditSummary, repeated: readonly AuditTheme[]): string[] {
  const before = new Map(prev.repeated.map((t) => [themeKey(t.theme), t]));
  const now = new Map(repeated.map((t) => [themeKey(t.theme), t]));
  const lines: string[] = [];
  for (const [k, t] of now) {
    const p = before.get(k);
    if (p) lines.push(`- ${t.theme}: ${p.count} → ${t.count}.`);
    else lines.push(`- New: ${t.theme} (${times(t.count)}).`);
  }
  for (const [k, p] of before) {
    if (!now.has(k)) lines.push(`- No longer repeated: ${p.theme} (was ${times(p.count)}).`);
  }
  return lines;
}

/** The report: period, volume, repeated requests, proposals, what the tools should do. No quote. */
export function renderAuditReport(input: AuditReportInput, previous: AuditSummary | null): string {
  const v = input.volume;
  const lines: string[] = [
    "---",
    "type: usage-audit",
    `date: ${input.date}`,
    `period: ${input.period.from} to ${input.period.to}`,
    `client: ${yamlValue(input.client)}`,
    `method: ${input.method}`,
    `written_by: ${yamlValue(input.writtenBy)}`,
    "---",
    "",
    `# Usage audit, ${input.date}`,
    "",
    "Counts, themes and proposals only: this report never quotes a message. Other AI clients do not see it.",
    "",
    "## Period",
    "",
    `${input.period.from} to ${input.period.to}, ${input.client} history (${input.method === "script" ? "read on the owner's machine by the bundled read-only script" : "summary of what the AI client knows, no verified access to the history"}).`,
    "",
    "## Volume",
    "",
    `- ${v.messages} typed message${v.messages === 1 ? "" : "s"} in ${v.sessions} session${v.sessions === 1 ? "" : "s"}${v.approximate ? " (approximate)" : ""}.`,
  ];
  if (v.filesRead !== undefined || v.filesSkipped !== undefined) {
    const read = v.filesRead ?? 0;
    const skipped = v.filesSkipped ?? 0;
    const total = read + skipped;
    const pct = total > 0 ? Math.round((skipped / total) * 100) : 0;
    lines.push(
      `- History files: ${read} read, ${skipped} skipped (format not understood${total > 0 ? `, ${pct} %` : ""}).`
    );
  }
  lines.push("", "## Repeated requests", "");
  if (input.repeated.length === 0) lines.push("None above the threshold.");
  input.repeated.forEach((t, i) => lines.push(`${i + 1}. ${t.theme}: ${evidence(t)}.`));

  lines.push("", "## Proposals", "");
  if (input.proposals.length === 0) lines.push("None.");
  for (const p of input.proposals) {
    // A skill by its name only: its text is in the confirmation, never in the report.
    const what = p.kind === "skill" ? `Skill ${p.label}.` : `Permanent rule: ${p.label}`;
    lines.push(`${p.index}. ${what} Evidence: ${evidence(p)}. ${SENT_TEXT[p.sent]}.`);
  }
  if (input.confirmationId) {
    lines.push("", `Confirmation request: ${input.confirmationId}.`);
  }

  lines.push("", "## What your tools should do", "");
  lines.push(
    "Findings about the AI client or its harness, not about Doggybrain: no skill or rule can fix them."
  );
  lines.push("");
  if (input.toolsShould.length === 0) lines.push("Nothing this time.");
  for (const f of input.toolsShould) lines.push(`- ${f}`);

  if (input.secrets.length) {
    lines.push("", "## Secrets seen in the history", "");
    lines.push("Masked on the owner's machine, never copied: type and date only.", "");
    for (const s of input.secrets) lines.push(`- ${s.type.replace(/_/g, " ")}, ${s.date}`);
  }

  if (previous) {
    lines.push("", `## Compared with the previous audit (${previous.date})`, "");
    lines.push(
      `- Volume: ${previous.volume.messages} → ${v.messages} typed messages, ${previous.volume.sessions} → ${v.sessions} sessions.`
    );
    lines.push(...compareAudits(previous, input.repeated));
  }
  return `${lines.join("\n")}\n`;
}

// ── the summaries kept for the next audit ────────────────────────────

function isSummary(x: unknown): x is AuditSummary {
  if (!x || typeof x !== "object") return false;
  const o = x as Partial<AuditSummary>;
  return (
    typeof o.date === "string" &&
    Array.isArray(o.repeated) &&
    Array.isArray(o.proposals) &&
    !!o.volume &&
    !!o.period
  );
}

/** The kept summaries, newest first (tenant KV). */
export async function readAuditHistory(): Promise<AuditSummary[]> {
  const raw = await getContextKVStore().get(AUDIT_HISTORY_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter(isSummary) : [];
  } catch {
    return [];
  }
}

/** Keep `summary` first; a re-run on the same day replaces that day's. */
export async function recordAuditSummary(summary: AuditSummary): Promise<void> {
  const prev = (await readAuditHistory()).filter((s) => s.date !== summary.date);
  await getContextKVStore().set(
    AUDIT_HISTORY_KEY,
    JSON.stringify([summary, ...prev].slice(0, MAX_AUDIT_HISTORY))
  );
}
