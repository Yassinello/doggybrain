"use client";

/**
 * Vault spec lot D (RUL-01, RUL-05, RUL-06): Memory → Rules — the
 * instance's vault path rules. They apply to every AI client (the main key
 * included); a profile can add its own, stricter ones (Profiles → Accounts
 * & data). The dashboard itself is not subject to them.
 *
 * API: /api/admin/vault/rules.
 */

import { useCallback, useEffect, useId, useState } from "react";
import type { VaultRule } from "@/core/vault-rules";
import {
  cleanRules,
  postRules,
  RULES_API,
  VaultRulesEditor,
  VaultRulesTester,
} from "./vault-rules-editor";

interface RulesState {
  ok: boolean;
  rules: VaultRule[];
  updatedAt: string | null;
  warnings: string[];
}

export function VaultRulesSection() {
  const base = useId();
  const [saved, setSaved] = useState<RulesState | null>(null);
  const [draft, setDraft] = useState<VaultRule[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(RULES_API, { credentials: "same-origin" });
      const data = (await res.json().catch(() => null)) as
        | (RulesState & { message?: string })
        | null;
      if (!res.ok || !data?.ok) throw new Error(data?.message ?? "Could not load the rules.");
      setSaved(data);
      setDraft(data.rules);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the rules.");
    }
  }, []);

  useEffect(() => {
    // fire-and-forget OK: errors are shown in the section.
    void load();
  }, [load]);

  const dirty = saved !== null && JSON.stringify(cleanRules(draft)) !== JSON.stringify(saved.rules);

  const save = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const next = await postRules<RulesState>({ rules: cleanRules(draft) });
      setSaved(next);
      setDraft(next.rules);
      setStatus("Rules saved. They apply from the next call of each AI client.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the rules.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby={`${base}-title`}
      className="rounded-lg border border-border p-4 space-y-4"
      data-testid="memory-rules"
    >
      <div>
        <h2 id={`${base}-title`} className="text-base font-semibold">
          Rules
        </h2>
        <p className="text-sm text-text-dim">
          Protect parts of your notes from every AI client, the main key included: read only, create
          only (sources you never want rewritten), append only (a journal), or each change with your
          approval. A profile can add stricter rules of its own in Profiles → Accounts &amp; data.
          You can still change everything from this dashboard.
        </p>
      </div>
      {error && (
        <p className="text-xs text-red" role="alert">
          {error}
        </p>
      )}
      {status && (
        <p className="text-xs text-green" role="status">
          {status}
        </p>
      )}
      {!saved ? (
        !error && <p className="text-sm text-text-muted">Loading…</p>
      ) : (
        <>
          <VaultRulesEditor
            rules={draft}
            onChange={setDraft}
            disabled={busy}
            label="Rules of the instance"
          />
          {saved.warnings.length > 0 && (
            <ul className="space-y-1" data-testid="memory-rules-warnings">
              {saved.warnings.map((w) => (
                <li key={w} className="text-xs text-orange-dark">
                  {w}
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void save()}
              disabled={busy || !dirty}
              className="bg-accent text-white text-sm font-medium px-4 py-2 rounded-md hover:bg-accent/90 disabled:opacity-60"
              data-testid="memory-rules-save"
            >
              {busy ? "Saving…" : "Save rules"}
            </button>
            {dirty && (
              <button
                type="button"
                onClick={() => setDraft(saved.rules)}
                disabled={busy}
                className="text-sm px-3 py-2 rounded-md border border-border text-text-dim hover:bg-bg-muted"
              >
                Undo changes
              </button>
            )}
          </div>
          <VaultRulesTester rules={draft} />
        </>
      )}
    </section>
  );
}
