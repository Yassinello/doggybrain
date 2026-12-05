/**
 * Vault spec lot C (LAY-02) — contract `layout-literals`: the vault
 * layout has ONE source of truth, `src/core/vault-layout.ts`. No other
 * source file of `src/` or `app/` names a system folder in its code (string
 * literals, template literals, JSX text): `Memory/`, `Agents/`, `Inbox/`,
 * `Veille`, `System/context.md`. Comments and tests are not code. Every
 * other place takes the folder from the layout (`getVaultLayout()`, the
 * skills' `{{vault_…}}` variables), so a layout setting changes them all.
 *
 * The scan reads the TypeScript syntax tree (not a regex over the file), so
 * a folder name in a comment is allowed and one in a string is not.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const ROOT = join(__dirname, "..", "..");
const SOURCE = "src/core/vault-layout.ts";
const LITERALS = ["Memory/", "Agents/", "Inbox/", "Veille", "System/context.md"];

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "node_modules" || name === "__tests__") continue;
      out.push(...files(p));
    } else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

/** The text of every string literal, template piece and JSX text of a file. */
function codeStrings(path: string): Array<{ text: string; line: number }> {
  const sf = ts.createSourceFile(
    path,
    readFileSync(path, "utf-8"),
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const out: Array<{ text: string; line: number }> = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n) ||
      ts.isJsxText(n) ||
      ts.isRegularExpressionLiteral(n)
    ) {
      out.push({ text: n.text, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1 });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function hits(text: string): string[] {
  // A regex literal escapes its slashes (`Agents\/`).
  const t = text.replace(/\\\//g, "/");
  return LITERALS.filter((l) => t.includes(l));
}

describe("LAY-02 — layout-literals contract", () => {
  it("names the system folders only in src/core/vault-layout.ts", () => {
    const violations: string[] = [];
    for (const dir of ["src", "app"]) {
      for (const f of files(join(ROOT, dir))) {
        const rel = relative(ROOT, f).split(sep).join("/");
        if (rel === SOURCE) continue;
        for (const s of codeStrings(f)) {
          for (const lit of hits(s.text)) violations.push(`${rel}:${s.line} "${lit}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("the source of truth does name them (the scan is not vacuous)", () => {
    const found = new Set(codeStrings(join(ROOT, SOURCE)).flatMap((s) => hits(s.text)));
    for (const lit of LITERALS) expect(found.has(lit), lit).toBe(true);
  });

  it("finds a folder name in a string, not in a comment", () => {
    const sample = join(ROOT, "tests", "contract", "layout-literals.test.ts");
    // This file names them in comments and in LITERALS: the scan sees LITERALS only.
    const lines = codeStrings(sample)
      .filter((s) => hits(s.text).length > 0)
      .map((s) => s.line);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l < 25)).toBe(true);
  });
});
