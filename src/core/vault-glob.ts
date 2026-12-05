/**
 * Vault spec lot D (§6.1) — the path patterns of the vault rules.
 *
 * A small in-house engine (no glob dependency):
 *   - `*`  matches any run of characters inside ONE segment (no `/`);
 *   - `**` matches zero or more whole segments; it must be a segment of
 *          its own (`Sources/**`, or first in a pattern such as `**` + `/rules.md`), never `a**b`;
 *   - `?`  matches exactly one character other than `/`;
 *   - every other character matches itself, case-sensitively.
 * A pattern ending with `/` names a folder: `Captain/` is `Captain/**`.
 *
 * Patterns and paths are compared after the zone normalisation
 * (`normalizeZonePath`, src/core/vault-zones.ts): Unicode NFC, runs of
 * slashes collapsed, no leading slash; `.`/`..`/empty segments, a
 * backslash, a NUL byte or a %-escape make a pattern invalid — refused
 * when the rule is saved, never "fixed" into another pattern.
 *
 * Matching is linear-ish (segment wildcards use the classic two-pointer
 * algorithm, `**` a memoised walk over segments): no backtracking regex,
 * so a hostile pattern cannot stall a request.
 *
 * Pure module.
 */
import { normalizeZonePath, VaultZonePathError } from "./vault-zones";

/** Longest pattern accepted (characters, after normalisation). */
export const VAULT_GLOB_MAX = 300;
/** Most segments in a pattern. */
const MAX_SEGMENTS = 40;

export class VaultGlobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultGlobError";
  }
}

export interface VaultGlob {
  /** The pattern as stored (normalised; a folder keeps its trailing slash). */
  pattern: string;
  /** Whether a (normalised) vault path matches. */
  matches(path: string): boolean;
  /**
   * Whether some path under `folder` (normalised, trailing slash; "" for the
   * root) could match. Conservative: true when unsure.
   */
  mayMatchUnder(folder: string): boolean;
}

/**
 * Normalise a pattern, or throw a `VaultGlobError` saying why it is refused.
 */
export function normalizeVaultGlob(pattern: string): string {
  if (typeof pattern !== "string") throw new VaultGlobError("A pattern must be a string.");
  const trimmed = pattern.trim();
  if (trimmed === "") throw new VaultGlobError("A pattern cannot be empty.");
  let n: string;
  try {
    n = normalizeZonePath(trimmed);
  } catch (err) {
    if (err instanceof VaultZonePathError) throw new VaultGlobError(err.message);
    throw err;
  }
  if (n === "") throw new VaultGlobError("A pattern cannot be empty.");
  if (n.length > VAULT_GLOB_MAX) {
    throw new VaultGlobError(`A pattern is at most ${VAULT_GLOB_MAX} characters.`);
  }
  if (/[\r\n\t]/.test(n)) throw new VaultGlobError("A pattern is one line.");
  const segs = segmentsOf(n);
  if (segs.length > MAX_SEGMENTS) {
    throw new VaultGlobError(`A pattern has at most ${MAX_SEGMENTS} folders.`);
  }
  for (const s of segs) {
    if (s.includes("**") && s !== "**") {
      throw new VaultGlobError(
        `"**" must be a whole segment (as in "Sources/**"), not part of "${s}".`
      );
    }
  }
  return n;
}

/** The segments a pattern matches, a trailing `/` read as `/**`. */
function segmentsOf(pattern: string): string[] {
  const folder = pattern.endsWith("/");
  const body = folder ? pattern.slice(0, -1) : pattern;
  const segs = body.split("/");
  if (folder) segs.push("**");
  return segs;
}

/** `*` and `?` inside one segment (no `/` on either side). Two-pointer wildcard match. */
export function matchSegment(pattern: string, text: string): boolean {
  const p = [...pattern];
  const t = [...text];
  let pi = 0;
  let ti = 0;
  let star = -1;
  let mark = 0;
  while (ti < t.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === t[ti])) {
      pi++;
      ti++;
    } else if (pi < p.length && p[pi] === "*") {
      star = pi++;
      mark = ti;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++mark;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

function matchSegments(pat: readonly string[], segs: readonly string[]): boolean {
  const memo = new Map<number, boolean>();
  const walk = (pi: number, si: number): boolean => {
    const key = pi * (segs.length + 1) + si;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let out: boolean;
    if (pi === pat.length) out = si === segs.length;
    else if (pat[pi] === "**") {
      // Zero segments, or one more and stay on `**`.
      out = walk(pi + 1, si) || (si < segs.length && walk(pi, si + 1));
    } else {
      out = si < segs.length && matchSegment(pat[pi]!, segs[si]!) && walk(pi + 1, si + 1);
    }
    memo.set(key, out);
    return out;
  };
  return walk(0, 0);
}

/** Compile a pattern (throws `VaultGlobError` on an invalid one). */
export function compileVaultGlob(pattern: string): VaultGlob {
  const n = normalizeVaultGlob(pattern);
  const pat = segmentsOf(n);
  return {
    pattern: n,
    matches(path: string): boolean {
      let p: string;
      try {
        p = normalizeZonePath(path);
      } catch {
        // silent-swallow-ok: a path that cannot be normalised matches nothing
        // (the wrapper refuses it before the rules are read).
        return false;
      }
      if (p === "" || p.endsWith("/")) return false;
      return matchSegments(pat, p.split("/"));
    },
    mayMatchUnder(folder: string): boolean {
      const f = folder.replace(/\/+$/, "");
      const fsegs = f === "" ? [] : f.split("/");
      // Walk the folder's segments against the pattern: any `**` or a
      // wildcard prefix that may consume them keeps it possible.
      return prefixMayMatch(pat, fsegs);
    },
  };
}

/** Whether a pattern can match some path whose first segments are `prefix`. */
function prefixMayMatch(pat: readonly string[], prefix: readonly string[]): boolean {
  const walk = (pi: number, si: number): boolean => {
    if (si === prefix.length) return pi < pat.length; // something left to match below
    if (pi === pat.length) return false;
    if (pat[pi] === "**") return true;
    return matchSegment(pat[pi]!, prefix[si]!) && walk(pi + 1, si + 1);
  };
  return walk(0, 0);
}
