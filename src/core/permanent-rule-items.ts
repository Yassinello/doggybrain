/**
 * Lot M2 (PRM-02) — how a confirmed permanent-rule item is applied
 * (src/core/confirmation-items.ts dispatches here), and what the AI client
 * is told: every message ends with the exact call that undoes it (§3.3).
 *
 * The checks are made again at apply time: the rule must still be in the
 * state the owner was shown (`base` = its `updatedAt`), and the budget
 * (10 active rules, 1 200 characters per effective scope) must still hold.
 */
import type { ConfirmationItem } from "./confirmations";
import type { ItemApplyContext, ItemApplyOutcome } from "./confirmation-items";
import {
  RuleError,
  addRule,
  removeRule,
  updateRule,
  type RuleConfirmedVia,
  type RuleErrorCode,
  type RuleScope,
} from "./permanent-rules";

/** Rules reach open sessions only through my_context (spec §2.4). */
export const RULE_TIMING =
  "It applies to the AI clients' new sessions; an open session gets it by calling my_context again.";

function call(tool: string, args: Record<string, unknown>): string {
  const inner = Object.entries(args)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");
  return `${tool} {${inner}}`;
}

/** The scope as an agent writes it back in rule_add. */
export function scopeArg(scope: RuleScope): "all" | string[] {
  return scope === "all" ? "all" : scope.profiles;
}

function viaOf(ctx: ItemApplyContext): RuleConfirmedVia {
  return ctx.via === "link" ? "link" : "client";
}

/**
 * What a refused rule change says, by its code: ids and limits only, never
 * a rule's text nor another profile's id (the message is stored with the
 * confirmation request; lot M2 review, finding 2).
 */
export function ruleErrorMessage(code: RuleErrorCode | null): string {
  switch (code) {
    case "conflict":
      return "Conflict: the rule was changed since it was shown. Nothing was written. Call rule_list, then ask again.";
    case "not_found":
      return "Conflict: the rule does not exist any more. Nothing was written.";
    case "over_budget":
    case "too_many":
    case "store_full":
      return "Refused: the rules would go over their budget (10 active rules and 1200 characters for a client). Nothing was written. Call rule_list, then remove or turn off one first.";
    case "duplicate":
      return "Refused: this rule exists already. Nothing was written.";
    case "damaged":
      return "Refused: the stored permanent rules could not be read cleanly. Nothing was written. The owner repairs them in Doggybrain → About you → Permanent rules.";
    case "forbidden_scope":
      return "Refused: this client can only add a rule for every AI client or for its own profile. Nothing was written.";
    case "invalid_text":
    case "invalid_scope":
      return "Refused: the rule is not valid any more. Nothing was written.";
    default:
      return "Refused: the rule change could not be applied. Nothing was written. Call rule_list, then ask again.";
  }
}

/** Outcome of a refused item (content-free, see `ruleErrorMessage`). */
function failed(event: string, err: unknown): ItemApplyOutcome {
  if (!(err instanceof RuleError)) throw err;
  return {
    outcome: err.code === "conflict" || err.code === "not_found" ? "conflict" : "failed",
    event,
    message: ruleErrorMessage(err.code),
  };
}

type RuleItem = Extract<ConfirmationItem, { kind: "rule_add" | "rule_remove" | "rule_update" }>;

export async function applyRuleItem(
  item: RuleItem,
  ctx: ItemApplyContext
): Promise<ItemApplyOutcome> {
  const meta = {
    author: { deviceId: ctx.author.deviceId, label: ctx.author.label },
    source: ctx.source,
    confirmedVia: viaOf(ctx),
  };
  switch (item.kind) {
    case "rule_add":
      try {
        const rule = await addRule(item.rule, meta);
        return {
          outcome: "applied",
          event: "rule_added",
          message: `Rule ${rule.id} added. ${RULE_TIMING} To undo: ${call("rule_remove", { id: rule.id })}`,
        };
      } catch (err) {
        return failed("rule_added", err);
      }
    case "rule_remove":
      try {
        const rule = await removeRule(item.id, item.base);
        return {
          outcome: "applied",
          event: "rule_removed",
          // The stored result keeps no rule text (a decided confirmation
          // keeps ids and versions only): the agent read the text it removes.
          message: `Rule ${rule.id} removed. To undo: rule_add with the same text and scope: ${JSON.stringify(scopeArg(rule.scope))}.`,
        };
      } catch (err) {
        return failed("rule_removed", err);
      }
    case "rule_update":
      try {
        const { before, after } = await updateRule(
          item.id,
          {
            ...(item.text !== undefined ? { text: item.text } : {}),
            ...(item.active !== undefined ? { active: item.active } : {}),
          },
          meta,
          item.base
        );
        const undo: Record<string, unknown> = { id: after.id };
        if (before.active !== after.active) undo.active = before.active;
        // No rule text in the stored result: the agent read the old wording.
        const textUndo = before.text !== after.text ? " and text: the previous wording" : "";
        const what =
          before.active !== after.active && before.text === after.text
            ? after.active
              ? "turned on"
              : "turned off"
            : "reworded";
        return {
          outcome: "applied",
          event: "rule_updated",
          message: `Rule ${after.id} ${what}. ${RULE_TIMING} To undo: ${call("rule_update", undo)}${textUndo}.`,
        };
      } catch (err) {
        return failed("rule_updated", err);
      }
  }
}
