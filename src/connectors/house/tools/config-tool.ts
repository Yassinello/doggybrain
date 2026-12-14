import { z } from "zod";
import type { ToolResult } from "@/core/types";
import { getCallerMeta } from "@/core/token-scope";
import { getCurrentTenantId } from "@/core/request-context";
import { getInstanceConfigAsync } from "@/core/config";
import { getMainKey, listDevices, mainKeyRow, type DeviceRow } from "@/core/devices";
import { listBrainProfiles, MODE_LABELS, type BrainProfile } from "@/core/brain-profiles";
import { readWeekUsage, recentWeeks, usageCountersEnabled, usageSegment } from "@/core/usage";
import { listProfiles } from "@/core/profiles";
import { governingVaultKv, readInstanceVaultRules } from "@/core/vault-rules-store";
import type { VaultRule } from "@/core/vault-rules";
import { getDisabledTools } from "@/core/tool-toggles";
import {
  APPROVAL_TTL_SECONDS,
  buildApprovalUrl,
  createPreview,
  getPreview,
  isApprovalId,
} from "@/core/approvals";
import {
  CONFIG_TOOL,
  PENDING_CLIENT_PROPOSALS_MAX,
  RIGHTS_PROPOSAL_TTL_SECONDS,
  pendingClientProposals,
  rememberClientProposal,
  type ValidatedChange,
  PROPOSAL_CAP,
  PROPOSAL_WINDOW_SECONDS,
  listConnectorStatuses,
  proposalSummary,
  readProposalOutcome,
  takeProposalSlot,
  validateConfigChange,
  type ProposerScope,
} from "@/core/config-proposals";
import { toMsg } from "@/core/error-utils";
import { requestConfirmation } from "@/core/confirmations";
import type { GateArgs } from "@/core/approval-gate";
import { dashboardLink } from "@/connectors/context/tools/setup";
import { callerView } from "./house-tools";

/**
 * `kebab_config` — the owner's settings, readable and changeable from the
 * conversation within the trust model: the tool only reads, or stores a
 * proposal; the change is applied when the owner confirms it in the
 * browser (src/core/config-proposals.ts). Never returns a token, secret or
 * credential value.
 */

export const NOT_OFFERED =
  "Not available here, only in the dashboard: the approval mode, the admin key, tokens and connector credentials, deleting AI clients, and the approval history. A new AI client can be proposed (client): its key is shown only to the owner, in the browser.";

export const kebabConfigSchema = {
  action: z
    .enum(["get", "propose", "status"])
    .describe(
      "get: the current settings. propose: prepare ONE change (instance, device or tool) and get a confirmation link. status: what happened to a proposal (preview_id)."
    ),
  instance: z
    .object({
      displayName: z.string().max(200).optional(),
      timezone: z.string().max(100).optional().describe('IANA time zone, e.g. "Europe/Paris".'),
      locale: z.string().max(35).optional().describe('e.g. "en-US", "fr-FR".'),
    })
    .optional()
    .describe("propose: instance settings to change."),
  device: z
    .object({
      id: z.string().max(64).describe('Client id from action "get".'),
      // AGT-10: "assist" (Asks first client) is deliberately absent — it
      // is never proposable from a conversation, only set in the dashboard.
      access: z.enum(["read", "memory", "full"]).optional(),
      // PAR-03 (lot M4): revises PRF-07.
      profile: z
        .string()
        .max(64)
        .optional()
        .describe(
          'The id of the profile the client moves to (action "get" lists them). On its own.'
        ),
      tools: z
        .object({
          add: z.array(z.string().max(100)).max(50).optional(),
          remove: z.array(z.string().max(100)).max(50).optional(),
        })
        .optional()
        .describe(
          "Tools to add to or remove from what this client may use. On its own. For a client on a profile, the change is made on the profile (every client of it)."
        ),
      label: z.string().max(200).optional().describe("New name of the client."),
    })
    .optional()
    .describe(
      "propose: one AI client's settings to change. Removing tools, a weaker mode or a narrower profile is a restriction, confirmed in the conversation when the client can; anything that may give more is confirmed in the browser only."
    ),
  client: z
    .object({
      name: z.string().max(200).describe("The new client's name (unique, at most 40 characters)."),
      profile_id: z.string().max(64).describe('The profile it uses (action "get" lists them).'),
    })
    .optional()
    .describe(
      "propose: a new AI client (Acts directly callers only). The owner confirms in the browser, where its key is shown once; you never get the key."
    ),
  source: z
    .string()
    .max(500)
    .optional()
    .describe("propose: why, as you would tell the owner (shown with a restriction to confirm)."),
  tool: z
    .object({
      name: z.string().max(100),
      enabled: z.boolean(),
    })
    .optional()
    .describe("propose: turn one tool on or off."),
  preview_id: z.string().max(64).optional().describe("status: the id returned by propose."),
};

type Args = {
  action: "get" | "propose" | "status";
  client?: { name: string; profile_id: string } | undefined;
  source?: string | undefined;
  instance?:
    | {
        displayName?: string | undefined;
        timezone?: string | undefined;
        locale?: string | undefined;
      }
    | undefined;
  device?:
    | {
        id: string;
        access?: "read" | "memory" | "full" | undefined;
        profile?: string | undefined;
        tools?: { add?: string[] | undefined; remove?: string[] | undefined } | undefined;
        label?: string | undefined;
      }
    | undefined;
  tool?: { name: string; enabled: boolean } | undefined;
  preview_id?: string | undefined;
};

function json(data: Record<string, unknown>, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Restricted callers (read / memory / assist access, or a connector scope)
 * only see their own client. AGT-10: an `assist` caller cannot propose any
 * change to a client or a tool (validateConfigChange refuses it).
 */
function proposerScope(): ProposerScope {
  const view = callerView();
  const meta = getCallerMeta();
  return {
    selfId: meta?.tokenId ?? null,
    restricted: !view.full,
    access: meta?.access,
    profileId: meta?.profileId ?? null,
  };
}

type ProfileRef = { id: string; name: string };

function clientRow(
  d: DeviceRow,
  selfId: string | null,
  profiles: ReadonlyMap<string, ProfileRef>,
  mainKey: MainKeyUsage | null
) {
  const profile = d.profileId ? (profiles.get(d.profileId) ?? null) : null;
  const isMain = mainKey !== null && d.tokenId === mainKey.tokenId;
  return {
    id: d.tokenId,
    // The main key without a name of its own is named as the dashboard names it.
    label: isMain && (!d.label || d.label === "unnamed") ? "Main key" : d.label,
    ...(isMain ? { kind: "main-key" } : {}),
    access: d.access ?? "full",
    // FIX-03: the Profiles v3 profile the client uses (null = its own settings).
    profile_id: d.profileId ?? null,
    profile_name: profile?.name ?? null,
    // The legacy named profile is an instructions document (core/profiles.ts).
    instructions: d.profile ?? "default",
    last_seen: d.lastSeenAt,
    ...(isMain ? { calls_this_week: mainKey.thisWeek, calls_last_week: mainKey.lastWeek } : {}),
    ...(d.tokenId === selfId ? { this_client: true } : {}),
  };
}

interface MainKeyUsage {
  tokenId: string;
  thisWeek: number | null;
  lastWeek: number | null;
}

/**
 * FIX-03: calls made with the main key this ISO week and the previous one,
 * from the weekly `usage:` counters (keyed by the client's label, else its
 * token id). `null` when the counters are off.
 */
async function mainKeyCalls(row: DeviceRow): Promise<Omit<MainKeyUsage, "tokenId">> {
  if (!usageCountersEnabled()) return { thisWeek: null, lastWeek: null };
  const names = new Set([usageSegment(row.tokenId)]);
  if (row.label) names.add(usageSegment(row.label));
  const count = async (week: string): Promise<number | null> => {
    try {
      const w = await readWeekUsage(week, Number.MAX_SAFE_INTEGER);
      return w.clients.filter((c) => names.has(c.name)).reduce((n, c) => n + c.count, 0);
    } catch {
      return null;
    }
  };
  const [thisWeek, lastWeek] = recentWeeks(2);
  return { thisWeek: await count(thisWeek!), lastWeek: await count(lastWeek!) };
}

/** The main key's row: the listed one, or built for the bootstrap token. */
async function withMainKey(
  rows: DeviceRow[]
): Promise<{ rows: DeviceRow[]; main: MainKeyUsage | null }> {
  const main = await getMainKey().catch(() => null);
  if (!main) return { rows, main: null };
  let row = rows.find((r) => r.tokenId === main.tokenId);
  if (!row) {
    const built = await mainKeyRow(main, rows).catch(() => null);
    if (!built || built.label.includes("(revoked")) return { rows, main: null };
    const { source: _source, ...plain } = built;
    row = plain;
    rows = [plain, ...rows];
  }
  return { rows, main: { tokenId: main.tokenId, ...(await mainKeyCalls(row)) } };
}

/** RUL-07: how `get` explains the rules it lists. */
export const VAULT_RULES_INFO =
  "Vault path rules, read only: set by the owner in the dashboard (Memory → Rules for the instance, Profiles → Accounts & data for a profile), never proposed from a conversation. Within a list the first matching rule decides; between the instance and a profile both apply, per operation: a change is made only if every level allows it (read-only refuses everything; approval asks the owner; create-only and append-only still apply once approved). hide_work_folder: that Asks first profile's work folder is hidden from the other clients' searches and listings, readable by explicit path.";

function shownRules(rules: readonly VaultRule[]) {
  return rules.map((r, i) => ({
    rule: i + 1,
    match: r.match,
    mode: r.mode,
    ...(r.note ? { note: r.note } : {}),
  }));
}

async function handleGet(): Promise<ToolResult> {
  const scope = proposerScope();
  const rootOnly = getCurrentTenantId() === null;
  const [cfg, devices, disabled, connectors, instructions, brainProfiles, vaultRules] =
    await Promise.all([
      getInstanceConfigAsync(getCurrentTenantId()),
      rootOnly ? listDevices().catch(() => [] as DeviceRow[]) : Promise.resolve([] as DeviceRow[]),
      getDisabledTools(),
      listConnectorStatuses().catch(() => []),
      listProfiles().catch(() => []),
      listBrainProfiles().catch(() => [] as BrainProfile[]),
      // RUL-07: the instance's path rules, read only (proposing them is not offered).
      governingVaultKv()
        .then((kv) => readInstanceVaultRules(kv))
        .then((r) => r.rules)
        .catch(() => [] as VaultRule[]),
    ]);
  const usable = devices.filter(
    (d) => d.label !== "corrupt entry" && !d.label.includes("(revoked")
  );
  const { rows, main } = rootOnly
    ? await withMainKey(usable)
    : { rows: usable, main: null as MainKeyUsage | null };
  const visible = scope.restricted ? rows.filter((d) => d.tokenId === scope.selfId) : rows;
  const byId = new Map(brainProfiles.map((p) => [p.id, { id: p.id, name: p.name }]));
  // A restricted caller only sees its own client, so only that client's profile.
  const shownProfiles = scope.restricted
    ? brainProfiles.filter((p) => visible.some((d) => d.profileId === p.id))
    : brainProfiles;
  return json({
    instance: {
      displayName: cfg.displayName,
      timezone: cfg.timezone,
      locale: cfg.locale,
    },
    clients: visible.map((d) => clientRow(d, scope.selfId, byId, main)),
    clients_shown: scope.restricted ? "this client only" : "all",
    profiles: shownProfiles.map((p) => ({
      id: p.id,
      name: p.name,
      mode: p.mode,
      mode_label: MODE_LABELS[p.mode],
      clients: visible.filter((d) => d.profileId === p.id).map((d) => d.tokenId),
      // RUL-07: only when set, so a profile without them reads as before.
      ...(p.vaultRules?.length ? { vault_rules: shownRules(p.vaultRules) } : {}),
      // Security review (lot D): the hidden folder's paths only for that profile's own clients.
      ...(p.hideWorkFolder
        ? {
            hide_work_folder: true,
            ...(getCallerMeta()?.profileId === p.id ? { work_folder: p.vaultWrite ?? [] } : {}),
          }
        : {}),
    })),
    ...(vaultRules.length > 0 ? { vault_rules: shownRules(vaultRules) } : {}),
    ...(vaultRules.length > 0 || shownProfiles.some((p) => p.vaultRules?.length || p.hideWorkFolder)
      ? { vault_rules_info: VAULT_RULES_INFO }
      : {}),
    instructions: instructions.map((p) => p.name),
    disabled_tools: [...disabled].sort(),
    connectors: connectors.map((c) => ({
      id: c.id,
      label: c.label,
      status: c.status === "needs_setup" ? "needs setup" : c.status,
      ...(c.status === "needs_setup"
        ? { setup_link: dashboardLink("connectors", { connector: c.id }) }
        : {}),
    })),
    how_to_change:
      'Call kebab_config with action "propose" and ONE of: instance {displayName?, timezone?, locale?}, device {id, access?, label?} or {id, profile} or {id, tools: {add?, remove?}}, tool {name, enabled}, client {name, profile_id}. A restriction of a client (weaker mode, narrower profile, fewer tools) is confirmed in the conversation when your client can ask; every other change in the browser.',
    connector_setup:
      "Connector credentials are entered only in the dashboard: give the owner the setup_link, never ask for a password, token or key in the conversation.",
    not_offered: NOT_OFFERED,
  });
}

async function handlePropose(args: Args): Promise<ToolResult> {
  const change = args.instance
    ? { instance: args.instance }
    : args.device
      ? { device: args.device }
      : args.tool
        ? { tool: args.tool }
        : args.client
          ? { client: { name: args.client.name, profileId: args.client.profile_id } }
          : null;
  const given = [args.instance, args.device, args.tool, args.client].filter(Boolean).length;
  if (!change || given !== 1) {
    return json(
      {
        changed: false,
        error: "Propose exactly one change at a time: instance, device or tool.",
        not_offered: NOT_OFFERED,
      },
      true
    );
  }
  const v = await validateConfigChange(change, proposerScope());
  if (!v.ok) return json({ changed: false, error: v.error }, true);
  // Lot M4 (§2.1): a provable restriction of a client is B1.
  if (v.value.tightening) {
    return requestRightsConfirmation(CONFIG_TOOL, args, v.value, args.source);
  }
  return proposeInBrowser(v.value, { client: "client" in change });
}

/**
 * Lot M4, B1: a provable restriction, confirmed in the AI client when it
 * can ask (never for Asks first, which cannot propose rights), else through
 * the confirmation link (src/core/confirmations.ts).
 */
export async function requestRightsConfirmation(
  tool: string,
  args: Record<string, unknown>,
  v: ValidatedChange,
  source: string | undefined
): Promise<ToolResult> {
  return requestConfirmation({
    tool,
    args: args as GateArgs,
    items: [{ kind: "config", change: v.change }],
    shown: [
      { title: v.target, text: v.lines.map((l) => `${l.field}: ${l.from} → ${l.to}`).join("\n") },
    ],
    source: source?.trim() || "the conversation",
    rightsTightening: true,
  });
}

/**
 * B2: store the change as a preview, applied when the owner confirms it in
 * the browser (`/approve/<id>`, admin session). Never in the AI client.
 */
export async function proposeInBrowser(
  v: ValidatedChange,
  opts: { client?: boolean } = {}
): Promise<ToolResult> {
  // Lot M4: every new kind of change (profile, tools, client, vault rules) lives 24 hours.
  const fresh = v.why !== undefined || v.write !== undefined;
  const ttl = fresh ? RIGHTS_PROPOSAL_TTL_SECONDS : APPROVAL_TTL_SECONDS;
  let url: string;
  let previewId: string;
  let expiresAt: number;
  try {
    // CLT-04: at most two client proposals waiting at once.
    if (opts.client && (await pendingClientProposals()) >= PENDING_CLIENT_PROPOSALS_MAX) {
      return json(
        {
          changed: false,
          error: `${PENDING_CLIENT_PROPOSALS_MAX} new AI clients already wait for the owner's confirmation. Ask them to confirm or refuse those first.`,
        },
        true
      );
    }
    if (!(await takeProposalSlot())) {
      return json(
        {
          changed: false,
          error: `Too many proposals: at most ${PROPOSAL_CAP} every ${PROPOSAL_WINDOW_SECONDS / 60} minutes. Wait, or make the change in the dashboard.`,
        },
        true
      );
    }
    const meta = getCallerMeta();
    const by = meta?.deviceId ?? meta?.tokenId ?? null;
    const rec = await createPreview({
      tool: CONFIG_TOOL,
      summary: proposalSummary(v),
      // `by` (lot M4): the proposing client, for the Activity of the decision.
      payload: { change: v.change, ...(fresh && by ? { by } : {}) },
      requestedBy: meta?.label ?? meta?.tokenId ?? null,
      ...(fresh ? { ttlSeconds: ttl } : {}),
    });
    if (opts.client) await rememberClientProposal(rec.id);
    url = await buildApprovalUrl(rec.id);
    previewId = rec.id;
    expiresAt = rec.expiresAt;
  } catch (err) {
    return json(
      {
        changed: false,
        error: `Could not create the confirmation link (${toMsg(err)}). Make the change in the dashboard instead.`,
      },
      true
    );
  }
  const lasts = ttl >= 3600 ? `${ttl / 3600} hours` : `${ttl / 60} minutes`;
  return json({
    changed: false,
    confirmation_required: true,
    target: v.target,
    changes: v.lines,
    ...(v.why?.length ? { confirmed_in_browser_because: v.why } : {}),
    preview_id: previewId,
    confirmation_url: url,
    expires_at: new Date(expiresAt).toISOString(),
    next_step:
      `Nothing has changed yet. Give the owner this link: ${url} . They check the change and confirm it in their browser; it is applied right then. ` +
      (opts.client
        ? "The new client's key is shown to the owner there, once: never ask for it in the conversation. "
        : "") +
      `Do not say it is done before that. When they say they confirmed, call kebab_config with action "status" and preview_id "${previewId}". ` +
      `The link expires in ${lasts}.`,
  });
}

async function handleStatus(args: Args): Promise<ToolResult> {
  const id = args.preview_id;
  if (!isApprovalId(id)) {
    return json({ error: 'Give the preview_id returned by action "propose".' }, true);
  }
  const outcome = await readProposalOutcome(id);
  if (outcome) {
    return json({
      preview_id: id,
      status: outcome.status,
      message: outcome.message,
      // CLT-02: a created client is named, its key never returned.
      ...(outcome.client
        ? { created: true, client_id: outcome.client.client_id, label: outcome.client.label }
        : {}),
      ...(outcome.status === "failed"
        ? {
            next_step:
              "Tell the owner it was not applied and why. Propose again if it still makes sense.",
          }
        : {}),
    });
  }
  const rec = await getPreview(id);
  if (!rec || rec.tool !== CONFIG_TOOL) {
    return json({
      preview_id: id,
      status: "expired",
      message: "This proposal expired or does not exist. Nothing changed. Propose again if needed.",
    });
  }
  if (rec.status === "consumed") {
    return json({ preview_id: id, status: "applied", message: "The change was applied." });
  }
  const url = await buildApprovalUrl(rec.id);
  return json({
    preview_id: id,
    status: "pending",
    message: "Not confirmed yet: nothing has changed.",
    confirmation_url: url,
    expires_at: new Date(rec.expiresAt).toISOString(),
  });
}

export async function handleKebabConfig(args: Args): Promise<ToolResult> {
  if (args.action === "get") return handleGet();
  if (args.action === "propose") return handlePropose(args);
  return handleStatus(args);
}
