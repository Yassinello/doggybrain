/**
 * MCP first, lot M4 (docs/specs/mcp-first-cdc.md §2.1, §7: PAR-02..04) —
 * what a rights change proposed from a conversation does, and whether it
 * is a TIGHTENING (family B1: confirmed in the AI client is allowed) or
 * anything else (family B2: a browser link with the owner's admin session,
 * never in the client).
 *
 * The rule is conservative: a change is a tightening only when it is
 * PROVABLY one. Anything this module cannot prove narrower is a widening.
 *
 *   - Switching a client to another profile (`device.profile`) is a
 *     tightening only when the new profile is no wider than what the client
 *     has now on EVERY dimension: each tool of the registry (the access
 *     gate's own decision, connector scope included), connectors, skill
 *     tags, accounts, vault read and write folders, budgets, approval
 *     lifetime, approval channel, "Save skills without asking", vault rules
 *     (the current list must be a prefix of the new one) and the hidden
 *     work folders it would see (RUL-09).
 *   - `device.tools`: removing tools only is a tightening; adding is not.
 *     A client bound to a profile carries its tools on the profile, so the
 *     change becomes a rule of that profile ("blocked" to remove, "allow"
 *     to add) and the owner is shown every client it applies to.
 *   - Vault path rules (`vault_rules_propose`): adding a rule at the end of
 *     a list, adding a `read-only` rule anywhere, or changing a rule's mode
 *     to one that refuses at least as much for every kind of change, is a
 *     tightening. Removing a rule, or any other edit, is not.
 *   - Creating an AI client (PAR-02) is always B2.
 *
 * Pure decisions where possible; the readers take the stores as they are now.
 */
import { createHash } from "node:crypto";
import type { AccessLevel } from "./access-levels";
import {
  effectiveApprovalChannel,
  listBoundDevices,
  registryTools,
  type BrainProfile,
  type RegistryTool,
} from "./brain-profiles";
import type { DeviceBudgets, DeviceRow } from "./devices";
import { getKnownConnectorIds, loadConnectorManifest } from "./registry";
import { decideToolAccess, type ToolGateContext } from "./tool-access";
import { getScopeExemptConnectorIds } from "./token-scope";
import { callerHiddenFolders } from "./vault-hidden";
import { currentZoneLayouts, getVaultLayout } from "./vault-layout-store";
import {
  PATH_MODE_LABELS,
  validateVaultRules,
  VaultRulesError,
  type PathMode,
  type VaultRule,
} from "./vault-rules";
import { isFolderInZone, normalizeZoneFolder } from "./vault-zones";
import { canonicalJson } from "./brain-proposals";
import { RuleError, validateRuleText } from "./permanent-rules";

/** The default lifetime of an approval preview (src/core/approvals.ts). */
const DEFAULT_APPROVAL_TTL_SECONDS = 15 * 60;

// ── what a client may do, on every dimension ─────────────────────────

/** Everything that decides what a client may do, from its profile or its own settings. */
export interface RightsView {
  mode: AccessLevel;
  tools: string[] | null;
  rules: Readonly<Record<string, "allow" | "approval" | "blocked">>;
  groupRules: Readonly<Record<string, "allow" | "approval" | "blocked">>;
  connectors: string[] | null;
  skillTags: string[] | null;
  /** Per connector: the accounts allowed. A connector absent = every account. */
  accounts: Readonly<Record<string, readonly string[]>>;
  vaultRead: string[] | null;
  vaultWrite: string[] | null;
  budgets: DeviceBudgets | null;
  approvalTtlSeconds: number | null;
  approvalChannel: "client" | "inbox";
  saveSkillsDirectly: boolean;
  vaultRules: readonly VaultRule[];
  /**
   * RUL-09: the profile whose clients these rights are (null: a client on
   * its own settings). Decides which hidden folders are hidden from it.
   */
  profileId: string | null;
}

export function rightsOfProfile(p: BrainProfile): RightsView {
  return {
    mode: p.mode,
    tools: p.tools,
    rules: p.rules ?? {},
    groupRules: p.groupRules ?? {},
    connectors: p.connectors,
    skillTags: p.skillTags,
    accounts: p.accounts ?? {},
    vaultRead: p.vaultRead,
    vaultWrite: p.vaultWrite,
    budgets: p.budgets,
    approvalTtlSeconds: p.approvalTtlSeconds,
    approvalChannel: effectiveApprovalChannel(p),
    saveSkillsDirectly: p.saveSkillsDirectly === true && p.mode !== "assist",
    vaultRules: p.vaultRules ?? [],
    profileId: p.id,
  };
}

/** A client on its own settings ("Custom settings", no profile). */
export function rightsOfDevice(d: DeviceRow): RightsView {
  const mode = d.access ?? "full";
  return {
    mode,
    tools: d.tools ?? null,
    rules: {},
    groupRules: {},
    connectors: d.connectors,
    skillTags: d.skillTags,
    accounts: {},
    vaultRead: d.vaultRead ?? null,
    vaultWrite: d.vaultWrite ?? null,
    budgets: d.budgets ?? null,
    approvalTtlSeconds: d.approvalTtlSeconds ?? null,
    approvalChannel: mode === "assist" ? "inbox" : "client",
    saveSkillsDirectly: false,
    vaultRules: [],
    profileId: null,
  };
}

/** refused 0 < allowed with the owner's approval 1 < allowed 2. */
function toolRank(
  rt: RegistryTool,
  v: RightsView,
  approvalMode: "link" | "confirm",
  exempt: ReadonlySet<string>
): number {
  if (v.connectors !== null && !exempt.has(rt.connectorId)) {
    if (!v.connectors.includes(rt.connectorId)) return 0;
  }
  const ctx: ToolGateContext = {
    access: v.mode,
    tools: v.tools === null ? null : new Set(v.tools),
    approvalMode,
    exemptConnectors: exempt,
    transportApproval: true,
    ...((v.vaultWrite?.length ?? 0) > 0 ? { vaultWriteZone: true } : {}),
    rules: v.rules,
    groupRules: v.groupRules,
  };
  const d = decideToolAccess(rt.tool, ctx, rt.connectorId);
  if (!d.allowed) return 0;
  return d.approval ? 1 : 2;
}

const MODE_CHAIN: readonly AccessLevel[] = ["read", "memory", "full"];

/** read < memory < full; Asks first is narrower than full and wider than read only. */
function modeNoWider(from: AccessLevel, to: AccessLevel): boolean {
  if (from === to || to === "read") return true;
  if (to === "assist") return from === "full";
  const a = MODE_CHAIN.indexOf(from);
  const b = MODE_CHAIN.indexOf(to);
  return a >= 0 && b >= 0 && b <= a;
}

function normFolders(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of list) {
    try {
      const n = normalizeZoneFolder(f);
      if (!out.includes(n)) out.push(n);
    } catch {
      // silent-swallow-ok: a folder that cannot be normalised grants nothing.
    }
  }
  return out;
}

/**
 * RUL-09 (security review of lot M4): the parts of the hidden folders (other
 * profiles' hidden work folders, the audit reports, the agents folder) a
 * client with these rights would see in listings and search. A hidden
 * folder that is not hidden from its profile is seen whole; one that is
 * hidden is still seen where one of its read or write folders sits inside
 * it (src/connectors/vault/lib/scoped.ts, `isGrantedHidden`; for the agents
 * folder, its own folders there).
 */
async function hiddenAreas(
  v: RightsView,
  universe: readonly string[],
  agents: readonly string[],
  layouts: Parameters<typeof callerHiddenFolders>[1]
): Promise<string[]> {
  const hidden = [...(await callerHiddenFolders(v.profileId, layouts)), ...agents];
  const zoned = v.mode === "assist" || v.vaultWrite !== null || v.vaultRead !== null;
  const zones = normFolders([...(v.vaultRead ?? []), ...(v.vaultWrite ?? [])]).filter(
    (z) => z !== ""
  );
  const out: string[] = [];
  for (const h of universe) {
    if (!hidden.includes(h)) {
      out.push(h);
      continue;
    }
    if (!zoned) continue;
    for (const z of zones) {
      if (isFolderInZone(z, [h])) out.push(z);
      // A zone above the agents folder lists the notes under it as its own.
      else if (agents.includes(h) && isFolderInZone(h, [z])) out.push(h);
    }
  }
  return out;
}

/** Whether `to` would see no part of a hidden folder that `from` does not see now. */
async function hiddenAreasNoWider(from: RightsView, to: RightsView): Promise<boolean> {
  const layouts = [await getVaultLayout(), ...currentZoneLayouts()];
  const agents = normFolders(layouts.map((l) => l.agentsDir));
  // Every profile's hidden folder (none skipped), the audit reports, the agents folder.
  const universe = [...new Set([...(await callerHiddenFolders(null, layouts)), ...agents])];
  const before = await hiddenAreas(from, universe, agents, layouts);
  const after = await hiddenAreas(to, universe, agents, layouts);
  return after.every((a) => isFolderInZone(a, before));
}

const RULE_RANK: Readonly<Record<string, number>> = { blocked: 0, approval: 1, allow: 2 };

/**
 * Every tool of the registry, dynamic connectors (custom tools, API
 * connections, skills) refreshed first so their current tools count.
 * null when a refresh fails (nothing is then provably narrower).
 */
async function freshRegistryTools(): Promise<RegistryTool[] | null> {
  for (const id of getKnownConnectorIds()) {
    const manifest = await loadConnectorManifest(id).catch(() => null);
    if (!manifest?.refresh) continue;
    try {
      await manifest.refresh();
    } catch {
      // silent-swallow-ok: fail closed, the caller treats null as "cannot prove".
      return null;
    }
  }
  return registryTools();
}

/** `null` = everything. Each folder of `to` must be inside a folder of `from`. */
function foldersNoWider(from: readonly string[] | null, to: readonly string[] | null): boolean {
  if (from === null) return true;
  if (to === null) return false;
  const norm = (list: readonly string[]) =>
    list.flatMap((f) => {
      try {
        return [normalizeZoneFolder(f)];
      } catch {
        return [];
      }
    });
  const zone = norm(from);
  return norm(to).every((f) => isFolderInZone(f, zone));
}

/** What a client may write: an Asks first client without a write folder writes nothing. */
function writeZone(v: RightsView): readonly string[] | null {
  if (v.vaultWrite !== null) return v.vaultWrite;
  return v.mode === "assist" ? [] : null;
}

function listNoWider(from: readonly string[] | null, to: readonly string[] | null): boolean {
  if (from === null) return true;
  if (to === null) return false;
  return to.every((x) => from.includes(x));
}

function sameRule(a: VaultRule, b: VaultRule): boolean {
  return a.match === b.match && a.mode === b.mode && (a.note ?? "") === (b.note ?? "");
}

/**
 * Whether `to` gives a client no more than `from`, on every dimension.
 * `why` lists the dimensions where it may give more (empty when narrower).
 */
export async function compareRights(
  from: RightsView,
  to: RightsView,
  approvalMode: "link" | "confirm"
): Promise<{ narrower: boolean; why: string[] }> {
  const why: string[] = [];
  if (!modeNoWider(from.mode, to.mode)) why.push("a wider mode");
  const exempt = new Set(getScopeExemptConnectorIds());
  const wider: string[] = [];
  const registry = await freshRegistryTools();
  // Fail closed: without the tool list nothing is provably narrower.
  if (registry === null || registry.length === 0) why.push("the tool list could not be read");
  const known = new Set((registry ?? []).map((rt) => rt.tool.name));
  // Structural checks, for what the registry snapshot may not show.
  if (to.tools !== null && from.tools !== null && !to.tools.every((t) => from.tools!.includes(t))) {
    why.push("tools outside its current tool list");
  }
  const looser = (a: string | undefined, b: string | undefined) =>
    b === undefined ? a !== "blocked" : (RULE_RANK[a ?? ""] ?? 2) > (RULE_RANK[b] ?? 0);
  const unknownLooser = Object.entries(to.rules).filter(
    ([k, v]) => !known.has(k) && looser(v, from.rules[k])
  );
  const groupLooser = Object.entries(to.groupRules).filter(([k, v]) =>
    looser(v, from.groupRules[k])
  );
  if (unknownLooser.length > 0 || groupLooser.length > 0) {
    why.push("rules that allow more for tools or groups");
  }
  for (const rt of registry ?? []) {
    if (toolRank(rt, to, approvalMode, exempt) > toolRank(rt, from, approvalMode, exempt)) {
      wider.push(rt.tool.name);
    }
  }
  if (wider.length > 0) {
    const shown = wider.slice(0, 8).join(", ");
    why.push(
      `more tools, or fewer approvals: ${shown}${wider.length > 8 ? `, and ${wider.length - 8} more` : ""}`
    );
  }
  if (!listNoWider(from.connectors, to.connectors)) why.push("more connectors");
  if (!listNoWider(from.skillTags, to.skillTags)) why.push("more skills (skill tags)");
  for (const [c, list] of Object.entries(from.accounts)) {
    const next = to.accounts[c];
    if (next === undefined || !next.every((a) => list.includes(a))) {
      why.push(`more accounts of ${c}`);
    }
  }
  if (!foldersNoWider(from.vaultRead, to.vaultRead)) why.push("more vault folders to read");
  if (!foldersNoWider(writeZone(from), writeZone(to))) why.push("more vault folders to write");
  if (from.budgets !== null) {
    for (const [k, v] of Object.entries(from.budgets) as [keyof DeviceBudgets, number][]) {
      const next = to.budgets?.[k];
      if (next === undefined || next > v) why.push(`a higher daily ceiling (${k})`);
    }
  }
  const ttl = (v: RightsView) => v.approvalTtlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
  if (ttl(to) > ttl(from)) why.push("approvals that stay valid longer");
  if (from.approvalChannel === "inbox" && to.approvalChannel === "client") {
    why.push("approvals in the AI client instead of the Inbox only");
  }
  if (to.saveSkillsDirectly && !from.saveSkillsDirectly) why.push("saving skills without asking");
  const prefix =
    to.vaultRules.length >= from.vaultRules.length &&
    from.vaultRules.every((r, i) => sameRule(r, to.vaultRules[i]!));
  if (!prefix) why.push("different vault path rules");
  try {
    if (!(await hiddenAreasNoWider(from, to))) why.push("a hidden work folder it cannot see now");
  } catch {
    // silent-swallow-ok: fail closed, an unreadable profile list proves nothing narrower.
    why.push("a hidden work folder it cannot see now");
  }
  return { narrower: why.length === 0, why };
}

// ── device.tools ─────────────────────────────────────────────────────

export function cleanToolNames(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 50) return null;
  const out: string[] = [];
  for (const t of raw) {
    const name = typeof t === "string" ? t.trim() : "";
    if (!name || name.length > 100 || /\s/.test(name)) return null;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The tools a client on its own settings may use now (its list, or, without
 * one, every tool its mode allows), as the list a tool list would hold.
 * Tools of the scope-exempt core connectors are left out: a list never
 * hides them.
 */
export async function effectiveToolList(
  d: DeviceRow,
  approvalMode: "link" | "confirm"
): Promise<{ list: string[]; exemptTools: Set<string>; known: Set<string> }> {
  const exempt = new Set(getScopeExemptConnectorIds());
  const all = await registryTools();
  const exemptTools = new Set(all.filter((t) => exempt.has(t.connectorId)).map((t) => t.tool.name));
  const known = new Set(all.map((t) => t.tool.name));
  if (d.tools) {
    return { list: d.tools.filter((t) => !exemptTools.has(t)), exemptTools, known };
  }
  const v = rightsOfDevice(d);
  const list = all
    .filter((t) => !exempt.has(t.connectorId) && toolRank(t, v, approvalMode, exempt) > 0)
    .map((t) => t.tool.name);
  return { list: [...new Set(list)], exemptTools, known };
}

/** The names of every tool of every known connector. */
export async function knownRegistryToolNames(): Promise<{
  known: Set<string>;
  exemptTools: Set<string>;
}> {
  const exempt = new Set(getScopeExemptConnectorIds());
  const all = await registryTools();
  return {
    known: new Set(all.map((t) => t.tool.name)),
    exemptTools: new Set(all.filter((t) => exempt.has(t.connectorId)).map((t) => t.tool.name)),
  };
}

/** The clients a profile applies to, by name (for the owner's confirmation). */
export async function profileClientLabels(profileId: string): Promise<string[]> {
  const bound = await listBoundDevices(profileId).catch(() => []);
  return bound.map((d) => d.label ?? d.clientName ?? d.id);
}

// ── vault path rules (PAR-04) ────────────────────────────────────────

export type VaultRuleOp =
  | { action: "add"; match: string; mode: PathMode; note?: string; position?: number }
  | { action: "set_mode"; rule: number; mode: PathMode }
  | { action: "remove"; rule: number };

/** A short fingerprint of a list of rules: what the agent read (conflict check). */
export function vaultRulesBase(rules: readonly VaultRule[]): string {
  return createHash("sha256").update(canonicalJson(rules)).digest("hex").slice(0, 16);
}

type Outcome = 0 | 1 | 2;
/** allowed 0 < approval 1 < refused 2, per kind of change. */
function opsOf(mode: PathMode): Outcome[] {
  // create, rewrite, append, delete, move (src/connectors/vault/lib/rules-admin.ts).
  switch (mode) {
    case "open":
      return [0, 0, 0, 0, 0];
    case "read-only":
      return [2, 2, 2, 2, 2];
    case "approval":
      return [1, 1, 1, 1, 1];
    case "create-only":
      return [0, 2, 2, 2, 2];
    case "append-only":
      return [0, 2, 0, 2, 2];
  }
}

/** Whether `to` refuses or asks at least as much as `from`, for every kind of change. */
export function modeNoLooser(from: PathMode, to: PathMode): boolean {
  const a = opsOf(from);
  const b = opsOf(to);
  return a.every((x, i) => b[i]! >= x);
}

export type VaultOpResult =
  | {
      ok: true;
      rules: VaultRule[];
      op: VaultRuleOp;
      tightening: boolean;
      line: { field: string; from: string; to: string };
    }
  | { ok: false; error: string };

const mode = (m: PathMode) => `${m} (${PATH_MODE_LABELS[m]})`;

/** Apply one change to a list of rules, validated, and say whether it tightens. */
export function applyVaultRuleOp(current: readonly VaultRule[], raw: unknown): VaultOpResult {
  if (!raw || typeof raw !== "object") return { ok: false, error: "Say what to change." };
  const op = raw as Record<string, unknown>;
  const n = current.length;
  const ruleIndex = (): number | null => {
    const i = op.rule;
    return typeof i === "number" && Number.isInteger(i) && i >= 1 && i <= n ? i : null;
  };
  try {
    if (op.action === "add") {
      // Security review (lot M4): a note is shown to every client a rule
      // refuses, so it is checked like a permanent rule's text.
      let note: string | undefined;
      if (op.note !== undefined) {
        try {
          note = validateRuleText(op.note);
        } catch (err) {
          return {
            ok: false,
            error: `The note: ${err instanceof RuleError ? err.message.replace(/\bA rule\b/g, "It") : "invalid text."}`,
          };
        }
      }
      const [rule] = validateVaultRules([
        {
          match: op.match,
          mode: op.mode,
          ...(note !== undefined ? { note } : {}),
        },
      ]);
      const pos = op.position === undefined ? n + 1 : op.position;
      if (typeof pos !== "number" || !Number.isInteger(pos) || pos < 1 || pos > n + 1) {
        return { ok: false, error: `position must be between 1 and ${n + 1}.` };
      }
      const rules = [...current.slice(0, pos - 1), rule!, ...current.slice(pos - 1)];
      validateVaultRules(rules);
      // At the end, a rule only reaches paths no rule matched (open before);
      // a read-only rule refuses everything wherever it stands.
      const tightening = pos === n + 1 || rule!.mode === "read-only";
      return {
        ok: true,
        rules,
        op: {
          action: "add",
          match: rule!.match,
          mode: rule!.mode,
          ...(rule!.note ? { note: rule!.note } : {}),
          position: pos,
        },
        tightening,
        line: {
          field: `Rule ${pos} (new)`,
          from: "—",
          to: `"${rule!.match}": ${mode(rule!.mode)}${rule!.note ? ` — ${rule!.note}` : ""}`,
        },
      };
    }
    if (op.action === "set_mode") {
      const i = ruleIndex();
      if (i === null) return { ok: false, error: `rule must be a rule number from 1 to ${n}.` };
      const [checked] = validateVaultRules([{ match: current[i - 1]!.match, mode: op.mode }]);
      const before = current[i - 1]!;
      if (checked!.mode === before.mode) {
        return { ok: false, error: `Nothing to change: rule ${i} is already ${before.mode}.` };
      }
      const rules = current.map((r, k) => (k === i - 1 ? { ...r, mode: checked!.mode } : r));
      return {
        ok: true,
        rules,
        op: { action: "set_mode", rule: i, mode: checked!.mode },
        tightening: modeNoLooser(before.mode, checked!.mode),
        line: {
          field: `Rule ${i} ("${before.match}")`,
          from: mode(before.mode),
          to: mode(checked!.mode),
        },
      };
    }
    if (op.action === "remove") {
      const i = ruleIndex();
      if (i === null) return { ok: false, error: `rule must be a rule number from 1 to ${n}.` };
      const before = current[i - 1]!;
      return {
        ok: true,
        rules: current.filter((_, k) => k !== i - 1),
        op: { action: "remove", rule: i },
        tightening: false,
        line: {
          field: `Rule ${i}`,
          from: `"${before.match}": ${mode(before.mode)}`,
          to: "removed",
        },
      };
    }
  } catch (err) {
    if (err instanceof VaultRulesError) {
      return { ok: false, error: err.message.replace(/^Rule \d+: /, "") };
    }
    throw err;
  }
  return { ok: false, error: 'action must be "add", "set_mode" or "remove".' };
}
