"use client";

import { useState } from "react";
import { BUTTON } from "../../components/buttons";
import { DeviceInstallSnippet } from "../../config/tabs/device-install-snippet";

/** PAR-02: the new client's key, as the approve route answers it once. */
interface CreatedClient {
  token: string;
  client_id: string;
  label: string;
}

type Status = "pending" | "approved";
type UiState =
  | { kind: "idle" }
  | { kind: "sending"; decision: "approve" | "reject" }
  | { kind: "done"; status: "approved" | "applied" | "rejected"; client?: CreatedClient }
  | { kind: "error"; message: string };

const ERRORS: Record<string, string> = {
  not_found: "This approval no longer exists (expired or already refused).",
  already_consumed: "This action was already executed.",
  bad_signature: "The approval link is invalid.",
};

/** Wording per kind of action: an outgoing message, or a settings change (kebab_config). */
const COPY = {
  send: {
    approve: "Approve and allow sending",
    rejected: "Refused — nothing will be sent.",
  },
  config: {
    approve: "Approve and apply",
    rejected: "Refused — nothing changed.",
  },
  client: {
    approve: "Create this client",
    rejected: "Refused — no client was created.",
  },
} as const;

export function ApprovalActions({
  id,
  sig,
  tenant,
  status,
  minutesLeft,
  kind = "send",
}: {
  id: string;
  sig: string;
  tenant: string | null;
  status: Status;
  minutesLeft: number;
  kind?: "send" | "config" | "client";
}) {
  const copy = COPY[kind];
  const [state, setState] = useState<UiState>(
    status === "approved" ? { kind: "done", status: "approved" } : { kind: "idle" }
  );

  async function send(decision: "approve" | "reject") {
    setState({ kind: "sending", decision });
    try {
      const res = await fetch(`/api/approvals/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, sig, tenant }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        status?: string;
        message?: string;
        client?: CreatedClient;
      };
      if (res.ok && data.ok) {
        const done =
          decision === "reject" ? "rejected" : data.status === "applied" ? "applied" : "approved";
        setState({
          kind: "done",
          status: done,
          ...(data.client && typeof data.client.token === "string" ? { client: data.client } : {}),
        });
      } else if (data.error === "apply_failed") {
        setState({
          kind: "error",
          message: `Not applied: ${data.message ?? "the change is no longer valid."} Nothing changed.`,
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

  if (state.kind === "done" && state.client) {
    return <NewClientKey client={state.client} />;
  }

  if (state.kind === "done") {
    const ok = state.status !== "rejected";
    return (
      <footer
        role="status"
        className={`px-6 md:px-10 py-5 border-t border-border mt-8 md:rounded-b-2xl ${
          ok ? "bg-green-bg" : "bg-red-bg"
        }`}
      >
        <p className={`text-sm font-medium ${ok ? "text-green" : "text-red"}`}>
          {state.status === "applied"
            ? "Applied. You can go back to your conversation."
            : state.status === "approved"
              ? "Approved."
              : copy.rejected}
        </p>
        {state.status === "approved" ? (
          <p className="text-sm text-text-dim mt-1">
            Go back to your conversation and tell the assistant it is approved. It can send this
            exact action once, within {minutesLeft} min.
          </p>
        ) : null}
      </footer>
    );
  }

  const busy = state.kind === "sending";
  return (
    <footer className="px-6 md:px-10 py-5 border-t border-border mt-8 flex flex-col-reverse sm:flex-row sm:items-center gap-3">
      <p className="text-xs text-text-muted sm:mr-auto">
        Expires in {minutesLeft} min · single use
      </p>
      {state.kind === "error" ? <p className="text-xs text-red">{state.message}</p> : null}
      <button
        type="button"
        disabled={busy}
        onClick={() => send("reject")}
        className={BUTTON.secondary}
      >
        {busy && state.decision === "reject" ? "Refusing…" : "Refuse"}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => send("approve")}
        className={BUTTON.primary}
      >
        {busy && state.decision === "approve" ? "Approving…" : copy.approve}
      </button>
    </footer>
  );
}

/**
 * PAR-02 (vault spec CLT-02): the key of the client just created, shown
 * once, here only — never to the AI client that asked. Leaving the page
 * loses it; the owner can rotate it in AI clients.
 */
function NewClientKey({ client }: { client: CreatedClient }) {
  const [copied, setCopied] = useState(false);
  const [snippet, setSnippet] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(client.token);
      setCopied(true);
    } catch {
      // silent-swallow-ok: the key stays selectable on the page.
    }
  };
  return (
    <footer role="status" className="px-6 md:px-10 py-5 border-t border-border mt-8 bg-green-bg">
      <p className="text-sm font-medium text-green">
        Created: {client.label}. Copy its key now: it is shown only once, here.
      </p>
      <p className="text-sm text-text-dim mt-1">
        Paste it in the new AI client&apos;s settings, never in a conversation. The AI client that
        asked does not get it.
      </p>
      <code className="mt-3 block break-all rounded-lg border border-border bg-bg-muted p-3 font-mono text-[13px]">
        {client.token}
      </code>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" onClick={copy} className={BUTTON.primary}>
          {copied ? "Copied" : "Copy the key"}
        </button>
        <button type="button" onClick={() => setSnippet(true)} className={BUTTON.secondary}>
          Show the install snippet
        </button>
      </div>
      {snippet ? (
        <DeviceInstallSnippet
          label={client.label}
          token={client.token}
          baseUrl={window.location.origin}
          onClose={() => setSnippet(false)}
        />
      ) : null}
    </footer>
  );
}
