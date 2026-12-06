/**
 * Vault spec lot D (RUL-06) — what Memory → Rules and Profiles → Accounts &
 * data show about the vault path rules, and the tester: for one path, the
 * rule that decides and what each kind of change would get.
 *
 * The tester evaluates the drafts the owner is editing (nothing is saved),
 * in the order the scoped wrapper applies: the path, the reservations of an
 * Asks first profile, its write folders, then the rules.
 */
import { getBrainProfile, type BrainProfile } from "@/core/brain-profiles";
import { getVaultLayout } from "@/core/vault-layout-store";
import {
  decideVaultPath,
  vaultPathConstraints,
  type ConstrainingMode,
  type PathConstraints,
  PATH_MODES,
  PATH_MODE_HINTS,
  PATH_MODE_LABELS,
  validateVaultRules,
  vaultRuleShapeWarnings,
  vaultRuleWarnings,
  type DecidingRule,
  type PathMode,
  type VaultRule,
  type VaultRuleLevel,
} from "@/core/vault-rules";
import { readInstanceVaultRules, ruleLevelsOf } from "@/core/vault-rules-store";
import {
  isInZone,
  isReservedForAssist,
  normalizeZoneFolder,
  normalizeZonePath,
} from "@/core/vault-zones";

export const RULE_MODES = PATH_MODES.map((mode) => ({
  mode,
  label: PATH_MODE_LABELS[mode],
  hint: PATH_MODE_HINTS[mode],
}));

export interface VaultRulesStatus {
  rules: VaultRule[];
  updatedAt: string | null;
  warnings: string[];
  modes: typeof RULE_MODES;
  layout: { memoryDir: string; contextPath: string; agentsDir: string };
}

export async function vaultRulesStatus(): Promise<VaultRulesStatus> {
  const [{ rules, updatedAt }, layout] = await Promise.all([
    readInstanceVaultRules(),
    getVaultLayout(),
  ]);
  return {
    rules,
    updatedAt,
    warnings: [...vaultRuleShapeWarnings(rules), ...vaultRuleWarnings(rules, layout)],
    modes: RULE_MODES,
    layout: {
      memoryDir: layout.memoryDir,
      contextPath: layout.contextPath,
      agentsDir: layout.agentsDir,
    },
  };
}

/** RUL-05 warnings for a draft list (throws `VaultRulesError` when invalid). */
export async function checkVaultRules(input: unknown): Promise<{ warnings: string[] }> {
  const rules = validateVaultRules(input);
  return {
    warnings: [
      ...vaultRuleShapeWarnings(rules),
      ...vaultRuleWarnings(rules, await getVaultLayout()),
    ],
  };
}

export type RuleOutcome = "allowed" | "approval" | "refused";

export interface RuleOperations {
  create: RuleOutcome;
  rewrite: RuleOutcome;
  append: RuleOutcome;
  delete: RuleOutcome;
  move: RuleOutcome;
}

/** What each kind of change gets under one mode (an existing note for all but `create`). */
export function operationsOf(mode: PathMode): RuleOperations {
  const all = (o: RuleOutcome): RuleOperations => ({
    create: o,
    rewrite: o,
    append: o,
    delete: o,
    move: o,
  });
  switch (mode) {
    case "open":
      return all("allowed");
    case "read-only":
      return all("refused");
    case "approval":
      return all("approval");
    case "create-only":
      return { ...all("refused"), create: "allowed" };
    case "append-only":
      return { ...all("refused"), create: "allowed", append: "allowed" };
  }
}

const OUTCOME_RANK: Readonly<Record<RuleOutcome, number>> = {
  allowed: 0,
  approval: 1,
  refused: 2,
};

/**
 * Security review (lot D): what each kind of change gets under the
 * constraints of every level — per operation, the strictest outcome of
 * each mode (an operation runs only if every level allows it).
 */
export function operationsUnder(c: PathConstraints): RuleOperations {
  let out = operationsOf("open");
  for (const mode of Object.keys(c) as ConstrainingMode[]) {
    const ops = operationsOf(mode);
    out = Object.fromEntries(
      (Object.keys(out) as (keyof RuleOperations)[]).map((k) => [
        k,
        OUTCOME_RANK[ops[k]] > OUTCOME_RANK[out[k]] ? ops[k] : out[k],
      ])
    ) as unknown as RuleOperations;
  }
  return out;
}

export interface RuleTestResult {
  path: string;
  /** Refused before the rules: invalid path, reserved, outside the profile's folders. */
  before: string | null;
  mode: PathMode;
  rule: DecidingRule | null;
  operations: RuleOperations;
}

export class RuleTestError extends Error {}

/**
 * The tester. `rules`: the instance draft (default: the saved list).
 * `profileId`: evaluate as that profile's clients; `profileRules`: its
 * draft (default: its saved rules).
 */
export async function testVaultRulePath(input: {
  path: unknown;
  rules?: unknown;
  profileId?: unknown;
  profileRules?: unknown;
}): Promise<RuleTestResult> {
  if (typeof input.path !== "string" || input.path.trim() === "") {
    throw new RuleTestError("Type a vault path to test, for example Sources/2026/a.md.");
  }
  let path: string;
  try {
    path = normalizeZonePath(input.path.trim());
  } catch (err) {
    throw new RuleTestError(err instanceof Error ? err.message : "Invalid path.");
  }
  if (path === "" || path.endsWith("/")) {
    throw new RuleTestError("Type the path of a note, not a folder.");
  }
  const instance =
    input.rules === undefined
      ? (await readInstanceVaultRules()).rules
      : validateVaultRules(input.rules);
  let profile: BrainProfile | null = null;
  if (typeof input.profileId === "string" && input.profileId !== "") {
    profile = await getBrainProfile(input.profileId);
    if (!profile) throw new RuleTestError("Unknown profile.");
  }
  const own =
    input.profileRules !== undefined
      ? validateVaultRules(input.profileRules)
      : (profile?.vaultRules ?? []);
  const levels: VaultRuleLevel[] = ruleLevelsOf(instance, {
    vaultRules: own,
    profileName: profile?.name ?? null,
    profileId: profile?.id ?? null,
  });
  const decision = decideVaultPath(path, levels);
  const before = profile ? await zoneRefusal(path, profile) : null;
  return {
    path,
    before,
    mode: decision.mode,
    rule: decision.rule,
    operations: before
      ? operationsOf("read-only")
      : operationsUnder(vaultPathConstraints(path, levels)),
  };
}

/** The checks that come before the rules for one profile's clients. */
async function zoneRefusal(path: string, profile: BrainProfile): Promise<string | null> {
  const layout = await getVaultLayout();
  if (profile.mode === "assist" && isReservedForAssist(path, layout)) {
    return `Reserved: a client whose profile is Asks first never writes ${layout.memoryDir} or the profile note.`;
  }
  if (profile.vaultWrite) {
    const zone: string[] = [];
    for (const f of profile.vaultWrite) {
      try {
        zone.push(normalizeZoneFolder(f));
      } catch {
        // silent-swallow-ok: a folder that cannot be normalised grants nothing.
      }
    }
    if (zone.length === 0) return "This profile has no vault write folder.";
    if (!isInZone(path, zone)) {
      return `Outside this profile's write folders (${zone.join(", ")}).`;
    }
  }
  return null;
}
