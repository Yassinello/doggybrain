"use client";

/**
 * Vault spec lot A (WRT-01, WRT-06): Memory → Storage → Writes — how AI
 * clients write the vault.
 *
 * - Protect unread notes (on by default): a client that rewrites, deletes
 *   or replaces a note it has not read at its current version is refused,
 *   with the note's current content.
 * - Commit author (GitHub): each AI client (default of every instance) or
 *   the token owner (as before). A public repository gets a warning next to
 *   the switch: the clients' names are published with each commit.
 *
 * API: /api/admin/vault/writes.
 */

import { useCallback, useEffect, useId, useState } from "react";

const API = "/api/admin/vault/writes";

interface WritesState {
  ok: boolean;
  settings: { commitAuthor: "client" | "owner"; protectUnread: boolean; updatedAt: string | null };
  storage: "kv" | "github" | "drive";
  public: boolean | null;
  warning: string | null;
}

async function call(body?: unknown): Promise<WritesState> {
  const res = await fetch(
    API,
    body === undefined
      ? { credentials: "same-origin" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          credentials: "same-origin",
        }
  );
  const data = (await res.json().catch(() => null)) as (WritesState & { message?: string }) | null;
  if (!res.ok || !data?.ok || !data.settings) {
    throw new Error(data?.message ?? `Could not load the write settings (${res.status}).`);
  }
  return data;
}

export function VaultWritesSection() {
  const base = useId();
  const [state, setState] = useState<WritesState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await call());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the write settings.");
    }
  }, []);

  useEffect(() => {
    // fire-and-forget OK: errors are shown in the section.
    void load();
  }, [load]);

  const save = async (next: Partial<WritesState["settings"]>) => {
    setBusy(true);
    setError(null);
    try {
      setState(await call(next));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby={`${base}-title`}
      className="rounded-lg border border-border p-4 space-y-4"
      data-testid="memory-writes"
    >
      <div>
        <h2 id={`${base}-title`} className="text-base font-semibold">
          Writes
        </h2>
        <p className="text-sm text-text-dim">
          How your AI clients change your notes, whichever storage is in use.
        </p>
      </div>
      {error && (
        <p className="text-xs text-red" role="alert">
          {error}
        </p>
      )}
      {!state ? (
        !error && <p className="text-sm text-text-muted">Loading…</p>
      ) : (
        <>
          <div className="space-y-1">
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={state.settings.protectUnread}
                disabled={busy}
                onChange={(e) => void save({ protectUnread: e.target.checked })}
                data-testid="writes-protect-unread"
              />
              <span>
                <span className="font-medium">Protect unread notes</span>
                <span className="block text-xs text-text-dim">
                  An AI client that rewrites or deletes a note it has not read in its current
                  version is stopped once and shown the current note, so it cannot erase what
                  another client, an app or you wrote meanwhile. Recommended.
                </span>
              </span>
            </label>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Commit author (GitHub)</legend>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name={`${base}-author`}
                className="mt-1"
                checked={state.settings.commitAuthor === "client"}
                disabled={busy}
                onChange={() => void save({ commitAuthor: "client" })}
                data-testid="writes-author-client"
              />
              <span>
                Each AI client
                <span className="block text-xs text-text-dim">
                  The history says who changed what: “Claude via Doggybrain”, “Claude: vault_write
                  Projects/plan.md”.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name={`${base}-author`}
                className="mt-1"
                checked={state.settings.commitAuthor === "owner"}
                disabled={busy}
                onChange={() => void save({ commitAuthor: "owner" })}
                data-testid="writes-author-owner"
              />
              <span>
                The token owner
                <span className="block text-xs text-text-dim">
                  Every commit is yours, as before; no client name in the history.
                </span>
              </span>
            </label>
            {state.warning && (
              <p
                className="text-xs text-orange-dark"
                role="status"
                data-testid="writes-public-warning"
              >
                {state.warning}
              </p>
            )}
            {state.storage !== "github" && (
              <p className="text-xs text-text-muted">
                Your notes are not on GitHub: the recent changes still name the AI client that wrote
                each note.
              </p>
            )}
          </fieldset>
        </>
      )}
    </section>
  );
}
