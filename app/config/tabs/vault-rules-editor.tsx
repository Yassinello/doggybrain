"use client";

/**
 * Vault spec lot D (RUL-06) — the editor of a list of vault path rules
 * (Memory → Rules for the instance, Profiles → Accounts & data for a
 * profile) and the tester: type a path, see the rule that decides and what
 * each kind of change gets.
 *
 * The list is ordered: the first rule that matches a path decides. The
 * patterns are checked by the server when the list is saved (a bad one is
 * refused, never ignored). API: /api/admin/vault/rules.
 */

import { useId, useState } from "react";
import {
  PATH_MODES,
  PATH_MODE_HINTS,
  PATH_MODE_LABELS,
  VAULT_RULES_MAX,
  VAULT_RULE_NOTE_MAX,
  vaultRuleShapeWarning,
  type PathMode,
  type VaultRule,
} from "@/core/vault-rules";

export const RULES_API = "/api/admin/vault/rules";

export async function postRules<T>(body: unknown): Promise<T> {
  const res = await fetch(RULES_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
  });
  const data = (await res.json().catch(() => null)) as
    | (T & { ok?: boolean; message?: string })
    | null;
  if (!res.ok || !data?.ok) throw new Error(data?.message ?? `Request failed (${res.status}).`);
  return data;
}

const inputClass =
  "w-full bg-bg-muted border border-border rounded-md px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent";

const smallButton =
  "text-xs px-2 py-1 rounded-md border border-border text-text-dim hover:bg-bg-muted hover:text-text disabled:opacity-50";

/** The editable rows (the empty note is dropped when saved). */
export function cleanRules(rows: readonly VaultRule[]): VaultRule[] {
  return rows.map((r) => ({
    match: r.match.trim(),
    mode: r.mode,
    ...(r.note && r.note.trim() !== "" ? { note: r.note.trim() } : {}),
  }));
}

export function VaultRulesEditor({
  rules,
  onChange,
  disabled = false,
  label,
}: {
  rules: readonly VaultRule[];
  onChange: (next: VaultRule[]) => void;
  disabled?: boolean;
  /** Accessible name of the list. */
  label: string;
}) {
  const base = useId();
  const set = (i: number, patch: Partial<VaultRule>) =>
    onChange(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i: number, by: -1 | 1) => {
    const j = i + by;
    if (j < 0 || j >= rules.length) return;
    const next = [...rules];
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange(next);
  };
  return (
    <div className="space-y-2">
      {rules.length === 0 ? (
        <p className="text-xs text-text-muted">
          No rule: AI clients write as their profile allows.
        </p>
      ) : (
        <ol aria-label={label} className="space-y-2">
          {rules.map((r, i) => (
            <li
              key={i}
              className="rounded-md border border-border p-2 space-y-2"
              data-testid="vault-rule-row"
            >
              <div className="flex flex-wrap items-end gap-2">
                <span className="text-xs text-text-muted w-5 pb-2" aria-hidden="true">
                  {i + 1}.
                </span>
                <div className="flex-1 min-w-[10rem]">
                  <label htmlFor={`${base}-m${i}`} className="block text-xs text-text-dim">
                    Rule {i + 1}: notes matching
                  </label>
                  <input
                    id={`${base}-m${i}`}
                    value={r.match}
                    disabled={disabled}
                    maxLength={300}
                    placeholder="Sources/**"
                    spellCheck={false}
                    autoCapitalize="off"
                    onChange={(e) => set(i, { match: e.target.value })}
                    className={`${inputClass} font-mono`}
                    data-testid="vault-rule-match"
                  />
                </div>
                <div className="min-w-[9rem]">
                  <label htmlFor={`${base}-o${i}`} className="block text-xs text-text-dim">
                    are
                  </label>
                  <select
                    id={`${base}-o${i}`}
                    value={r.mode}
                    disabled={disabled}
                    onChange={(e) => set(i, { mode: e.target.value as PathMode })}
                    aria-describedby={`${base}-h${i}`}
                    className={inputClass}
                    data-testid="vault-rule-mode"
                  >
                    {PATH_MODES.map((m) => (
                      <option key={m} value={m}>
                        {PATH_MODE_LABELS[m]}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <p id={`${base}-h${i}`} className="text-[11px] text-text-muted">
                {PATH_MODE_HINTS[r.mode]}
              </p>
              {vaultRuleShapeWarning(r.match) && (
                <p className="text-[11px] text-orange" data-testid="vault-rule-shape">
                  {vaultRuleShapeWarning(r.match)}
                </p>
              )}
              <div>
                <label htmlFor={`${base}-n${i}`} className="block text-xs text-text-dim">
                  Note shown to the AI client when refused (optional)
                </label>
                <input
                  id={`${base}-n${i}`}
                  value={r.note ?? ""}
                  disabled={disabled}
                  maxLength={VAULT_RULE_NOTE_MAX}
                  placeholder="Add new sources instead."
                  onChange={(e) => set(i, { note: e.target.value })}
                  className={inputClass}
                />
              </div>
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  className={smallButton}
                  disabled={disabled || i === 0}
                  onClick={() => move(i, -1)}
                  aria-label={`Move rule ${i + 1} up`}
                >
                  Up
                </button>
                <button
                  type="button"
                  className={smallButton}
                  disabled={disabled || i === rules.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label={`Move rule ${i + 1} down`}
                >
                  Down
                </button>
                <button
                  type="button"
                  className={`${smallButton} text-red`}
                  disabled={disabled}
                  onClick={() => onChange(rules.filter((_, j) => j !== i))}
                  aria-label={`Remove rule ${i + 1}`}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
      <button
        type="button"
        className={smallButton}
        disabled={disabled || rules.length >= VAULT_RULES_MAX}
        onClick={() => onChange([...rules, { match: "", mode: "read-only" }])}
        data-testid="vault-rule-add"
      >
        Add a rule
      </button>
      <p className="text-[11px] text-text-muted">
        Patterns: <code>*</code> any name in one folder, <code>**</code> any number of folders,{" "}
        <code>?</code> one character; a folder ending with <code>/</code> covers everything under
        it. Case-sensitive. The first rule that matches a note decides.
      </p>
    </div>
  );
}

interface TestResult {
  path: string;
  before: string | null;
  mode: PathMode;
  rule: {
    level: "instance" | "profile";
    profileName?: string;
    index: number;
    match: string;
    mode: PathMode;
  } | null;
  operations: Record<"create" | "rewrite" | "append" | "delete" | "move", string>;
}

const OPS: Array<[keyof TestResult["operations"], string]> = [
  ["create", "Create a new note"],
  ["rewrite", "Rewrite it"],
  ["append", "Add at its end"],
  ["delete", "Delete it"],
  ["move", "Move or rename it"],
];

const OUTCOME: Record<string, string> = {
  allowed: "Allowed",
  approval: "Needs your approval",
  refused: "Refused",
};

/** The tester: evaluates the drafts on screen (nothing is saved). */
export function VaultRulesTester({
  rules,
  profileId,
  profileRules,
}: {
  /** The instance's draft (default: the saved list). */
  rules?: readonly VaultRule[];
  profileId?: string;
  profileRules?: readonly VaultRule[];
}) {
  const base = useId();
  const [path, setPath] = useState("");
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const d = await postRules<{ result: TestResult }>({
        action: "test",
        path,
        ...(rules ? { rules: cleanRules(rules) } : {}),
        ...(profileId ? { profileId } : {}),
        ...(profileRules ? { profileRules: cleanRules(profileRules) } : {}),
      });
      setResult(d.result);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : "Could not test this path.");
    } finally {
      setBusy(false);
    }
  };

  const ruleText = (r: NonNullable<TestResult["rule"]>) =>
    `Rule ${r.index} of ${r.level === "instance" ? "the instance" : `the profile “${r.profileName ?? ""}”`} (“${r.match}”, ${PATH_MODE_LABELS[r.mode]})`;

  return (
    <div className="space-y-2" data-testid="vault-rules-tester">
      <form onSubmit={(e) => void run(e)} className="flex flex-wrap gap-2 items-end">
        <div className="flex-1 min-w-[12rem]">
          <label htmlFor={`${base}-path`} className="block text-xs text-text-dim">
            Test a path
          </label>
          <input
            id={`${base}-path`}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="Sources/2026/article.md"
            spellCheck={false}
            autoCapitalize="off"
            maxLength={500}
            className={`${inputClass} font-mono`}
            data-testid="vault-rules-test-path"
          />
        </div>
        <button
          type="submit"
          disabled={busy || path.trim() === ""}
          className="bg-accent text-white text-sm font-medium px-3 py-1.5 rounded-md hover:bg-accent/90 disabled:opacity-60"
        >
          Test
        </button>
      </form>
      {error && (
        <p className="text-xs text-red" role="alert">
          {error}
        </p>
      )}
      {result && (
        <div className="rounded-md border border-border p-2 text-sm" role="status">
          <p className="break-all" data-testid="vault-rules-test-decision">
            <span className="font-mono">{result.path}</span>:{" "}
            {result.before
              ? result.before
              : result.rule
                ? `${ruleText(result.rule)} decides.`
                : "no rule matches: open."}
          </p>
          <ul className="mt-1 grid grid-cols-1 sm:grid-cols-2 gap-x-4 text-xs">
            {OPS.map(([k, label]) => (
              <li key={k} className="flex justify-between gap-2">
                <span className="text-text-dim">{label}</span>
                <span
                  className={
                    result.operations[k] === "refused"
                      ? "text-red"
                      : result.operations[k] === "approval"
                        ? "text-orange-dark"
                        : "text-green"
                  }
                >
                  {OUTCOME[result.operations[k]] ?? result.operations[k]}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
