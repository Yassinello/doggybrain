/**
 * Vault spec lot D (§6.1) — the in-house glob engine of the path rules:
 * `*`, `**`, `?`, case-sensitive after NFC, invalid patterns refused at
 * save time; fuzzed against an independent reference matcher, and timed
 * on hostile patterns (no backtracking blow-up).
 */
import { describe, it, expect } from "vitest";
import {
  compileVaultGlob,
  matchSegment,
  normalizeVaultGlob,
  VaultGlobError,
  VAULT_GLOB_MAX,
} from "@/core/vault-glob";

const m = (pattern: string, path: string) => compileVaultGlob(pattern).matches(path);

describe("vault glob — matching", () => {
  it("`*` stays in one segment, `**` spans folders, `?` is one character", () => {
    expect(m("Sources/*.md", "Sources/a.md")).toBe(true);
    expect(m("Sources/*.md", "Sources/2026/a.md")).toBe(false);
    expect(m("Sources/**", "Sources/a.md")).toBe(true);
    expect(m("Sources/**", "Sources/2026/12/a.md")).toBe(true);
    expect(m("Sources/**", "Sourcesx/a.md")).toBe(false);
    expect(m("**/rules.md", "rules.md")).toBe(true);
    expect(m("**/rules.md", "Captain/rules.md")).toBe(true);
    expect(m("**/rules.md", "Captain/x/rules.md")).toBe(true);
    expect(m("**/rules.md", "Captain/rules.md.bak")).toBe(false);
    expect(m("Journal/2026-??-??.md", "Journal/2026-12-05.md")).toBe(true);
    expect(m("Journal/2026-??-??.md", "Journal/2026-1-05.md")).toBe(false);
    expect(m("a/**/b.md", "a/b.md")).toBe(true);
    expect(m("a/**/b.md", "a/x/y/b.md")).toBe(true);
    expect(m("**", "anything/at/all.md")).toBe(true);
  });

  it("a trailing slash names a folder (everything under it)", () => {
    expect(normalizeVaultGlob("Captain/")).toBe("Captain/");
    expect(m("Captain/", "Captain/journal/2026.md")).toBe(true);
    // The folder's bare name counts as the folder (as for the reservations, lot B).
    expect(m("Captain/", "Captain")).toBe(true);
    expect(m("Captain/", "Captainx/a.md")).toBe(false);
  });

  it("is case-sensitive, after Unicode NFC on both sides", () => {
    expect(m("Sources/**", "sources/a.md")).toBe(false);
    const nfd = "Résumé/**";
    expect(m(nfd, "Résumé/a.md")).toBe(true);
    expect(m("Résumé/*.md", "Résumé/a.md")).toBe(true);
  });

  it("normalises slashes like the zones, and never matches an invalid path", () => {
    expect(normalizeVaultGlob("//Sources///**")).toBe("Sources/**");
    expect(m("Sources/**", "/Sources//a.md")).toBe(true);
    expect(m("**", "../etc/passwd")).toBe(false);
    expect(m("**", "a/%2e%2e/b")).toBe(false);
    expect(m("**", "")).toBe(false);
  });

  it("mayMatchUnder: whether a rule can reach a note under a folder", () => {
    expect(compileVaultGlob("Memory/**").mayMatchUnder("Memory/")).toBe(true);
    expect(compileVaultGlob("**").mayMatchUnder("Memory/")).toBe(true);
    expect(compileVaultGlob("*/people.md").mayMatchUnder("Memory/")).toBe(true);
    expect(compileVaultGlob("Sources/**").mayMatchUnder("Memory/")).toBe(false);
    expect(compileVaultGlob("Memory").mayMatchUnder("Memory/")).toBe(false);
    expect(compileVaultGlob("Memory/a.md").mayMatchUnder("Memory/")).toBe(true);
  });
});

describe("vault glob — refused at save time", () => {
  for (const bad of [
    "",
    "   ",
    "../x",
    "a/./b",
    "a\\b",
    "a%2Fb",
    "a\u0000b",
    "Sources/a**",
    "**b/c",
    "x".repeat(VAULT_GLOB_MAX + 1),
    Array.from({ length: 41 }, () => "a").join("/"),
  ]) {
    it(`refuses ${JSON.stringify(bad.slice(0, 30))}`, () => {
      expect(() => normalizeVaultGlob(bad)).toThrow(VaultGlobError);
    });
  }
});

// ── Fuzz: against an independent reference matcher ─────────────────────

/** Reference: one regular expression per segment, `**` by plain recursion (small inputs). */
function refSegment(p: string, t: string): boolean {
  const re = new RegExp(
    "^" +
      [...p]
        .map((c) =>
          c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        )
        .join("") +
      "$",
    "u"
  );
  return re.test(t);
}
function refMatch(pat: string[], segs: string[]): boolean {
  if (pat.length === 0) return segs.length === 0;
  if (pat[0] === "**") {
    for (let k = 0; k <= segs.length; k++) if (refMatch(pat.slice(1), segs.slice(k))) return true;
    return false;
  }
  return segs.length > 0 && refSegment(pat[0]!, segs[0]!) && refMatch(pat.slice(1), segs.slice(1));
}

/** A small deterministic PRNG (mulberry32): the fuzz is reproducible. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("vault glob — fuzz", () => {
  it("agrees with the reference on 5,000 random patterns and paths", () => {
    const r = rng(0xd06b);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const alphabet = ["a", "b", "é", ".", "-"];
    const segPat = () => {
      if (r() < 0.2) return "**";
      let s = "";
      const n = 1 + Math.floor(r() * 4);
      for (let i = 0; i < n; i++) s += r() < 0.25 ? "*" : r() < 0.15 ? "?" : pick(alphabet);
      return s.replace(/\*\*+/g, "*") === "" ? "a" : s.replace(/\*\*+/g, "*");
    };
    const segPath = () => {
      let s = "";
      const n = 1 + Math.floor(r() * 3);
      for (let i = 0; i < n; i++) s += pick(alphabet);
      return s === "." || s === ".." ? "a" : s;
    };
    let checked = 0;
    for (let i = 0; i < 5000; i++) {
      const pat = Array.from({ length: 1 + Math.floor(r() * 4) }, segPat);
      const path = Array.from({ length: 1 + Math.floor(r() * 4) }, segPath);
      const ps = pat.join("/");
      if (pat.some((s) => s === "." || s === "..")) continue;
      let g;
      try {
        g = compileVaultGlob(ps);
      } catch {
        continue;
      }
      expect(g.matches(path.join("/")), `${ps} vs ${path.join("/")}`).toBe(refMatch(pat, path));
      checked++;
    }
    expect(checked).toBeGreaterThan(3000);
  });

  it("random byte strings never throw from matches(), and bad patterns throw only VaultGlobError", () => {
    const r = rng(42);
    for (let i = 0; i < 2000; i++) {
      const len = Math.floor(r() * 40);
      const s = Array.from({ length: len }, () =>
        String.fromCharCode(Math.floor(r() * 0x80) || 0x2f)
      ).join("");
      try {
        compileVaultGlob(s).matches(s);
      } catch (err) {
        expect(err).toBeInstanceOf(VaultGlobError);
      }
      expect(() => compileVaultGlob("**").matches(s)).not.toThrow();
    }
  });

  it("hostile patterns stay fast (no backtracking blow-up)", () => {
    const seg = "*a*a*a*a*a*a*a*a*a*a*a*a*b";
    const pattern = Array.from({ length: 20 }, () => "**").join("/") + "/" + seg;
    const path = Array.from({ length: 39 }, () => "a".repeat(60)).join("/");
    const t0 = performance.now();
    expect(compileVaultGlob(pattern).matches(path)).toBe(false);
    expect(matchSegment(seg, "a".repeat(5000))).toBe(false);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
