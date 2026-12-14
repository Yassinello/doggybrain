/**
 * Doggybrain — settings changes proposed from the AI conversation
 * (`kebab_config`), applied only once the owner confirms them in the browser.
 *
 *   1. `kebab_config` (action "propose") validates ONE change against the
 *      current state and stores it as an approval preview (src/core/approvals.ts,
 *      tool "kebab_config"). Nothing changes; the model gets the signed link.
 *   2. The owner opens `/approve/<id>` (admin cookie session) and approves.
 *      `decideConfigProposal` consumes the preview and applies the STORED
 *      change right away, re-validating it at that moment (a client may have
 *      been deleted since, a profile removed, the value already set…).
 *   3. The outcome (applied / failed / rejected) is kept for a while so
 *      `kebab_config` action "status" can tell the model what happened.
 *
 * What can change: the instance display name, timezone and locale; one AI
 * client's mode (legacy access level) or label; one tool on or off. Never:
 * the approval mode, keys, tokens, credentials, deleting clients.
 *
 * MCP first, lot M4 (docs/specs/mcp-first-cdc.md §7): also one client's
 * profile (PAR-03, revising PRF-07) or tools, a new AI client (PAR-02, the
 * vault spec's lot E: its key exists only once the owner confirms, and is
 * shown once, in the browser) and one change to the vault path rules
 * (PAR-04). Each validated change says whether it is a provable TIGHTENING
 * (src/core/rights-changes.ts): a tightening of a client or of the rules is
 * family B1 — the caller asks the owner through a confirmation request
 * (src/core/confirmations.ts), in the AI client when it can; everything
 * else stays B2, a preview applied from `/approve/<id>` only.
 */

import { getContextKVStore, getCurrentTenantId } from "./request-context";
import { consume, decide, getApprovalMode, getPreview, type ApprovalSummary } from "./approvals";
import { getInstanceConfigAsync, saveInstanceConfig } from "./config";
import {
  createManagedDevice,
  deleteDevice,
  isAccessLevel,
  listDevices,
  setDeviceAccessLevel,
  setDeviceLabel,
  setDeviceTools,
  type AccessLevel,
  type DeviceRow,
} from "./devices";
import { getDisabledTools, setToolDisabled } from "./tool-toggles";
import { resolveRegistryAsync } from "./registry";
import { toMsg } from "./error-utils";
import { recordAuditEvent } from "./audit";
import {
  BrainProfileError,
  MODE_LABELS,
  adminTokenAssistBlocked,
  bindDeviceToProfile,
  getBrainProfile,
  previewBrainProfileUpdate,
  updateBrainProfile,
  type BrainProfile,
} from "./brain-profiles";
import {
  applyVaultRuleOp,
  cleanToolNames,
  compareRights,
  effectiveToolList,
  knownRegistryToolNames,
  profileClientLabels,
  rightsOfDevice,
  rightsOfProfile,
  vaultRulesBase,
  type VaultRuleOp,
} from "./rights-changes";
import { parseStoredVaultRules, type VaultRule } from "./vault-rules";
import { VAULT_RULES_KEY, vaultSharedWithRoot, writeInstanceVaultRules } from "./vault-rules-store";

/** Tool name the previews are created under (only it may consume them). */
export const CONFIG_TOOL = "kebab_config";

/** Link-spam guard: at most this many proposals per window, per instance. */
export const PROPOSAL_CAP = 10;
export const PROPOSAL_WINDOW_SECONDS = 15 * 60;

/** How long the outcome of a decided proposal stays readable by "status". */
const OUTCOME_TTL_SECONDS = 24 * 60 * 60;

const CAP_PREFIX = "config-proposals:cap:";
const OUTCOME_PREFIX = "config-proposals:outcome:";

// ── change shapes ────────────────────────────────────────────────────

export interface InstanceChange {
  displayName?: string | undefined;
  timezone?: string | undefined;
  locale?: string | undefined;
}

export interface DeviceChange {
  id: string;
  access?: AccessLevel | undefined;
  /** PAR-03: the id of the profile the client moves to. */
  profile?: string | undefined;
  label?: string | undefined;
  /** PAR-03: tools to add to or remove from what the client may use. */
  tools?: { add?: string[] | undefined; remove?: string[] | undefined } | undefined;
  /**
   * Set by the validation of a profile or tools change: the profile the
   * client was on (`null`: its own settings). Re-checked when the change is
   * applied: what the owner confirmed was decided against that state.
   */
  boundTo?: string | null | undefined;
}

/** PAR-02 (vault spec CLT-01): a new AI client, on an existing profile. */
export interface ClientChange {
  name: string;
  profileId: string;
}

/** PAR-04: one change to a list of vault path rules, against the list the agent read. */
export interface VaultRulesChange {
  level: "instance" | "profile";
  profileId?: string | undefined;
  /** `vaultRulesBase` of the list the change was made against. */
  base: string;
  op: VaultRuleOp;
}

export interface ToolChange {
  name: string;
  enabled: boolean;
}

export type ConfigChange =
  | { instance: InstanceChange }
  | { device: DeviceChange }
  | { tool: ToolChange }
  | { client: ClientChange }
  | { vault_rules: VaultRulesChange };

/** PAR-02: what a confirmed client creation returns to the owner's browser, once. */
export interface CreatedClient {
  token: string;
  tokenId: string;
  label: string;
  profileId: string;
}

/** What writing a change produced (only a client creation produces something). */
type WriteResult = { created?: CreatedClient };

/** One line of the readable summary: what changes, from what to what. */
export interface ChangeLine {
  field: string;
  from: string;
  to: string;
}

export interface ValidatedChange {
  /** Normalized change, only the fields that really change. */
  change: ConfigChange;
  /** What is changed: "Instance settings", `AI client "Claude"`, `Tool "x"`. */
  target: string;
  lines: ChangeLine[];
  /**
   * Lot M4: the change provably gives no more than today (family B1, may be
   * confirmed in the AI client). Absent = B2 (the browser only).
   */
  tightening?: true;
  /** Lot M4, a widening of a client: what it may get that it does not have now. */
  why?: string[];
  /** Lot M4: how the new kinds of change are written (never stored). */
  write?: () => Promise<WriteResult>;
}

export type ValidationResult = { ok: true; value: ValidatedChange } | { ok: false; error: string };

/** Who proposes the change (the MCP caller), for scoping. `null` = owner / no restriction. */
export interface ProposerScope {
  /** Device id of the caller; a restricted caller may only change its own row. */
  selfId: string | null;
  restricted: boolean;
  /**
   * AGT-10: the caller's access level. An `assist` caller (an agent running
   * without supervision) may not propose any change to a client or a tool.
   */
  access?: AccessLevel | undefined;
  /** Lot M4: the caller's profile (a restricted caller proposes rules for it only). */
  profileId?: string | null | undefined;
}

const ACCESS_WORDS: Record<AccessLevel, string> = {
  read: "Read only",
  memory: "Notes only (reads, and saves notes, facts and About you)",
  assist: "Asks first (reads freely; asks the owner before changing or sending anything)",
  full: "Acts directly (uses every tool without asking)",
};

/** AGT-10: what an `assist` caller is told when it proposes to change a client or a tool. */
export const ASSIST_NO_SELF_ELEVATION =
  "This client's profile is Asks first: it cannot propose changes to AI clients (mode, profile, name) or turn tools on or off. The owner makes these changes in the dashboard (AI clients, Profiles, Settings → Tools).";

const DISPLAY_NAME_MAX = 60;
const LABEL_MAX = 40;

function fail(error: string): ValidationResult {
  return { ok: false, error };
}

// ── validation ───────────────────────────────────────────────────────

/** IANA zone ("Europe/Paris", "America/Argentina/Buenos_Aires", "UTC"). */
export function normalizeTimezone(raw: string): string | null {
  const tz = raw.trim();
  if (!/^(?:UTC|Etc\/[A-Za-z0-9+-]+|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(tz)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** BCP 47 locale ("fr-FR", "en-US"), canonicalized. */
export function normalizeLocale(raw: string): string | null {
  const loc = raw.trim();
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(loc)) return null;
  try {
    return Intl.getCanonicalLocales(loc)[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Invisible or misleading characters a name may not hold (security review
 * of lot M4): format characters (bidi controls, zero-width), private use,
 * unassigned code points, fillers that render blank.
 */
const INVISIBLE_RE = /[\p{Cf}\p{Co}\p{Cn}\u034f\u115f\u1160\u180e\u2800\u3164\uffa0]/u;
/** Control characters, and every space but the plain one. */
const CONTROL_OR_SPACE_RE = /[\p{Cc}\u2028\u2029]|(?! )\p{Z}/u;

/** One line of plain, visible text (NFKC), or null. */
function cleanText(raw: string, max: number): string | null {
  const t = raw.normalize("NFKC").trim();
  if (!t || t.length > max || CONTROL_OR_SPACE_RE.test(t) || INVISIBLE_RE.test(t)) return null;
  return t;
}

/** How two client names are compared: NFKC, invisible characters dropped, case folded. */
function nameKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(new RegExp(INVISIBLE_RE.source, "gu"), "")
    .trim()
    .toUpperCase()
    .toLowerCase();
}

async function validateInstance(input: InstanceChange): Promise<ValidationResult> {
  const keys = (["displayName", "timezone", "locale"] as const).filter(
    (k) => input[k] !== undefined
  );
  if (keys.length === 0) {
    return fail("Say what to change: displayName, timezone and/or locale.");
  }
  const current = await getInstanceConfigAsync(getCurrentTenantId());
  const change: InstanceChange = {};
  const lines: ChangeLine[] = [];
  if (input.displayName !== undefined) {
    const v = cleanText(input.displayName, DISPLAY_NAME_MAX);
    if (!v) return fail(`The display name must be 1 to ${DISPLAY_NAME_MAX} characters, one line.`);
    if (v !== current.displayName) {
      change.displayName = v;
      lines.push({ field: "Display name", from: current.displayName, to: v });
    }
  }
  if (input.timezone !== undefined) {
    const v = normalizeTimezone(input.timezone);
    if (!v) {
      return fail(
        `"${input.timezone}" is not a valid time zone. Use an IANA name such as "Europe/Paris" or "America/New_York".`
      );
    }
    if (v !== current.timezone) {
      change.timezone = v;
      lines.push({ field: "Time zone", from: current.timezone, to: v });
    }
  }
  if (input.locale !== undefined) {
    const v = normalizeLocale(input.locale);
    if (!v) {
      return fail(
        `"${input.locale}" is not a valid locale. Use a code such as "en-US" or "fr-FR".`
      );
    }
    if (v !== current.locale) {
      change.locale = v;
      lines.push({ field: "Locale", from: current.locale, to: v });
    }
  }
  if (lines.length === 0) return fail("Nothing to change: these settings already have this value.");
  return { ok: true, value: { change: { instance: change }, target: "Instance settings", lines } };
}

function isUsableDevice(d: DeviceRow): boolean {
  return d.label !== "corrupt entry" && !d.label.includes("(revoked");
}

/** Rank of the modes a conversation may propose: read < memory < full. */
const ACCESS_RANK: Partial<Record<AccessLevel, number>> = { read: 0, memory: 1, full: 2 };

/** Lot M4: every new kind of preview lives 24 hours (spec §3.1); the older ones keep 15 minutes. */
export const RIGHTS_PROPOSAL_TTL_SECONDS = 24 * 60 * 60;

/** PAR-02 (CLT-04): a global ceiling of AI clients, and of client proposals waiting at once. */
export const CLIENTS_MAX = 50;
export const PENDING_CLIENT_PROPOSALS_MAX = 2;

function approvalModeOf(): "link" | "confirm" {
  try {
    return getApprovalMode();
  } catch {
    // silent-swallow-ok: an undetermined mode gets the restrictive answer.
    return "confirm";
  }
}

/** The stored state a profile or tools change was decided on must still be the client's. */
function boundStateChanged(input: DeviceChange, device: DeviceRow): boolean {
  return input.boundTo !== undefined && (device.profileId ?? null) !== input.boundTo;
}

const BOUND_CHANGED =
  "This client's profile changed since this was proposed: nothing was applied. Propose it again.";

async function validateDevice(
  input: DeviceChange,
  scope: ProposerScope
): Promise<ValidationResult> {
  if (getCurrentTenantId() !== null) {
    return fail("AI clients of this space are managed in the dashboard (AI clients).");
  }
  const id = typeof input.id === "string" ? input.id.trim().toLowerCase() : "";
  if (
    input.access === undefined &&
    input.profile === undefined &&
    input.label === undefined &&
    input.tools === undefined
  ) {
    return fail("Say what to change for this client: its mode (access) and/or its name (label).");
  }
  if (scope.restricted && id !== scope.selfId) {
    return fail(
      "This client can only propose changes to its own settings. Other clients are changed from a client in Acts directly, or in the dashboard (AI clients)."
    );
  }
  const device = (await listDevices()).find((d) => d.tokenId === id);
  if (!device || !isUsableDevice(device)) {
    return fail(
      `No AI client with id "${input.id}". Call kebab_config with action "get" to see the ids.`
    );
  }
  // PAR-03: a profile or a tools change comes alone (each is decided as a whole).
  if (input.profile !== undefined || input.tools !== undefined) {
    const others = [input.access, input.label, input.profile, input.tools].filter(
      (x) => x !== undefined
    ).length;
    if (others > 1) {
      return fail(
        "Propose a profile change, or a tools change, on its own (not with access or label)."
      );
    }
    if (boundStateChanged(input, device)) return fail(BOUND_CHANGED);
    return input.profile !== undefined
      ? validateProfileSwitch(device, input.profile)
      : validateToolsChange(device, input.tools);
  }
  const change: DeviceChange = { id };
  const lines: ChangeLine[] = [];
  if (input.access !== undefined) {
    // AGT-10: `assist` is never proposable from a conversation, whoever asks.
    if (!isAccessLevel(input.access) || input.access === "assist") {
      return fail(
        'The mode (access) must be "read" (Read only), "memory" (Notes only) or "full" (Acts directly). The Asks first mode is only set in the dashboard (Profiles).'
      );
    }
    const from = device.access ?? "full";
    if (input.access !== from) {
      change.access = input.access;
      lines.push({ field: "Mode", from: ACCESS_WORDS[from], to: ACCESS_WORDS[input.access] });
    }
  }
  if (input.access !== undefined && device.profileId) {
    return fail(
      `This client uses the profile "${device.profileId}": what it may do is set on the profile, in the dashboard (Profiles).`
    );
  }
  if (input.label !== undefined) {
    const v = cleanText(input.label, LABEL_MAX);
    if (!v) return fail(`The label must be 1 to ${LABEL_MAX} characters, one line.`);
    if (v !== device.label) {
      change.label = v;
      lines.push({ field: "Name", from: device.label, to: v });
    }
  }
  if (lines.length === 0) return fail("Nothing to change: this client already has these settings.");
  // Lot M4 (§2.1): a weaker mode, and nothing else, is a tightening (B1).
  const from = ACCESS_RANK[device.access ?? "full"];
  const to = change.access !== undefined ? ACCESS_RANK[change.access] : undefined;
  const tightening =
    change.label === undefined && from !== undefined && to !== undefined && to < from;
  return {
    ok: true,
    value: {
      change: { device: change },
      target: `AI client "${device.label}"`,
      lines,
      ...(tightening ? { tightening: true as const } : {}),
    },
  };
}

/** PAR-03: move a client to another profile (B1 only when provably narrower). */
async function validateProfileSwitch(
  device: DeviceRow,
  rawProfile: unknown
): Promise<ValidationResult> {
  const profileId = typeof rawProfile === "string" ? rawProfile.trim() : "";
  const profile = profileId ? await getBrainProfile(profileId).catch(() => null) : null;
  if (!profile) {
    return fail(
      `No profile "${String(rawProfile)}". Call kebab_config with action "get" to see the profiles.`
    );
  }
  if (device.profileId === profile.id) {
    return fail(`Nothing to change: this client already uses the profile "${profile.name}".`);
  }
  // AGT-05: a key that also opens the dashboard never gets an Asks first profile.
  if (await adminTokenAssistBlocked(profile.mode, device.tokenId)) {
    return fail(
      `"${profile.name}" asks first (Asks first), and this client's key also opens the dashboard: it could approve its own requests. The owner gives it its own connection first, in the dashboard (AI clients).`
    );
  }
  let current: BrainProfile | null = null;
  if (device.profileId) current = await getBrainProfile(device.profileId).catch(() => null);
  const cmp =
    device.profileId && !current
      ? { narrower: false, why: ["its current profile cannot be read"] }
      : await compareRights(
          current ? rightsOfProfile(current) : rightsOfDevice(device),
          rightsOfProfile(profile),
          approvalModeOf()
        );
  const fromName = current
    ? `${current.name} (${MODE_LABELS[current.mode]})`
    : device.profileId
      ? device.profileId
      : "Custom settings";
  return {
    ok: true,
    value: {
      change: {
        device: { id: device.tokenId, profile: profile.id, boundTo: device.profileId ?? null },
      },
      target: `AI client "${device.label}"`,
      lines: [
        { field: "Profile", from: fromName, to: `${profile.name} (${MODE_LABELS[profile.mode]})` },
      ],
      ...(cmp.narrower ? { tightening: true as const } : { why: cmp.why }),
      write: async () => {
        await bindDeviceToProfile(device.tokenId, profile.id);
        return {};
      },
    },
  };
}

/**
 * PAR-03: tools added to or removed from what a client may use. On its own
 * settings: its tool list. Bound to a profile: a rule of that profile
 * ("blocked" removes, "allow" adds), for every client of the profile.
 */
async function validateToolsChange(device: DeviceRow, raw: unknown): Promise<ValidationResult> {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const add = body ? cleanToolNames(body.add) : null;
  const remove = body ? cleanToolNames(body.remove) : null;
  if (!add || !remove || (add.length === 0 && remove.length === 0)) {
    return fail(
      "tools must be {add?: [tool names], remove?: [tool names]}, at most 50 names each."
    );
  }
  if (add.some((t) => remove.includes(t))) return fail("A tool cannot be both added and removed.");
  const { known, exemptTools } = await knownRegistryToolNames();
  for (const t of [...add, ...remove]) {
    if (!known.has(t))
      return fail(`No tool "${t}". Call kebab_config with action "get" to see the connectors.`);
    if (exemptTools.has(t)) {
      return fail(`"${t}" is a built-in tool every client keeps: it cannot be added or removed.`);
    }
  }
  const tightening = add.length === 0;
  const normalized: DeviceChange = {
    id: device.tokenId,
    tools: { ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) },
    boundTo: device.profileId ?? null,
  };
  const words = [
    remove.length ? `removes ${remove.join(", ")}` : "",
    add.length ? `adds ${add.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");
  if (device.profileId) {
    const profile = await getBrainProfile(device.profileId).catch(() => null);
    if (!profile)
      return fail(
        `The profile of this client cannot be read: change it in the dashboard (Profiles).`
      );
    const rules = { ...profile.rules };
    for (const t of remove) rules[t] = "blocked";
    for (const t of add) rules[t] = "allow";
    if (Object.entries(rules).every(([k, r]) => profile.rules[k] === r)) {
      return fail("Nothing to change: the profile already has these tools set this way.");
    }
    try {
      await previewBrainProfileUpdate(profile.id, { rules });
    } catch (err) {
      return fail(err instanceof BrainProfileError ? err.message : toMsg(err));
    }
    const clients = await profileClientLabels(profile.id);
    return {
      ok: true,
      value: {
        change: { device: normalized },
        target: `Profile "${profile.name}" (used by AI client "${device.label}")`,
        lines: [
          { field: "Tools", from: "as now", to: words },
          {
            field: "Applies to",
            from: "",
            to: `every client of the profile: ${clients.join(", ") || device.label}`,
          },
        ],
        ...(tightening
          ? { tightening: true as const }
          : { why: [`more tools: ${add.join(", ")}`] }),
        write: async () => {
          const fresh = await getBrainProfile(profile.id);
          if (!fresh) throw new Error("the profile is gone");
          const next = { ...fresh.rules };
          for (const t of remove) next[t] = "blocked";
          for (const t of add) next[t] = "allow";
          await updateBrainProfile(profile.id, { rules: next });
          return {};
        },
      },
    };
  }
  const { list } = await effectiveToolList(device, approvalModeOf());
  const next = [
    ...list.filter((t) => !remove.includes(t)),
    ...add.filter((t) => !list.includes(t)),
  ];
  if (next.length === list.length && next.every((t) => list.includes(t))) {
    return fail("Nothing to change: this client already has these tools set this way.");
  }
  return {
    ok: true,
    value: {
      change: { device: normalized },
      target: `AI client "${device.label}"`,
      lines: [
        { field: "Tools", from: `${list.length} tools`, to: `${next.length} tools (${words})` },
      ],
      ...(tightening ? { tightening: true as const } : { why: [`more tools: ${add.join(", ")}`] }),
      write: async () => {
        await setDeviceTools(device.tokenId, next);
        return {};
      },
    },
  };
}

/** PAR-02 (CLT-01): a new AI client on an existing profile. Always B2. */
async function validateClient(
  input: ClientChange,
  scope: ProposerScope
): Promise<ValidationResult> {
  if (getCurrentTenantId() !== null) {
    return fail("AI clients of this space are managed in the dashboard (AI clients).");
  }
  if (scope.restricted) {
    return fail(
      "Only a client in Acts directly can propose a new AI client. The owner can also add one in the dashboard (AI clients)."
    );
  }
  const name = typeof input.name === "string" ? cleanText(input.name, LABEL_MAX) : null;
  if (!name) return fail(`The name must be 1 to ${LABEL_MAX} characters, one line.`);
  const profileId = typeof input.profileId === "string" ? input.profileId.trim() : "";
  const profile = profileId ? await getBrainProfile(profileId).catch(() => null) : null;
  if (!profile) {
    return fail(
      `No profile "${String(input.profileId)}". Call kebab_config with action "get" to see the profiles.`
    );
  }
  const usable = (await listDevices()).filter(isUsableDevice);
  if (usable.some((d) => nameKey(d.label) === nameKey(name))) {
    return fail(`An AI client is already named "${name}". Choose another name.`);
  }
  if (usable.length >= CLIENTS_MAX) {
    return fail(
      `This instance already has ${CLIENTS_MAX} AI clients: remove one in the dashboard (AI clients) first.`
    );
  }
  const view = rightsOfProfile(profile);
  const { list } = await effectiveToolList(
    {
      tokenId: "new",
      label: name,
      createdAt: "",
      lastSeenAt: null,
      connectors: view.connectors,
      skillTags: view.skillTags,
      profile: null,
      access: view.mode,
      tools: view.tools,
      vaultWrite: view.vaultWrite,
      vaultRead: view.vaultRead,
    },
    approvalModeOf()
  );
  const folders = (f: readonly string[] | null, none: string) =>
    f === null ? none : f.length ? f.join(", ") : "none";
  return {
    ok: true,
    value: {
      change: { client: { name, profileId: profile.id } },
      target: `New AI client "${name}"`,
      lines: [
        { field: "Name", from: "—", to: name },
        { field: "Profile", from: "—", to: `${profile.name} (${MODE_LABELS[profile.mode]})` },
        {
          field: "Writes in",
          from: "—",
          to: folders(
            profile.vaultWrite,
            profile.mode === "assist" ? "nowhere" : "the whole vault"
          ),
        },
        { field: "Reads", from: "—", to: folders(profile.vaultRead, "the whole vault") },
        {
          field: "Tools allowed",
          from: "—",
          to: `about ${list.length}${profile.rules && Object.keys(profile.rules).length ? " (before the profile's own rules)" : ""}, plus the built-in tools`,
        },
        {
          field: "Approvals",
          from: "—",
          to: view.approvalChannel === "inbox" ? "in the Inbox" : "in the AI client, or the Inbox",
        },
        // Security review (lot M4): every right the new key gets, shown to the owner.
        {
          field: "Connectors",
          from: "—",
          to: view.connectors === null ? "all" : view.connectors.join(", ") || "none",
        },
        {
          field: "Accounts",
          from: "—",
          to:
            Object.entries(view.accounts)
              .map(([c, a]) => `${c}: ${a.join(", ") || "none"}`)
              .join("; ") || "every account of each connector",
        },
        {
          field: "Skills",
          from: "—",
          to: view.skillTags === null ? "all" : `tagged ${view.skillTags.join(", ") || "(none)"}`,
        },
        {
          field: "Daily ceilings",
          from: "—",
          to:
            Object.entries(view.budgets ?? {})
              .map(([k, n]) => `${k} ${n}`)
              .join(", ") || "none",
        },
        {
          field: "Save skills without asking",
          from: "—",
          to: view.saveSkillsDirectly ? "yes" : "no",
        },
      ],
      why: ["a new key that can reach this brain"],
      write: async () => {
        const created = await createManagedDevice({ label: name, access: profile.mode });
        try {
          await bindDeviceToProfile(created.tokenId, profile.id);
        } catch (err) {
          // No unbound key is left behind (same as the dashboard's create-key).
          await deleteDevice(created.tokenId, created.token).catch(() => undefined);
          throw err;
        }
        return {
          created: {
            token: created.token,
            tokenId: created.tokenId,
            label: name,
            profileId: profile.id,
          },
        };
      },
    },
  };
}

/** Read the current list of a level; `null` when it cannot be read (fail closed). */
async function currentVaultRules(
  input: VaultRulesChange
): Promise<{ rules: VaultRule[]; profile: BrainProfile | null } | string> {
  if (input.level === "instance") {
    const raw = await getContextKVStore().get(VAULT_RULES_KEY);
    if (!raw) return { rules: [], profile: null };
    let rules: VaultRule[] | null;
    try {
      rules = parseStoredVaultRules((JSON.parse(raw) as { rules?: unknown })?.rules);
    } catch {
      // silent-swallow-ok: an unreadable list refuses every proposal (fail closed).
      rules = null;
    }
    if (!rules) {
      return "The instance's vault rules cannot be read: the owner must save them again in the dashboard (Memory → Rules).";
    }
    return { rules, profile: null };
  }
  const id = typeof input.profileId === "string" ? input.profileId.trim() : "";
  const profile = id ? await getBrainProfile(id).catch(() => null) : null;
  if (!profile) return `No profile "${String(input.profileId)}".`;
  return { rules: profile.vaultRules ?? [], profile };
}

/** PAR-04: one change to the instance's or a profile's vault path rules. */
async function validateVaultRulesChange(
  input: VaultRulesChange,
  scope: ProposerScope
): Promise<ValidationResult> {
  if (input.level !== "instance" && input.level !== "profile") {
    return fail('level must be "instance" or "profile".');
  }
  if (input.level === "profile" && getCurrentTenantId() !== null) {
    return fail("Profiles of this space are managed in the dashboard (Profiles).");
  }
  // XMF-05: a tenant whose requests reach the root's vault never changes its rules.
  if (input.level === "instance" && (await vaultSharedWithRoot())) {
    return fail("The rules of this vault belong to its owner: change them in their dashboard.");
  }
  if (scope.restricted) {
    if (input.level === "instance") {
      return fail(
        "Only a client in Acts directly can propose a change to the instance's vault rules. This client can propose rules for its own profile."
      );
    }
    if (!scope.profileId || input.profileId !== scope.profileId) {
      return fail("This client can only propose vault rules for its own profile.");
    }
  }
  const cur = await currentVaultRules(input);
  if (typeof cur === "string") return fail(cur);
  if (typeof input.base !== "string" || input.base !== vaultRulesBase(cur.rules)) {
    return fail(
      `The rules changed since you read them (or no base was given): call vault_rules again, then propose with its base "${vaultRulesBase(cur.rules)}".`
    );
  }
  const r = applyVaultRuleOp(cur.rules, input.op);
  if (!r.ok) return fail(r.error);
  const profile = cur.profile;
  return {
    ok: true,
    value: {
      change: {
        vault_rules: {
          level: input.level,
          ...(profile ? { profileId: profile.id } : {}),
          base: input.base,
          op: r.op,
        },
      },
      target: profile
        ? `Vault rules of the profile "${profile.name}"`
        : "Vault rules of the instance",
      lines: [r.line],
      ...(r.tightening ? { tightening: true as const } : {}),
      write: async () => {
        if (profile) await updateBrainProfile(profile.id, { vaultRules: r.rules });
        else await writeInstanceVaultRules(r.rules, getContextKVStore());
        return {};
      },
    },
  };
}

/** Names of the tools of every enabled connector. */
async function knownToolNames(): Promise<Set<string>> {
  const packs = await resolveRegistryAsync();
  return new Set(
    packs.filter((p) => p.enabled).flatMap((p) => p.manifest.tools.map((t) => t.name))
  );
}

async function validateTool(input: ToolChange): Promise<ValidationResult> {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (typeof input.enabled !== "boolean") return fail("Say enabled: true or false.");
  if (name === CONFIG_TOOL) {
    return fail(
      "kebab_config itself can only be turned off in the dashboard (Settings → Tools, in developer mode)."
    );
  }
  if (!(await knownToolNames()).has(name)) {
    return fail(
      `No tool "${input.name}" among the active connectors. A connector that is not set up has no tools yet.`
    );
  }
  const disabled = (await getDisabledTools()).has(name);
  if (disabled === !input.enabled) {
    return fail(`Nothing to change: ${name} is already ${input.enabled ? "on" : "off"}.`);
  }
  return {
    ok: true,
    value: {
      change: { tool: { name, enabled: input.enabled } },
      target: `Tool "${name}"`,
      lines: [
        {
          field: "State",
          from: disabled ? "off" : "on",
          to: input.enabled ? "on" : "off",
        },
      ],
    },
  };
}

/** Validate one change against the current state. */
export async function validateConfigChange(
  change: unknown,
  scope: ProposerScope = { selfId: null, restricted: false }
): Promise<ValidationResult> {
  if (!change || typeof change !== "object") return fail("No change given.");
  const c = change as Record<string, unknown>;
  const kinds = (["instance", "device", "tool", "client", "vault_rules"] as const).filter(
    (k) => c[k] !== undefined && c[k] !== null
  );
  if (kinds.length !== 1) {
    return fail("Propose exactly one change at a time: instance, device or tool.");
  }
  const kind = kinds[0]!;
  // AGT-10 (no self-elevation): an `assist` caller cannot touch a client —
  // its own included — or a tool toggle.
  if (scope.access === "assist" && kind !== "instance") return fail(ASSIST_NO_SELF_ELEVATION);
  const body = c[kind];
  if (!body || typeof body !== "object") return fail(`"${kind}" must be an object.`);
  try {
    if (kind === "instance") return await validateInstance(body as InstanceChange);
    if (kind === "device") return await validateDevice(body as DeviceChange, scope);
    if (kind === "client") return await validateClient(body as ClientChange, scope);
    if (kind === "vault_rules") {
      return await validateVaultRulesChange(body as VaultRulesChange, scope);
    }
    return await validateTool(body as ToolChange);
  } catch (err) {
    return fail(`Could not read the current settings (${toMsg(err)}).`);
  }
}

/** Readable approval summary for the /approve page. */
export function proposalSummary(v: ValidatedChange): ApprovalSummary {
  return {
    account: null,
    recipient: v.target,
    text: v.lines.map((l) => `${l.field}: ${l.from} → ${l.to}`).join("\n"),
    details: {},
  };
}

// ── rate cap ─────────────────────────────────────────────────────────

/**
 * Take one proposal slot in the current window. `false` when the cap is
 * reached (nothing is stored then).
 */
export async function takeProposalSlot(now = Date.now()): Promise<boolean> {
  const kv = getContextKVStore();
  const windowId = Math.floor(now / (PROPOSAL_WINDOW_SECONDS * 1000));
  const key = `${CAP_PREFIX}${windowId}`;
  let count: number;
  if (typeof kv.incr === "function") {
    count = await kv.incr(key, { ttlSeconds: PROPOSAL_WINDOW_SECONDS });
  } else {
    count = (parseInt((await kv.get(key)) ?? "0", 10) || 0) + 1;
    await kv.set(key, String(count), PROPOSAL_WINDOW_SECONDS);
  }
  return count <= PROPOSAL_CAP;
}

// ── apply ────────────────────────────────────────────────────────────

/** Write a validated change. */
async function writeChange(v: ValidatedChange): Promise<WriteResult> {
  if (v.write) return v.write();
  await writeLegacyChange(v.change);
  return {};
}

async function writeLegacyChange(change: ConfigChange): Promise<void> {
  if ("instance" in change) {
    const patch: { displayName?: string; timezone?: string; locale?: string } = {};
    const i = change.instance;
    if (i.displayName !== undefined) patch.displayName = i.displayName;
    if (i.timezone !== undefined) patch.timezone = i.timezone;
    if (i.locale !== undefined) patch.locale = i.locale;
    await saveInstanceConfig(patch, getCurrentTenantId());
    return;
  }
  if ("device" in change) {
    const d = change.device;
    if (d.label !== undefined) await setDeviceLabel(d.id, d.label);
    if (d.access !== undefined) await setDeviceAccessLevel(d.id, d.access);
    return;
  }
  if ("tool" in change) await setToolDisabled(change.tool.name, !change.tool.enabled);
}

export type ApplyResult =
  | { ok: true; message: string; created?: CreatedClient }
  | { ok: false; error: string };

/**
 * Apply a stored change after re-validating it now. The owner already
 * confirmed it, so the caller scope does not apply; a change that is
 * already in place counts as applied.
 *
 * Lot M4: `tighteningOnly` (a B1 confirmation) applies the change only if
 * it is still a tightening now — the state may have changed since the
 * owner read it. A created client's key comes back in `created`, for the
 * owner's browser only: it is never in `message`.
 */
export async function applyConfigChange(
  stored: unknown,
  opts: { tighteningOnly?: boolean } = {}
): Promise<ApplyResult> {
  const v = await validateConfigChange(stored);
  if (!v.ok) {
    if (v.error.startsWith("Nothing to change")) {
      return { ok: true, message: "Already in place: nothing needed to change." };
    }
    return { ok: false, error: v.error };
  }
  if (opts.tighteningOnly && !v.value.tightening) {
    return {
      ok: false,
      error:
        "The settings changed since: this is no longer only a restriction. Nothing was applied. Propose it again.",
    };
  }
  let written: WriteResult;
  try {
    written = await writeChange(v.value);
  } catch (err) {
    return { ok: false, error: `The change could not be saved (${toMsg(err)}).` };
  }
  if (written.created) {
    const c = written.created;
    return {
      ok: true,
      message: `AI client "${c.label}" created (id ${c.tokenId}), on the profile "${c.profileId}". Its key was shown once, to the owner, in the browser.`,
      created: c,
    };
  }
  const what = v.value.lines.map((l) => `${l.field}: ${l.to}`).join(", ");
  return { ok: true, message: `${v.value.target} updated (${what}).` };
}

// ── outcome ──────────────────────────────────────────────────────────

export interface ProposalOutcome {
  status: "applied" | "failed" | "rejected";
  message: string;
  at: string;
  /** PAR-02 (CLT-02): the client a confirmed creation made — never its key. */
  client?: { client_id: string; label: string };
}

async function recordOutcome(id: string, outcome: Omit<ProposalOutcome, "at">): Promise<void> {
  const rec: ProposalOutcome = { ...outcome, at: new Date().toISOString() };
  await getContextKVStore().set(`${OUTCOME_PREFIX}${id}`, JSON.stringify(rec), OUTCOME_TTL_SECONDS);
}

export async function readProposalOutcome(id: string): Promise<ProposalOutcome | null> {
  const raw = await getContextKVStore().get(`${OUTCOME_PREFIX}${id}`);
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as ProposalOutcome;
    return o && typeof o.status === "string" ? o : null;
  } catch {
    return null;
  }
}

export type ConfigDecisionResult =
  | { ok: true; status: "applied" | "rejected"; message: string; created?: CreatedClient }
  | {
      ok: false;
      error: "not_found" | "already_consumed" | "apply_failed";
      message?: string;
    };

/**
 * The owner's decision on a kebab_config preview (called by
 * POST /api/approvals/<id>, inside the tenant the link was signed for).
 * Approve = consume once + apply the stored change now; reject = delete.
 */
export async function decideConfigProposal(
  id: string,
  decision: "approve" | "reject"
): Promise<ConfigDecisionResult> {
  const before = await getPreview(id).catch(() => null);
  const decided = await decide(id, decision);
  if (!decided.ok) {
    // A rejected marker means the record is gone, as far as the owner is concerned.
    return { ok: false, error: decided.reason === "rejected" ? "not_found" : decided.reason };
  }
  if (decision === "reject") {
    await recordOutcome(id, { status: "rejected", message: "The owner rejected this change." });
    auditDecision(id, before?.payload, "rejected");
    return { ok: true, status: "rejected", message: "Rejected. Nothing changed." };
  }
  const taken = await consume(id, CONFIG_TOOL);
  if (!taken.ok) {
    return {
      ok: false,
      error: taken.reason === "already_consumed" ? "already_consumed" : "not_found",
    };
  }
  const applied = await applyConfigChange(taken.record.payload.change);
  if (!applied.ok) {
    await recordOutcome(id, { status: "failed", message: applied.error });
    auditDecision(id, taken.record.payload, "failed");
    return { ok: false, error: "apply_failed", message: applied.error };
  }
  const created = applied.created;
  await recordOutcome(id, {
    status: "applied",
    message: applied.message,
    // CLT-02: the outcome names the client, never its key.
    ...(created ? { client: { client_id: created.tokenId, label: created.label } } : {}),
  });
  auditDecision(id, taken.record.payload, "applied", created?.tokenId);
  return {
    ok: true,
    status: "applied",
    message: applied.message,
    ...(created ? { created } : {}),
  };
}

const AUDIT_DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * XMF-06 (lot M4): the owner's decision on a proposal made by an AI client
 * that recorded itself (`by`, set since lot M4), in its Activity. Never a
 * key or a value: the kind of change, the preview id, a created client's id.
 */
function auditDecision(
  id: string,
  payload: Record<string, unknown> | undefined,
  outcome: "applied" | "rejected" | "failed",
  createdClient?: string
): void {
  const by = payload?.by;
  if (typeof by !== "string" || !AUDIT_DEVICE_RE.test(by)) return;
  const change = payload?.change;
  const kind =
    change && typeof change === "object"
      ? (Object.keys(change as Record<string, unknown>)[0] ?? "change")
      : "change";
  recordAuditEvent({
    deviceId: by,
    kind: "approval",
    tool: CONFIG_TOOL,
    outcome,
    target: createdClient ? `preview:${id} · client ${createdClient}` : `preview:${id}`,
    reason: kind === "client" ? "client_created" : `config_${kind}`,
    channel: "link",
    ...(outcome === "failed" ? { error: true } : {}),
  });
}

/** PAR-02 (CLT-04): client proposals of this namespace, to count those still waiting. */
const CLIENT_INDEX_KEY = "config-proposals:clients";

async function clientProposalIds(): Promise<string[]> {
  try {
    const raw = await getContextKVStore().get(CLIENT_INDEX_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    // silent-swallow-ok: an unreadable index counts nothing; the global cap still applies.
    return [];
  }
}

/** How many client proposals still wait for the owner. */
export async function pendingClientProposals(): Promise<number> {
  let n = 0;
  for (const id of await clientProposalIds()) {
    const rec = await getPreview(id).catch(() => null);
    if (rec && rec.status !== "consumed") n++;
  }
  return n;
}

/** Remember a client proposal (the waiting ones only are kept). */
export async function rememberClientProposal(id: string): Promise<void> {
  const keep: string[] = [];
  for (const x of await clientProposalIds()) {
    const rec = await getPreview(x).catch(() => null);
    if (rec && rec.status !== "consumed") keep.push(x);
  }
  keep.push(id);
  await getContextKVStore().set(
    CLIENT_INDEX_KEY,
    JSON.stringify(keep.slice(-20)),
    RIGHTS_PROPOSAL_TTL_SECONDS
  );
}

/** Whether a preview id belongs to a kebab_config proposal (still stored). */
export async function isConfigProposal(id: string): Promise<boolean> {
  return (await getPreview(id))?.tool === CONFIG_TOOL;
}

// ── connectors ───────────────────────────────────────────────────────

export interface ConnectorStatus {
  id: string;
  label: string;
  /** active · needs_setup (credentials missing) · off (turned off by the operator). */
  status: "active" | "needs_setup" | "off";
}

/** Status of every non-core connector, in registry order. */
export async function listConnectorStatuses(): Promise<ConnectorStatus[]> {
  const packs = await resolveRegistryAsync();
  return packs
    .filter((p) => !p.manifest.core)
    .map((p) => ({
      id: p.manifest.id,
      label: p.manifest.label,
      status: p.enabled
        ? ("active" as const)
        : /^(disabled via|not listed in)/.test(p.reason)
          ? ("off" as const)
          : ("needs_setup" as const),
    }));
}
