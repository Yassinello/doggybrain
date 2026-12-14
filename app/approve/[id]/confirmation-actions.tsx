"use client";

/**
 * MCP-01 path 2 — the batch view of a confirmation request: every item in
 * full, as plain text (hidden characters made visible), one checkbox per
 * item (all checked), one gesture for the whole batch. Built for a phone
 * (390 px): one column, wrapping text, buttons stacked.
 */
import { useState } from "react";
import { BUTTON } from "../../components/buttons";
import { PlainText } from "../../config/tabs/proposals";

export interface ConfirmationItemView {
  title: string;
  text: string;
}

type UiState =
  | { kind: "idle" }
  | { kind: "sending"; decision: "confirm" | "decline" }
  | { kind: "done"; lines: string[]; declined: boolean }
  | { kind: "error"; message: string };

const ERRORS: Record<string, string> = {
  not_found: "This request no longer exists.",
  expired: "This request expired: nothing was applied.",
  already_decided: "This request was already decided.",
  digest_mismatch: "This request changed since the page was loaded: nothing was applied.",
  bad_signature: "The link is invalid.",
  busy: "This request is being decided right now. Reload in a moment.",
};

export function ConfirmationActions({
  id,
  sig,
  tenant,
  digest,
  items,
  hoursLeft,
}: {
  id: string;
  sig: string;
  tenant: string | null;
  digest: string;
  items: ConfirmationItemView[];
  hoursLeft: number;
}) {
  const [checked, setChecked] = useState<boolean[]>(() => items.map(() => true));
  const [state, setState] = useState<UiState>({ kind: "idle" });
  const count = checked.filter(Boolean).length;

  async function send(decision: "confirm" | "decline") {
    setState({ kind: "sending", decision });
    try {
      const res = await fetch(`/api/approvals/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision,
          sig,
          tenant,
          digest,
          selected: checked.flatMap((on, i) => (on ? [i] : [])),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        status?: string;
        results?: { title: string; message: string }[];
      };
      if (res.ok && data.ok) {
        setState({
          kind: "done",
          declined: data.status === "declined",
          lines: (data.results ?? []).map((r) => `${r.title}: ${r.message}`),
        });
      } else {
        setState({
          kind: "error",
          message: ERRORS[data.error ?? ""] ?? `Request failed (${res.status}).`,
        });
      }
    } catch {
      setState({ kind: "error", message: "Network error — try again." });
    }
  }

  const busy = state.kind === "sending";
  const done = state.kind === "done";
  return (
    <>
      <ol className="px-4 md:px-10 flex flex-col gap-4" aria-label="Items to confirm">
        {items.map((item, i) => (
          <li
            key={i}
            className="rounded-lg border border-border p-3 md:p-4 min-w-0"
            data-testid="confirmation-item"
          >
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 shrink-0"
                checked={checked[i] === true}
                disabled={busy || done}
                onChange={(e) =>
                  setChecked((prev) => prev.map((v, j) => (j === i ? e.target.checked : v)))
                }
                aria-label={`Apply item ${i + 1}`}
              />
              <span className="text-sm font-semibold break-words min-w-0">
                {i + 1}. <PlainText text={item.title} />
              </span>
            </label>
            {item.text ? (
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[12px] rounded-md border border-border bg-bg-muted p-3 max-h-[60vh] overflow-auto">
                <PlainText text={item.text} />
              </pre>
            ) : null}
          </li>
        ))}
      </ol>
      {done ? (
        <footer
          role="status"
          className={`px-6 md:px-10 py-5 border-t border-border mt-8 ${
            state.declined ? "bg-red-bg" : "bg-green-bg"
          }`}
        >
          <p className={`text-sm font-medium ${state.declined ? "text-red" : "text-green"}`}>
            {state.declined
              ? "Declined — nothing was written."
              : "Done. You can go back to your conversation."}
          </p>
          {state.lines.length > 0 ? (
            <ul className="mt-2 text-sm text-text-dim list-disc pl-5 break-words">
              {state.lines.map((l, i) => (
                <li key={i}>
                  <PlainText text={l} />
                </li>
              ))}
            </ul>
          ) : null}
        </footer>
      ) : (
        <footer className="px-6 md:px-10 py-5 border-t border-border mt-8 flex flex-col-reverse sm:flex-row sm:items-center gap-3">
          <p className="text-xs text-text-muted sm:mr-auto">
            Expires in {hoursLeft} h · applied once
          </p>
          {state.kind === "error" ? (
            <p role="alert" className="text-xs text-red">
              {state.message}
            </p>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void send("decline")}
            className={BUTTON.secondary}
          >
            {busy && state.decision === "decline" ? "Declining…" : "Decline all"}
          </button>
          <button
            type="button"
            disabled={busy || count === 0}
            onClick={() => void send("confirm")}
            className={BUTTON.primary}
          >
            {busy && state.decision === "confirm"
              ? "Applying…"
              : `Approve the ${count} checked item${count === 1 ? "" : "s"}`}
          </button>
        </footer>
      )}
    </>
  );
}
