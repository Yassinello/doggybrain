/**
 * Lot M2 (docs/specs/mcp-first-cdc.md §2.4, PRM-07) — no promise before the
 * measure. The landing page, the onboarding and the README must not claim
 * that a correction (a permanent rule) is remembered or followed by every
 * AI client ("corrige une fois, toutes tes IA retiennent", "correct it
 * once, every AI remembers") while the results table of
 * docs/RULES-ADHERENCE.md is empty.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");

/** "Correct once / teach once / tell once … every AI remembers / follows / does it". */
const CLAIMS: readonly RegExp[] = [
  /\bcorrig\w*\s+(-la\s+|-le\s+)?une\s+(seule\s+)?fois\b/i,
  /\btoutes\s+tes\s+IA\s+(le\s+|la\s+|s'en\s+)?(retien|souvien|appliqu|suiv)/i,
  /\b(correct|fix|teach|tell|say)\w*\s+(it\s+|them\s+)?(only\s+)?once\b[^.\n]{0,80}\b(every|all|each)\s+(of\s+your\s+)?AIs?\b/i,
  /\b(every|all|each)\s+(of\s+your\s+)?AIs?(\s+clients?)?\s+(will\s+)?(remembers?|follows?|obeys?|applies|does\s+it\s+your\s+way)\b/i,
  // Lot M2 review (finding 8): "Say it once in Claude, ChatGPT knows it",
  // "Tell one client something, and the next one knows it".
  /\b(say|tell|teach)\w*\s+(it\s+)?once\b[^.\n]{0,60}\b(knows?|remembers?)\b/i,
  /\bthe\s+next\s+one\s+(already\s+)?(knows|remembers)\b/i,
];

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) files(full, out);
    else if (/\.(tsx?|md|css)$/.test(e)) out.push(full);
  }
  return out;
}

/**
 * The product copy a reader takes as a promise: the landing page, the
 * onboarding, How it works, the dashboard, the docs and the README.
 *
 * Not scanned: app/manifesto. It is the owner's approved text, and its
 * "Teach him once. Take him everywhere." is about carrying your brain
 * from one AI to another (portability), not about a rule being followed.
 */
function scanned(): string[] {
  return [
    ...files(join(ROOT, "app", "landing")),
    ...files(join(ROOT, "app", "welcome")),
    ...files(join(ROOT, "app", "how-it-works")),
    ...files(join(ROOT, "app", "config")),
    ...files(join(ROOT, "content", "docs")),
    join(ROOT, "README.md"),
  ].filter((f) => !relative(ROOT, f).startsWith(join("app", "manifesto")));
}

/** The data rows of the "## Results" table of docs/RULES-ADHERENCE.md. */
function resultRows(doc: string): string[] {
  const at = doc.indexOf("\n## Results");
  if (at === -1) return [];
  const rest = doc
    .slice(at + 1)
    .split("\n")
    .slice(1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  const table = (end === -1 ? rest : rest.slice(0, end)).filter((l) => l.trim().startsWith("|"));
  // Header and separator, then data rows with a date in the first cell.
  return table.slice(2).filter((l) => /^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(l));
}

describe("PRM-07 — no 'correct once, every AI remembers' before the measure", () => {
  const doc = readFileSync(join(ROOT, "docs", "RULES-ADHERENCE.md"), "utf-8");

  it("the protocol is published: one checkable rule, 10 fresh conversations, the five clients", () => {
    expect(doc).toContain("Never use the em dash character.");
    expect(doc).toMatch(/10 fresh conversations/);
    for (const c of ["Claude web", "Claude Desktop", "Claude Code", "ChatGPT", "Cursor"]) {
      expect(doc).toContain(c);
    }
    expect(doc).toMatch(/\n## Results\n/);
  });

  it("the patterns catch the promise and spare ordinary copy", () => {
    const hit = (s: string) => CLAIMS.some((re) => re.test(s));
    expect(hit("Corrige une fois, toutes tes IA retiennent.")).toBe(true);
    expect(hit("Correct it once, every AI remembers.")).toBe(true);
    expect(hit("Teach it once, every AI does it your way.")).toBe(true);
    expect(hit("Every AI client follows your rules.")).toBe(true);
    expect(hit("Every AI reads the same page.")).toBe(false);
    expect(hit("Say it once in Claude, ChatGPT knows it.")).toBe(true);
    expect(hit("Tell one client something, and the next one knows it.")).toBe(true);
    expect(hit("Tell one client something, and the next one can look it up.")).toBe(false);
    expect(hit("Write it once, so you never repeat it.")).toBe(false);
    expect(hit("Your skills, written once, ready in every AI.")).toBe(false);
  });

  it("while the results table is empty, the landing, onboarding and README make no such claim", () => {
    if (resultRows(doc).length > 0) return;
    const found: string[] = [];
    for (const f of scanned()) {
      const text = readFileSync(f, "utf-8");
      text.split("\n").forEach((line, i) => {
        if (CLAIMS.some((re) => re.test(line))) {
          found.push(`${relative(ROOT, f)}:${i + 1}: ${line.trim().slice(0, 120)}`);
        }
      });
    }
    expect(found).toEqual([]);
  });

  it("reads the results table: an empty one has no row, a dated row counts", () => {
    const empty = "# x\n\n## Results\n\n| Date | Client |\n| ---- | ------ |\n";
    expect(resultRows(empty)).toEqual([]);
    expect(resultRows(`${empty}| 2027-01-10 | Claude Code |\n`)).toHaveLength(1);
  });
});
