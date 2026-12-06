/**
 * Vault spec lot D, RUL-02 — `approval` paths, decided by the transport
 * BEFORE a call runs.
 *
 * Every tool that writes the vault declares `vaultTargets(args)` (pure).
 * When one of the paths a call would write falls under an `approval` rule
 * for this caller (strictest of the instance's and its profile's), the
 * transport sends the call through the ONE approval path of Profiles v3
 * (src/core/assist-transport.ts → src/core/approval-gate.ts): preview,
 * the owner approves in the Inbox (or in the AI client, per profile;
 * Asks first ⇒ Inbox), then the STORED arguments run once. The approved
 * execution carries the paths of the stored arguments
 * (`runWithApprovedVaultTargets`), and the scoped wrapper refuses an
 * `approval` path outside them — the safety net.
 */
import type { CallerMeta } from "./token-scope";
import type { VaultTargetContext, VaultTargetsOf } from "./types";
import {
  vaultPathConstraints,
  hasRuleOfMode,
  rulesMayApplyUnder,
  type VaultRuleLevel,
} from "./vault-rules";
import { callerRuleLevels } from "./vault-rules-store";
import { getVaultLayout } from "./vault-layout-store";
import { normalizeZonePath } from "./vault-zones";

export interface VaultApprovalCheck {
  /** The caller has at least one `approval` rule: the tool takes a `preview_id`. */
  possible: boolean;
  /** This call touches an `approval` path. */
  approval: boolean;
  /** The targets of a set of arguments (the stored ones, when approved). */
  targetsOf: (args: Record<string, unknown>) => string[];
}

const NONE: VaultApprovalCheck = { possible: false, approval: false, targetsOf: () => [] };

/** The layout facts `vaultTargets` reads. */
export async function vaultTargetContext(): Promise<VaultTargetContext> {
  const l = await getVaultLayout();
  return { memoryDir: l.memoryDir, articlesDir: l.articlesDir, contextPath: l.contextPath };
}

/** Whether one target (a path, or a folder with "/") is under an `approval` rule. */
export function targetNeedsApproval(target: string, levels: readonly VaultRuleLevel[]): boolean {
  let n: string;
  try {
    n = normalizeZonePath(target);
  } catch {
    // silent-swallow-ok: the wrapper refuses an invalid path; nothing to approve.
    return false;
  }
  if (n === "") return false;
  if (n.endsWith("/")) return rulesMayApplyUnder(n, levels, "approval");
  // Any level saying approval asks (read-only refuses without asking).
  const c = vaultPathConstraints(n, levels);
  return c.approval !== undefined && c["read-only"] === undefined;
}

/**
 * RUL-02: for one call, whether the vault rules put it under the owner's
 * approval. A tool without `vaultTargets` writes no note: never.
 */
export async function vaultRulesApproval(
  tool: { vaultTargets?: VaultTargetsOf | undefined },
  params: Record<string, unknown>,
  meta: Pick<CallerMeta, "vaultRules" | "profileName" | "profileId"> | null
): Promise<VaultApprovalCheck> {
  if (!tool.vaultTargets) return NONE;
  const levels = await callerRuleLevels(meta);
  if (!hasRuleOfMode(levels, "approval")) return NONE;
  const ctx = await vaultTargetContext();
  const of = tool.vaultTargets;
  const targetsOf = (args: Record<string, unknown>): string[] => {
    try {
      return of(args, ctx);
    } catch {
      // silent-swallow-ok: no target known — nothing is pre-approved (the
      // wrapper then refuses any approval path).
      return [];
    }
  };
  let targets: string[] | null;
  try {
    targets = of(params, ctx);
  } catch {
    // silent-swallow-ok: unknown targets — asked for approval (safe side).
    targets = null;
  }
  const approval = targets === null ? true : targets.some((t) => targetNeedsApproval(t, levels));
  return { possible: true, approval, targetsOf };
}

/** Whether the caller has an `approval` rule at all (the tool's `preview_id` in tools/list). */
export async function callerHasApprovalRules(
  meta: Pick<CallerMeta, "vaultRules" | "profileName" | "profileId"> | null
): Promise<boolean> {
  return hasRuleOfMode(await callerRuleLevels(meta), "approval");
}
