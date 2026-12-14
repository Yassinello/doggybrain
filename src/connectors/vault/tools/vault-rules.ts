/**
 * MCP first, lot M4 (PAR-04, docs/specs/mcp-first-cdc.md §7) — the vault
 * path rules from the conversation.
 *
 *   - `vault_rules` (family A, a read): the instance's rules and the
 *     caller's profile's, each with its `base` (what a proposal is made
 *     against), and the tester: "can this client read / write this path?",
 *     with the rule that decides.
 *   - `vault_rules_propose`: ONE change. Adding a rule at the end, adding a
 *     read-only rule anywhere, or a stricter mode is a tightening (B1: the
 *     owner confirms in the AI client when it can ask, else through the
 *     confirmation link); removing a rule or anything that may loosen is B2
 *     (a browser link only, src/connectors/house/tools/config-tool.ts).
 *     Asks first never proposes rules.
 *
 * Hidden folders (RUL-09, AUD-04): a rule whose literal part names a folder
 * hidden from the caller is listed without its pattern, and cannot be
 * changed from this client; the tester never names it either.
 */
import { z } from "zod";
import type { ToolResult } from "@/core/types";
import { getCallerMeta } from "@/core/token-scope";
import { getBrainProfile } from "@/core/brain-profiles";
import { getVaultLayout } from "@/core/vault-layout-store";
import { callerHiddenFolders } from "@/core/vault-hidden";
import {
  callerRuleLevels,
  governingVaultKv,
  readInstanceVaultRules,
} from "@/core/vault-rules-store";
import {
  decideVaultPath,
  vaultPathConstraints,
  type DecidingRule,
  type VaultRule,
} from "@/core/vault-rules";
import { vaultRulesBase } from "@/core/rights-changes";
import {
  isAgentsPath,
  isInZone,
  isReservedForAssist,
  normalizeZoneFolder,
  normalizeZonePath,
} from "@/core/vault-zones";
import { decideToolAccess } from "@/core/tool-access";
import { toolGateContext } from "@/core/tool-gate-context";
import { validateConfigChange, type VaultRulesChange } from "@/core/config-proposals";
import { toMsg } from "@/core/error-utils";
import {
  operationsOf,
  operationsUnder,
  testVaultRulePath,
  type RuleOperations,
} from "../lib/rules-admin";
import { proposeInBrowser, requestRightsConfirmation } from "@/connectors/house/tools/config-tool";
import { callerView } from "@/connectors/house/tools/house-tools";

const PROPOSE_TOOL = "vault_rules_propose";

/** As declared by the vault manifest (gate decisions only). */
const VAULT_WRITE_GATE = {
  name: "vault_write",
  destructive: true,
  memoryWrite: true,
  effect: "memory" as const,
};

function json(data: Record<string, unknown>, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

// ── hidden folders ───────────────────────────────────────────────────

/** Whether one segment of a pattern (`*`, `?`) can match a name, ignoring case. */
function segmentMatches(pattern: string, name: string): boolean {
  const p = pattern.toLowerCase();
  const n = name.toLowerCase();
  // Two-pointer wildcard match (no backtracking regex).
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < n.length) {
    if (i < p.length && (p[i] === "?" || p[i] === n[j])) {
      i++;
      j++;
    } else if (i < p.length && p[i] === "*") {
      star = i++;
      mark = j;
    } else if (star !== -1) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  while (i < p.length && p[i] === "*") i++;
  return i === p.length;
}

/**
 * Whether a rule's pattern may concern a folder hidden from the caller
 * (security review of lot M4): one of its segments, other than a bare `*`
 * or `**`, names or may match the hidden folder's own name, or mentions it.
 * Conservative: a rule about another folder of the same name is redacted
 * too. A pattern made only of bare wildcards (`**`, `*` + `/**`) says
 * nothing about a hidden folder and stays shown.
 */
export function namesHiddenFolder(match: string, hidden: readonly string[]): boolean {
  const segments = match.split("/").filter((x) => x !== "" && x !== "*" && x !== "**");
  if (segments.length === 0) return false;
  return hidden.some((h) => {
    const name = h
      .split("/")
      .filter((x) => x !== "")
      .pop();
    if (!name) return false;
    const lower = name.toLowerCase();
    return segments.some((seg) => segmentMatches(seg, name) || seg.toLowerCase().includes(lower));
  });
}

/** A list without the rules that concern a hidden folder, and where each kept rule was. */
function withoutHidden(rules: readonly VaultRule[], hidden: readonly string[]) {
  const kept: VaultRule[] = [];
  const at: number[] = [];
  rules.forEach((r, i) => {
    if (namesHiddenFolder(r.match, hidden)) return;
    kept.push(r);
    at.push(i + 1);
  });
  return { rules: kept, at };
}

/** Shown wherever a list may hold rules the caller does not see. */
const PRIVATE_RULES_NOTE =
  "The tester only uses the rules shown here; rules the owner keeps private may also apply.";

function shownRule(r: VaultRule, i: number, hidden: readonly string[]) {
  if (namesHiddenFolder(r.match, hidden)) {
    return { rule: i + 1, hidden: true, mode: r.mode };
  }
  return { rule: i + 1, match: r.match, mode: r.mode, ...(r.note ? { note: r.note } : {}) };
}

/** `at`: where each rule of the filtered lists was (index - 1 → original number). */
function shownDecider(
  rule: DecidingRule | null,
  hidden: readonly string[],
  at: { instance: number[]; profile: number[] }
) {
  // Neutral: a hidden rule never decides in what the tester shows.
  if (!rule || namesHiddenFolder(rule.match, hidden)) return null;
  const where = rule.level === "instance" ? "instance" : `profile ${rule.profileName ?? "?"}`;
  const index = (rule.level === "instance" ? at.instance : at.profile)[rule.index - 1];
  return {
    level: where,
    rule: index ?? rule.index,
    match: rule.match,
    mode: rule.mode,
    ...(rule.note ? { note: rule.note } : {}),
  };
}

async function hiddenForCaller(): Promise<string[]> {
  const layout = await getVaultLayout();
  return callerHiddenFolders(getCallerMeta()?.profileId ?? null, [layout]);
}

// ── vault_rules ──────────────────────────────────────────────────────

export const vaultRulesSchema = {
  path: z
    .string()
    .max(500)
    .optional()
    .describe(
      "Optional: a note path to test — can this client read it, and what may it change there (create, rewrite, append, delete, move)?"
    ),
  profile_id: z
    .string()
    .max(64)
    .optional()
    .describe(
      "Optional, Acts directly clients only: show (and test as) this profile instead of your own."
    ),
};

export const VAULT_RULES_HOW =
  'To change a rule, call vault_rules_propose with level ("instance" or "profile"), profile_id for a profile, the base shown here, and ONE change: {action: "add", match, mode, note?, position?}, {action: "set_mode", rule, mode} or {action: "remove", rule}. Adding a rule at the end, a read-only rule, or a stricter mode is a restriction the owner may confirm in this conversation; anything else is confirmed in the browser.';

function zonesOf(list: readonly string[] | null | undefined): string[] | null {
  if (!list) return null;
  const out: string[] = [];
  for (const f of list) {
    try {
      out.push(normalizeZoneFolder(f));
    } catch {
      // silent-swallow-ok: a folder that cannot be normalised grants nothing.
    }
  }
  return out;
}

/** The tester, as this caller: its zones, its tool gate, its rules. */
async function testAsCaller(path: string, hidden: readonly string[]) {
  const meta = getCallerMeta();
  const layout = await getVaultLayout();
  // Security review (lot M4): the tester uses only the rules the caller sees,
  // so a path under a hidden folder answers like any other path.
  const at = { instance: [] as number[], profile: [] as number[] };
  const levels = (await callerRuleLevels(meta)).map((l) => {
    const f = withoutHidden(l.rules, hidden);
    at[l.level] = f.at;
    return { ...l, rules: f.rules };
  });
  const write = zonesOf(meta?.vaultWrite);
  const read = zonesOf(meta?.vaultRead);
  const ownZones = [...(read ?? []), ...(write ?? [])];
  const readable = read === null || isInZone(path, ownZones);
  // Only the agents folder (part of the layout every client knows) gets a
  // note; a hidden folder is never singled out.
  const agentsHere = isAgentsPath(path, layout) && !isInZone(path, ownZones);
  let before: string | null = null;
  const gate = decideToolAccess(VAULT_WRITE_GATE, toolGateContext(meta, { transport: true }));
  if (!gate.allowed) before = "This client may not write notes (its mode or profile).";
  else if (meta?.access === "assist" && isReservedForAssist(path, layout)) {
    before = `Reserved: a client whose profile is Asks first never writes ${layout.memoryDir} or the profile note.`;
  } else if (meta?.access === "assist" && (write === null || write.length === 0)) {
    before = "This client has no vault write folder.";
  } else if (write !== null && !isInZone(path, write)) {
    before = "Outside this client's write folders.";
  }
  let operations: RuleOperations = before
    ? operationsOf("read-only")
    : operationsUnder(vaultPathConstraints(path, levels));
  if (!before && gate.allowed && gate.approval) {
    operations = Object.fromEntries(
      Object.entries(operations).map(([k, v]) => [k, v === "allowed" ? "approval" : v])
    ) as unknown as RuleOperations;
  }
  return {
    path,
    read: readable ? "allowed" : "refused",
    ...(readable && agentsHere
      ? {
          read_note:
            "The agents folder: other agents' notes are left out of search and listings; readable by exact path, framed as agent content.",
        }
      : {}),
    ...(before ? { before_rules: before } : {}),
    operations,
    decided_by: shownDecider(decideVaultPath(path, levels).rule, hidden, at),
    rules_note: PRIVATE_RULES_NOTE,
  };
}

export async function handleVaultRules(args: {
  path?: string | undefined;
  profile_id?: string | undefined;
}): Promise<ToolResult> {
  const meta = getCallerMeta();
  const full = callerView().full;
  try {
    const hidden = await hiddenForCaller();
    const instance = await readInstanceVaultRules(await governingVaultKv());
    let profileId = meta?.profileId ?? null;
    if (args.profile_id !== undefined) {
      if (!full && args.profile_id !== profileId) {
        return json({ error: "This client can only see its own profile's rules." }, true);
      }
      profileId = args.profile_id;
    }
    const profile = profileId ? await getBrainProfile(profileId).catch(() => null) : null;
    if (args.profile_id !== undefined && !profile) {
      return json({ error: `No profile "${args.profile_id}".` }, true);
    }
    const own = profile?.vaultRules ?? [];
    let tester: Record<string, unknown> | undefined;
    if (args.path !== undefined) {
      let path: string;
      try {
        path = normalizeZonePath(args.path.trim());
      } catch (err) {
        return json({ error: `Invalid path: ${toMsg(err)}` }, true);
      }
      if (path === "" || path.endsWith("/")) {
        return json({ error: "Give the path of a note, not a folder." }, true);
      }
      if (args.profile_id !== undefined && profile) {
        const inst = withoutHidden(instance.rules, hidden);
        const prof = withoutHidden(own, hidden);
        const r = await testVaultRulePath({
          path,
          profileId: profile.id,
          rules: inst.rules,
          profileRules: prof.rules,
        });
        tester = {
          path: r.path,
          as_profile: profile.name,
          ...(r.before ? { before_rules: r.before } : {}),
          operations: r.operations,
          decided_by: shownDecider(r.rule, hidden, { instance: inst.at, profile: prof.at }),
          rules_note: PRIVATE_RULES_NOTE,
        };
      } else {
        tester = await testAsCaller(path, hidden);
      }
    }
    return json({
      instance: {
        base: vaultRulesBase(instance.rules),
        rules: instance.rules.map((r, i) => shownRule(r, i, hidden)),
      },
      ...(profile
        ? {
            profile: {
              id: profile.id,
              name: profile.name,
              base: vaultRulesBase(own),
              rules: own.map((r, i) => shownRule(r, i, hidden)),
            },
          }
        : {}),
      ...(tester ? { test: tester } : {}),
      order:
        "Within a list the first matching rule decides; the instance's and the profile's both apply (the strictest answer per kind of change).",
      ...(hidden.length > 0
        ? {
            hidden_rules:
              'A rule shown with "hidden": true concerns a folder hidden from this client: only the owner changes it, in the dashboard.',
          }
        : {}),
      how_to_change: VAULT_RULES_HOW,
    });
  } catch (err) {
    return json({ error: `Could not read the vault rules (${toMsg(err)}).` }, true);
  }
}

// ── vault_rules_propose ──────────────────────────────────────────────

export const vaultRulesProposeSchema = {
  level: z.enum(["instance", "profile"]).describe("Which list: the instance's or a profile's."),
  profile_id: z
    .string()
    .max(64)
    .optional()
    .describe('level "profile": the profile (your own unless you act directly).'),
  base: z.string().max(64).describe("The base vault_rules gave for that list."),
  change: z
    .object({
      action: z.enum(["add", "set_mode", "remove"]),
      match: z.string().max(300).optional().describe('add: the pattern, e.g. "Sources/**".'),
      mode: z
        .enum(["open", "read-only", "create-only", "append-only", "approval"])
        .optional()
        .describe("add, set_mode: the mode."),
      note: z.string().max(200).optional().describe("add: shown in the refusal."),
      position: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("add: where it goes (1 = first). Default: at the end."),
      rule: z.number().int().min(1).optional().describe("set_mode, remove: the rule number."),
    })
    .describe("ONE change to the list."),
  source: z
    .string()
    .max(500)
    .optional()
    .describe("Why, as you would tell the owner (shown with a restriction to confirm)."),
};

type ProposeArgs = {
  level: "instance" | "profile";
  profile_id?: string | undefined;
  base: string;
  change: {
    action: "add" | "set_mode" | "remove";
    match?: string | undefined;
    mode?: string | undefined;
    note?: string | undefined;
    position?: number | undefined;
    rule?: number | undefined;
  };
  source?: string | undefined;
};

export const ASSIST_NO_VAULT_RULES =
  "This client's profile is Asks first: it cannot propose vault rules. The owner sets them in the dashboard (Memory → Rules, Profiles).";

export async function handleVaultRulesPropose(args: ProposeArgs): Promise<ToolResult> {
  const meta = getCallerMeta();
  // XMF-03 / AGT-10: Asks first never proposes rights, not even a restriction.
  if (meta?.access === "assist")
    return json({ changed: false, error: ASSIST_NO_VAULT_RULES }, true);
  const c = args.change ?? ({} as ProposeArgs["change"]);
  const op =
    c.action === "add"
      ? {
          action: "add",
          match: c.match,
          mode: c.mode,
          ...(c.note !== undefined ? { note: c.note } : {}),
          ...(c.position !== undefined ? { position: c.position } : {}),
        }
      : { action: c.action, rule: c.rule, ...(c.mode !== undefined ? { mode: c.mode } : {}) };
  const change: VaultRulesChange = {
    level: args.level,
    ...(args.profile_id !== undefined ? { profileId: args.profile_id } : {}),
    base: args.base,
    op: op as VaultRulesChange["op"],
  };
  // Hidden folders: a rule this client cannot see is not changed from here.
  if (c.action !== "add" && typeof c.rule === "number") {
    try {
      const hidden = await hiddenForCaller();
      const list =
        args.level === "instance"
          ? (await readInstanceVaultRules(await governingVaultKv())).rules
          : ((args.profile_id ? await getBrainProfile(args.profile_id).catch(() => null) : null)
              ?.vaultRules ?? []);
      const target = list[c.rule - 1];
      if (target && namesHiddenFolder(target.match, hidden)) {
        return json(
          {
            changed: false,
            error: `Rule ${c.rule} concerns a folder hidden from this client: only the owner changes it, in the dashboard.`,
          },
          true
        );
      }
    } catch (err) {
      return json(
        { changed: false, error: `Could not read the vault rules (${toMsg(err)}).` },
        true
      );
    }
  }
  const view = callerView();
  const v = await validateConfigChange(
    { vault_rules: change },
    {
      selfId: meta?.tokenId ?? null,
      restricted: !view.full,
      access: meta?.access,
      profileId: meta?.profileId ?? null,
    }
  );
  if (!v.ok) return json({ changed: false, error: v.error }, true);
  if (v.value.tightening) {
    return requestRightsConfirmation(
      PROPOSE_TOOL,
      args as Record<string, unknown>,
      v.value,
      args.source
    );
  }
  return proposeInBrowser(v.value);
}
