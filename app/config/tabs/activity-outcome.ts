/**
 * Activity tab (UX audit 2026-11, U3–U5) — how an audit event of an
 * assistant reads to the owner. Pure, client-safe.
 *
 *   - U5: the outcome says what really happened. A call that only created
 *     a brain proposal is "Proposed" (nothing was written), one that
 *     prepared an outgoing action is "Waiting for you" while the preview
 *     waits (then Approved / Sent / Refused / Expired), a refusal is
 *     "Refused". Events stored before the `proposed` outcome existed
 *     (they say `executed`) are recognised by the proposal event the same
 *     device recorded during the call.
 *   - U4: a proposal or preview id links to its Inbox item.
 *   - The bookkeeping events a tool call already explains (the proposal
 *     `created` / the preview `created` of that call) are folded into it.
 */

export interface ActivityEvent {
  id: string;
  deviceId: string;
  at: string;
  kind: "tool_call" | "approval" | "proposal" | "egress" | "confirmation";
  tool?: string;
  effect?: string;
  outcome: string;
  target?: string;
  reason?: string;
  /** AI clients (2026-11): the calling client's name, when known. */
  client?: string;
  durationMs?: number;
  /** The call failed or was refused. */
  error?: boolean;
  /** approval: where the owner decided, when not in the Inbox ("in client"). */
  channel?: string;
}

export type OutcomeTone = "ok" | "wait" | "warn" | "off";

export interface ActivityRow {
  event: ActivityEvent;
  label: string;
  tone: OutcomeTone;
  /** The Inbox item this event is about. */
  link: { href: string; id: string } | null;
  /** The target without the linked id (e.g. "profile:default"). */
  rest: string | null;
}

/** Tools that, for an Asks first client, only create a proposal. */
const PROPOSING_TOOLS = new Set([
  "my_context_update",
  "skill_propose",
  "memory_remember",
  "skill_save",
  "skill_delete",
  "skill_restore",
  "rule_add",
  "rule_remove",
  "rule_update",
]);

/** A legacy call and its proposal event are recorded within this window. */
const SAME_CALL_MS = 10_000;

const PROPOSAL_RE = /\b(prp_[0-9a-f]{16})\b/;
const PREVIEW_RE = /\bpreview:([a-f0-9]{32})\b/;

export function proposalIdIn(target: string | undefined): string | null {
  return (target && PROPOSAL_RE.exec(target)?.[1]) || null;
}

export function previewIdIn(target: string | undefined): string | null {
  return (target && PREVIEW_RE.exec(target)?.[1]) || null;
}

/** `prp_c93ad04bff7fb2dc` → `prp_c93a…b2dc` (full value in a title). */
export function truncateMiddle(s: string, max = 13): string {
  if (s.length <= max) return s;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.6);
  return `${s.slice(0, head)}…${s.slice(s.length - (keep - head))}`;
}

export type PreviewStatus = "pending" | "approved" | "consumed" | "rejected" | "expired";

const PREVIEW_LABEL: Record<PreviewStatus, [string, OutcomeTone]> = {
  pending: ["Waiting for you", "wait"],
  approved: ["Approved", "ok"],
  consumed: ["Sent", "ok"],
  rejected: ["Refused", "off"],
  expired: ["Expired", "off"],
};

/** MCP-01: the outcomes of a confirmation request and of its items. */
const CONFIRMATION_LABEL: Record<string, [string, OutcomeTone]> = {
  created: ["Waiting for you", "wait"],
  confirmed: ["Confirmed", "ok"],
  declined: ["Declined", "off"],
  expired: ["Expired", "off"],
  applied: ["Done", "ok"],
  conflict: ["Conflict", "warn"],
};

/** MCP-01: what an applied item did (its audit `reason`), as the end of a sentence. */
const CONFIRMATION_PHRASES: Record<string, string> = {
  skill_saved: "saved a skill",
  skill_deleted: "moved a skill to the trash",
  skill_restored: "restored a skill",
  proposal_decided: "decided a proposal",
  template_installed: "installed a skill template",
  rule_added: "added a permanent rule",
  rule_removed: "removed a permanent rule",
  rule_updated: "changed a permanent rule",
};

/** MCP-01: how a confirmation was given (`channel`). */
const CONFIRMED_VIA: Record<string, string> = {
  client: " (you confirmed in the AI client)",
  link: " (you confirmed in the browser)",
  setting: " (saved without asking, per the profile)",
  template: " (a Doggybrain template)",
};

const DECISION_LABEL: Record<string, string> = {
  accepted: "Accepted",
  accepted_edited: "Accepted with edits",
  rejected: "Refused",
};

/** The owner-facing outcome of one event. */
export function outcomeLabel(
  ev: Pick<ActivityEvent, "kind" | "outcome" | "reason">,
  previewStatus?: PreviewStatus
): { label: string; tone: OutcomeTone } {
  const o = ev.outcome;
  if (o === "refused") return { label: "Refused", tone: "warn" };
  if (o === "failed") return { label: "Failed", tone: "warn" };
  if (ev.kind === "tool_call") {
    if (o === "proposed") return { label: "Proposed", tone: "wait" };
    if (o === "approval_requested") {
      const [label, tone] = PREVIEW_LABEL[previewStatus ?? "pending"];
      return { label, tone };
    }
    if (o === "started") return { label: "Started", tone: "off" };
    if (o === "executed") return { label: "Done", tone: "ok" };
    // Lot B: one operation of a batch that ran.
    if (o === "batch_op") return { label: "Done", tone: "ok" };
  }
  if (ev.kind === "approval") {
    if (o === "created") {
      const [label, tone] = PREVIEW_LABEL[previewStatus ?? "pending"];
      return { label, tone };
    }
    if (o === "consumed") return { label: "Sent", tone: "ok" };
    if (o === "approved" || o === "rejected" || o === "expired") {
      const [label, tone] = PREVIEW_LABEL[o];
      return { label, tone };
    }
  }
  if (ev.kind === "proposal") {
    if (o === "created") return { label: "Proposed", tone: "wait" };
    if (o === "decided") {
      return { label: DECISION_LABEL[ev.reason ?? ""] ?? "Decided", tone: "ok" };
    }
    if (o === "conflict") return { label: "Conflict", tone: "warn" };
  }
  if (ev.kind === "egress" && o === "reached") return { label: "Reached", tone: "ok" };
  // MCP-01: a confirmation request and the items it applied.
  if (ev.kind === "confirmation") {
    const label = CONFIRMATION_LABEL[o];
    if (label) return { label: label[0], tone: label[1] };
  }
  return { label: o, tone: "off" };
}

function inboxLink(id: string): { href: string; id: string } {
  return { href: `/config?tab=inbox&item=${encodeURIComponent(id)}`, id };
}

function restOf(target: string | undefined, id: string | null): string | null {
  if (!target) return null;
  if (!id) return target;
  const rest = target.replace(`preview:${id}`, "").replace(id, "").replace(/\s+/g, " ").trim();
  return rest || null;
}

/**
 * The rows of an activity list (events newest first, as the audit route
 * returns them): outcome, link and folded bookkeeping events.
 */
export function activityRows(
  events: readonly ActivityEvent[],
  previewStatus: (id: string) => PreviewStatus | undefined = () => undefined
): ActivityRow[] {
  const hidden = new Set<string>();
  const proposalOfCall = new Map<string, string>();

  // A proposal `created` event folded into the call that made it.
  for (const ev of events) {
    if (ev.kind !== "proposal" || ev.outcome !== "created") continue;
    const pid = proposalIdIn(ev.target);
    if (!pid) continue;
    const t = Date.parse(ev.at);
    const call = events.find(
      (c) =>
        c.kind === "tool_call" &&
        c.deviceId === ev.deviceId &&
        !proposalOfCall.has(c.id) &&
        (proposalIdIn(c.target) === pid ||
          (c.outcome === "executed" &&
            PROPOSING_TOOLS.has(c.tool ?? "") &&
            Math.abs(Date.parse(c.at) - t) <= SAME_CALL_MS))
    );
    if (call) {
      proposalOfCall.set(call.id, pid);
      hidden.add(ev.id);
    }
  }
  // A preview `created` event folded into the call that asked for it.
  for (const ev of events) {
    if (ev.kind !== "approval" || ev.outcome !== "created") continue;
    const id = previewIdIn(ev.target);
    if (!id) continue;
    const asked = events.some(
      (c) =>
        c.kind === "tool_call" &&
        c.outcome === "approval_requested" &&
        c.deviceId === ev.deviceId &&
        previewIdIn(c.target) === id
    );
    if (asked) hidden.add(ev.id);
  }

  const out: ActivityRow[] = [];
  for (const ev of events) {
    if (hidden.has(ev.id)) continue;
    const pid = proposalOfCall.get(ev.id) ?? proposalIdIn(ev.target);
    const vid = pid ? null : previewIdIn(ev.target);
    const base =
      proposalOfCall.has(ev.id) && ev.outcome === "executed"
        ? { label: "Proposed", tone: "wait" as const }
        : outcomeLabel(ev, vid ? previewStatus(vid) : undefined);
    const id = pid ?? vid;
    out.push({
      event: ev,
      label: base.label,
      tone: base.tone,
      link: id ? inboxLink(id) : null,
      rest: restOf(ev.target, id),
    });
  }
  return out;
}

// ── AI clients (2026-11): one journal in plain language ──────────────

/** What a tool did, as the end of a sentence: [when it ran, when it only proposed]. */
const TOOL_PHRASES: Record<string, [string, string?]> = {
  my_context: ["read your profile"],
  my_context_update: ["updated your profile", "proposed a profile change"],
  memory_remember: ["saved a fact", "proposed a fact"],
  memory_recall: ["looked up your facts"],
  memory_forget: ["forgot a fact"],
  skill_propose: ["saved a skill", "proposed a skill"],
  skills_list: ["listed your skills"],
  skill_load: ["loaded a skill"],
  skill_read_file: ["read a skill file"],
  skill_templates_list: ["browsed the skill templates"],
  skill_template_install: ["installed a skill template"],
  skill_save: ["saved a skill", "proposed a skill"],
  skill_delete: ["deleted a skill", "proposed to delete a skill"],
  skill_restore: ["restored a skill", "proposed to restore a skill"],
  rule_list: ["read your permanent rules"],
  rule_add: ["added a permanent rule", "proposed a permanent rule"],
  rule_remove: ["removed a permanent rule", "proposed to remove a permanent rule"],
  rule_update: ["changed a permanent rule", "proposed a permanent rule change"],
  skills_gallery: ["browsed the skills gallery"],
  brain_proposals: ["checked its proposals"],
  brain_proposals_decide: ["decided proposals"],
  kebab_setup: ["ran the Doggybrain setup"],
  kebab_status: ["checked Doggybrain"],
  kebab_config: ["opened the Doggybrain settings"],
  kebab_weekly_recap: ["read the weekly recap"],
  vault_read: ["read a note"],
  vault_batch_read: ["read notes"],
  vault_search: ["searched your notes"],
  vault_list: ["browsed your notes"],
  vault_recent: ["browsed your notes"],
  vault_stats: ["browsed your notes"],
  vault_backlinks: ["browsed your notes"],
  vault_due: ["checked what is due"],
  vault_write: ["wrote a note"],
  vault_append: ["added to a note"],
  vault_delete: ["deleted a note"],
  vault_move: ["moved a note"],
  vault_batch_write: ["changed several notes at once"],
  save_article: ["saved an article"],
  gmail_inbox: ["read your email"],
  gmail_read: ["read your email"],
  gmail_search: ["searched your email"],
  gmail_attachment: ["opened an attachment"],
  gmail_send: ["sent an email"],
  gmail_reply: ["replied to an email"],
  gmail_draft: ["drafted an email"],
  gmail_trash: ["trashed an email"],
  gmail_label: ["labelled an email"],
  calendar_events: ["read your calendar"],
  calendar_find_free: ["looked for free time"],
  calendar_create: ["added a calendar event"],
  calendar_update: ["changed a calendar event"],
  calendar_delete: ["deleted a calendar event"],
  calendar_rsvp: ["answered an invitation"],
  contacts_search: ["searched your contacts"],
  drive_search: ["searched your Drive"],
  drive_read: ["read a Drive file"],
  slack_send: ["sent a Slack message"],
  slack_send_dm: ["sent a Slack message"],
};

/** Lot B: one operation of a `vault_batch_write` (its audit reason). */
const BATCH_OP_PHRASES: Record<string, string> = {
  write: "wrote a note",
  append: "added to a note",
  move: "moved a note",
  delete: "deleted a note",
};

const SENDS_RE = /_(send|reply|send_message|send_connection|send_inmail|create_post|comment_post)$/;

/** "read your profile", "sent an email", else a sentence built on the tool's name. */
export function toolPhrase(tool: string | undefined, proposed = false): string {
  if (!tool) return proposed ? "proposed a change" : "used a tool";
  const p = TOOL_PHRASES[tool];
  if (p) return proposed ? (p[1] ?? `proposed a change (${tool})`) : p[0];
  if (proposed) return `proposed a change (${tool})`;
  if (/^slack_/.test(tool)) return "read Slack";
  if (/^(web_|extract_links$|read_paywalled)/.test(tool)) return "browsed the web";
  if (SENDS_RE.test(tool)) return `sent a message (${tool})`;
  return `used ${tool}`;
}

/**
 * One event as a sentence: "Claude Desktop read your profile", "Captain
 * proposed a fact", "You approved a request from Captain". `label` is the
 * outcome label of the row (activityRows), which knows the folded state.
 */
export function describeEvent(ev: ActivityEvent, actor: string, label?: string): string {
  const o = ev.outcome;
  if (ev.kind === "tool_call") {
    const tool = ev.tool ?? "a tool";
    if (o === "refused") return `${actor} was not allowed to use ${tool}`;
    if (o === "failed") return `${actor} tried to use ${tool}, which failed`;
    if (o === "approval_requested") return `${actor} asked your approval to use ${tool}`;
    if (o === "started") return `${actor} started ${tool}`;
    if (o === "batch_op")
      return `${actor} ${BATCH_OP_PHRASES[ev.reason ?? ""] ?? "changed a note"} (in a batch)`;
    if (o === "proposed" || label === "Proposed") return `${actor} ${toolPhrase(ev.tool, true)}`;
    return `${actor} ${toolPhrase(ev.tool)}`;
  }
  if (ev.kind === "approval") {
    const where = ev.channel === "in client" ? " in the AI client" : "";
    if (o === "approved") return `You approved a request from ${actor}${where}`;
    if (o === "rejected") return `You rejected a request from ${actor}${where}`;
    if (o === "consumed") return `${actor} sent what you approved`;
    if (o === "expired") return `A request from ${actor} expired`;
    if (o === "refused") return `A request from ${actor} was refused`;
    return `${actor} asked for your approval`;
  }
  if (ev.kind === "proposal") {
    if (o === "decided") {
      const how = ev.reason === "rejected" ? "rejected" : "accepted";
      return `You ${how} a proposal from ${actor}`;
    }
    if (o === "conflict") return `A proposal from ${actor} conflicts with a newer change`;
    if (o === "refused") return `A proposal from ${actor} was refused`;
    return `${actor} proposed a change`;
  }
  if (ev.kind === "egress") return `${actor} reached ${ev.target ?? "a web host"}`;
  if (ev.kind === "confirmation") {
    const via = CONFIRMED_VIA[ev.channel ?? ""] ?? "";
    if (o === "created") return `${actor} asked you to confirm a change`;
    if (o === "confirmed") return `You confirmed a change from ${actor}${via}`;
    if (o === "declined") return `You declined a change from ${actor}${via}`;
    if (o === "expired") return `A change ${actor} asked you to confirm expired`;
    if (o === "conflict") return `A change from ${actor} conflicts with a newer version`;
    if (o === "failed") return `A change from ${actor} could not be applied`;
    return `${actor} ${CONFIRMATION_PHRASES[ev.reason ?? ""] ?? "changed your brain"}${via}`;
  }
  return `${actor}: ${o}`;
}

/** Whether a row counts as an error (the "Errors only" filter). */
export function isErrorEvent(ev: Pick<ActivityEvent, "outcome" | "error">): boolean {
  return ev.error === true || ev.outcome === "failed" || ev.outcome === "refused";
}

/** The local calendar day of an event, for grouping ("2026-11-29"). */
export function dayKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "Today", "Yesterday", else the date in the owner's locale. */
export function dayLabel(key: string, now = new Date()): string {
  if (key === "unknown") return "Unknown date";
  if (key === dayKey(now.toISOString())) return "Today";
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (key === dayKey(y.toISOString())) return "Yesterday";
  const [yy, mm, dd] = key.split("-").map(Number);
  return new Date(yy!, (mm ?? 1) - 1, dd ?? 1).toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}
