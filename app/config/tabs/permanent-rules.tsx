"use client";

/**
 * Lot M2 (docs/specs/mcp-first-cdc.md §5, PRM-06): About you → Permanent
 * rules. Standing instructions every AI client gets at the top of its
 * instructions (new sessions) and of my_context: the list, with who each
 * applies to, who wrote it, where it came from and how it was confirmed;
 * add, turn off or on, change the scope, remove.
 *
 * Rule text is rendered as plain text with hidden characters made visible
 * (PlainText): a rule may come from an AI client. API: /api/admin/rules.
 */
import { useCallback, useEffect, useId, useState } from "react";
import { PlainText, when } from "./proposals";

type Scope = "all" | { profiles: string[] };

interface Rule {
  id: string;
  text: string;
  scope: Scope;
  active: boolean;
  author: { label: string };
  source?: string;
  confirmedVia?: "client" | "link" | "inbox" | "dashboard";
  updatedAt: string;
}

interface RulesState {
  rules: Rule[];
  /** Lot M2 review (finding 7): the stored rules could not be read cleanly. */
  warning?: string;
  damaged?: boolean;
  profiles: { id: string; name: string }[];
  limits: { maxChars: number; maxActive: number; blockChars: number };
}

const API = "/api/admin/rules";

const VIA: Record<NonNullable<Rule["confirmedVia"]>, string> = {
  client: "confirmed by you in the AI client",
  link: "confirmed by you through a link",
  inbox: "accepted by you in the Inbox",
  dashboard: "written here",
};

const BTN =
  "inline-flex items-center justify-center min-h-9 px-3 py-1.5 text-[13px] font-semibold rounded-md border border-control bg-bg text-text hover:bg-bg-soft disabled:opacity-50";

function scopeLabel(scope: Scope, profiles: RulesState["profiles"]): string {
  if (scope === "all") return "Every AI client";
  const names = scope.profiles.map((id) => profiles.find((p) => p.id === id)?.name ?? id);
  return `Profile${names.length === 1 ? "" : "s"}: ${names.join(", ")}`;
}

function ScopePicker({
  value,
  onChange,
  profiles,
  disabled,
  label,
}: {
  value: Scope;
  onChange: (s: Scope) => void;
  profiles: RulesState["profiles"];
  disabled?: boolean;
  label: string;
}) {
  const chosen = value === "all" ? [] : value.profiles;
  return (
    <fieldset className="min-w-0 space-y-1" disabled={disabled}>
      <legend className="text-xs font-medium text-text-dim">{label}</legend>
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" checked={value === "all"} onChange={() => onChange("all")} />
        Every AI client
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          checked={value !== "all"}
          onChange={() =>
            onChange({ profiles: chosen.length ? chosen : profiles[0] ? [profiles[0].id] : [] })
          }
          disabled={profiles.length === 0}
        />
        Some profiles
      </label>
      {value !== "all" && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 pl-6">
          {profiles.map((p) => (
            <label key={p.id} className="flex items-center gap-1.5 text-sm break-words">
              <input
                type="checkbox"
                checked={chosen.includes(p.id)}
                onChange={(e) => {
                  const next = e.target.checked
                    ? [...chosen, p.id]
                    : chosen.filter((x) => x !== p.id);
                  onChange({ profiles: next });
                }}
              />
              {p.name}
            </label>
          ))}
        </div>
      )}
    </fieldset>
  );
}

export function PermanentRulesSection() {
  const base = useId();
  const [data, setData] = useState<RulesState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [scope, setScope] = useState<Scope>("all");

  const apply = useCallback(async (res: Response, done?: string) => {
    const body = (await res.json().catch(() => null)) as
      | (RulesState & { ok?: boolean; message?: string })
      | null;
    if (!res.ok || !body?.ok) {
      setError(body?.message ?? `Failed (HTTP ${res.status}).`);
      return false;
    }
    setData(body);
    setError(null);
    if (done) setStatus(done);
    return true;
  }, []);

  useEffect(() => {
    // fire-and-forget OK: errors are shown in the section.
    void (async () => {
      try {
        await apply(await fetch(API, { credentials: "same-origin" }));
      } catch {
        setError("Could not load the permanent rules.");
      }
    })();
  }, [apply]);

  const send = async (method: string, payload: unknown, done: string, query = "") => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await fetch(`${API}${query}`, {
        method,
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      });
      return await apply(res, done);
    } catch {
      setError("Network error: nothing was saved.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    const ok = await send(
      "POST",
      { text, scope },
      "Rule added. AI clients get it in their next session."
    );
    if (ok) {
      setText("");
      setScope("all");
    }
  };

  const activeCount = data?.rules.filter((r) => r.active).length ?? 0;

  return (
    <section
      aria-labelledby={`${base}-title`}
      className="space-y-4 border-t border-border pt-6 mt-2 min-w-0"
      data-testid="permanent-rules"
    >
      <div>
        <h3 id={`${base}-title`} className="text-base font-semibold">
          Permanent rules
        </h3>
        <p className="text-sm text-text-dim mt-1">
          Standing instructions for every task, like “Never use the em dash character.” Every AI
          client gets them first, at the start of each new session and in About you. One line each,
          at most {data?.limits.maxChars ?? 200} characters, no links;{" "}
          {data?.limits.maxActive ?? 10} active rules at most for a client. An AI client can add one
          only once you confirm it.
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
      {!data ? (
        !error && <p className="text-sm text-text-muted">Loading…</p>
      ) : (
        <>
          {data.warning && (
            <div
              className="rounded-lg border border-orange/40 bg-orange-bg p-3 space-y-2"
              role="alert"
              data-testid="permanent-rules-damaged"
            >
              <p className="text-sm text-text break-words">
                Permanent rules could not be read: the stored list is damaged. AI clients get only
                the rules below, and no rule can be changed until you repair it. Repairing keeps the
                rules below and drops what could not be read.
              </p>
              <button
                type="button"
                className={BTN}
                disabled={busy}
                onClick={() =>
                  // fire-and-forget OK: send() reports its own errors in the section
                  void send("POST", { repair: true }, "Permanent rules repaired.")
                }
              >
                Repair the list
              </button>
            </div>
          )}
          {data.rules.length === 0 ? (
            <p className="text-sm text-text-muted">No permanent rules yet.</p>
          ) : (
            <ul className="space-y-3" aria-label="Permanent rules">
              {data.rules.map((r) => (
                <li
                  key={r.id}
                  className={`rounded-lg border border-border bg-bg p-3 min-w-0 space-y-2 ${r.active ? "" : "opacity-70"}`}
                  data-testid="permanent-rule"
                >
                  <p className="text-sm text-text break-words whitespace-pre-wrap">
                    <PlainText text={r.text} />
                  </p>
                  <p className="text-xs text-text-muted break-words">
                    {r.active ? "On" : "Off"} · {scopeLabel(r.scope, data.profiles)} · by{" "}
                    <PlainText text={r.author.label} />
                    {r.confirmedVia ? `, ${VIA[r.confirmedVia]}` : ""} · {when(r.updatedAt)}
                  </p>
                  {r.source && (
                    <p className="text-xs text-text-dim break-words">
                      <span className="font-medium">Source (claimed by the AI client): </span>
                      <PlainText text={r.source} />
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={BTN}
                      disabled={busy}
                      onClick={() =>
                        // fire-and-forget OK: send() reports its own errors in the section
                        void send(
                          "PATCH",
                          { id: r.id, active: !r.active },
                          r.active ? "Rule turned off." : "Rule turned on."
                        )
                      }
                    >
                      {r.active ? "Turn off" : "Turn on"}
                    </button>
                    {r.scope !== "all" && (
                      <button
                        type="button"
                        className={BTN}
                        disabled={busy}
                        onClick={() =>
                          // fire-and-forget OK: send() reports its own errors in the section
                          void send(
                            "PATCH",
                            { id: r.id, scope: "all" },
                            "Rule now applies to every AI client."
                          )
                        }
                      >
                        Apply to every client
                      </button>
                    )}
                    <button
                      type="button"
                      className={BTN}
                      disabled={busy}
                      onClick={() =>
                        // fire-and-forget OK: send() reports its own errors in the section
                        void send(
                          "DELETE",
                          undefined,
                          "Rule removed.",
                          `?id=${encodeURIComponent(r.id)}`
                        )
                      }
                    >
                      Remove
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-text-muted">
            {activeCount} active rule{activeCount === 1 ? "" : "s"}.
          </p>
          <div className="space-y-2 rounded-lg border border-border p-3 min-w-0">
            <label htmlFor={`${base}-text`} className="text-sm font-medium block">
              New rule
            </label>
            <input
              id={`${base}-text`}
              type="text"
              value={text}
              maxLength={data.limits.maxChars}
              onChange={(e) => setText(e.target.value)}
              placeholder="Never use the em dash character."
              className="w-full min-w-0 bg-bg-muted border border-border rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
            />
            <p className="text-xs text-text-muted">
              {text.length} / {data.limits.maxChars}
            </p>
            <ScopePicker
              value={scope}
              onChange={setScope}
              profiles={data.profiles}
              disabled={busy}
              label="Applies to"
            />
            <button
              type="button"
              onClick={() => void add()}
              disabled={busy || !text.trim() || (scope !== "all" && scope.profiles.length === 0)}
              className="bg-accent text-white text-sm font-medium px-4 py-2 rounded-md hover:bg-accent/90 disabled:opacity-60"
            >
              {busy ? "Saving…" : "Add rule"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
