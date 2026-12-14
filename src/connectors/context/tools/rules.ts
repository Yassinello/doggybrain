import { z } from "zod";
import type { ToolResult } from "@/core/types";
import { getCallerMeta } from "@/core/token-scope";
import { getCurrentTenantId } from "@/core/request-context";
import { shouldPropose } from "@/core/tool-rules";
import {
  ABSENT_BASE,
  ProposalError,
  createProposal,
  proposalBudgetFor,
  type RulePayload,
  type RuleProposal,
  type RuleTarget,
} from "@/core/brain-proposals";
import { ruleDigest } from "@/core/brain-proposal-targets";
import { requestConfirmation } from "@/core/confirmations";
import {
  DAMAGED_WARNING,
  MAX_RULE_CHARS,
  MAX_SCOPE_PROFILES,
  RuleError,
  activeRulesFor,
  appliesTo,
  callerProfileId,
  checkAdd,
  checkUpdate,
  readPermanentRules,
  scopeText,
  type PermanentRule,
  type RuleScope,
} from "@/core/permanent-rules";
import { scopeArg } from "@/core/permanent-rule-items";
import { revealedText } from "@/core/proposal-text";
import { callerAuthor, sourceField } from "./proposals";

/**
 * Lot M2 (docs/specs/mcp-first-cdc.md §5, PRM-02) — the permanent rules
 * from the conversation: `rule_list` (read), `rule_add`, `rule_remove`,
 * `rule_update` (family B1).
 *
 * None of the three writing tools writes on its first call: each checks the
 * change (text, scope, budget), then asks the owner to confirm it in the
 * conversation or through one signed link (src/core/confirmations.ts). A
 * client whose profile asks first, or sets the tool to Needs approval
 * (`shouldPropose`), makes an Inbox proposal instead (type `rule`).
 *
 * What a client sees: a client with full access sees every rule; any other
 * only the rules that apply to its profile (active or not), and can change
 * only those.
 */

function refusal(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: code, message, ...extra }) }],
    structuredContent: { error: code, message, ...extra },
    isError: true,
  };
}

function ruleRefusal(err: unknown): ToolResult {
  if (err instanceof RuleError) return refusal(err.code, err.message);
  if (err instanceof ProposalError) return refusal(err.code, err.message);
  throw err;
}

const WHERE =
  "Nothing is saved until the owner accepts it in their Doggybrain dashboard, Inbox. Tell them to open it there; do not send them a link.";

function seesAll(): boolean {
  const meta = getCallerMeta();
  return !meta || meta.access === "full";
}

/** The profile of a caller without full access (its view of the rules), else null. */
export function viewer(): string | null {
  return seesAll() ? null : callerProfileId(getCallerMeta());
}

/** The rules this client may see and change. */
async function visibleRules(): Promise<{
  all: PermanentRule[];
  visible: PermanentRule[];
  damaged: boolean;
}> {
  const { rules, damaged } = await readPermanentRules();
  const v = viewer();
  return {
    all: rules,
    visible: v === null ? rules : rules.filter((r) => appliesTo(r, v)),
    damaged: damaged === true,
  };
}

/** Before asking anything: a damaged store is never written (finding 7). */
export async function writableRules(): Promise<{ all: PermanentRule[]; visible: PermanentRule[] }> {
  const r = await visibleRules();
  if (r.damaged) {
    throw new RuleError(
      "The stored permanent rules could not be read cleanly: nothing was asked. The owner repairs them in Doggybrain → About you → Permanent rules.",
      "damaged"
    );
  }
  return r;
}

function ruleView(r: PermanentRule) {
  return {
    id: r.id,
    text: r.text,
    scope: scopeArg(r.scope),
    active: r.active,
    // Written by an AI client: hidden characters shown (finding 9).
    author: revealedText(r.author.label),
    ...(r.source ? { source: revealedText(r.source) } : {}),
    ...(r.confirmedVia ? { confirmed_via: r.confirmedVia } : {}),
    updated_at: r.updatedAt,
  };
}

// ── rule_list ────────────────────────────────────────────────────────

export const ruleListSchema = {};

export async function handleRuleList(): Promise<ToolResult> {
  const { visible, damaged } = await visibleRules();
  const profile = callerProfileId(getCallerMeta());
  const active = activeRulesFor(visible, profile);
  if (visible.length === 0) {
    return {
      content: [
        {
          type: "text",
          text: `${damaged ? `${DAMAGED_WARNING}\n` : ""}No permanent rules yet. When the user gives a standing instruction for every task ("never use em dashes"), add it with rule_add.`,
        },
      ],
      structuredContent: {
        rules: [],
        active_for_this_client: 0,
        ...(damaged ? { warning: DAMAGED_WARNING } : {}),
      },
    };
  }
  const lines = [
    ...(damaged ? [DAMAGED_WARNING] : []),
    `Permanent rules (${active.length} active for this client):`,
    ...visible.map(
      (r) =>
        `- ${r.id} · ${r.active ? "on" : "off"} · ${scopeText(r.scope)} · ${JSON.stringify(r.text)} · by ${JSON.stringify(revealedText(r.author.label))}${r.confirmedVia ? ` (${r.confirmedVia})` : ""}`
    ),
  ];
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      rules: visible.map(ruleView),
      active_for_this_client: active.length,
      ...(damaged ? { warning: DAMAGED_WARNING } : {}),
    },
  };
}

// ── proposals (Asks first, Needs approval) ───────────────────────────

async function proposeRule(input: {
  action: RuleTarget["action"];
  rule: PermanentRule | null;
  payload: RulePayload;
  source: string;
  what: string;
}): Promise<ToolResult> {
  const meta = getCallerMeta();
  try {
    const budget = await proposalBudgetFor({
      tokenId: meta?.tokenId ?? null,
      access: meta?.access ?? "full",
    });
    const p = await createProposal<RuleProposal>(
      {
        type: "rule",
        author: callerAuthor(),
        source: input.source,
        target: {
          kind: "rule",
          action: input.action,
          ruleId: input.rule?.id ?? null,
          tenant: getCurrentTenantId(),
        },
        payload: input.payload,
        base: input.rule ? ruleDigest(input.rule) : ABSENT_BASE,
      },
      budget
    );
    return {
      content: [
        {
          type: "text",
          text: `Proposed ${input.what}: proposal ${p.id}. ${WHERE} Follow it with brain_proposals.`,
        },
      ],
      structuredContent: { proposal_id: p.id, status: "pending" },
    };
  } catch (err) {
    return ruleRefusal(err);
  }
}

// ── rule_add ─────────────────────────────────────────────────────────

const scopeField = z
  .union([z.literal("all"), z.array(z.string().max(64)).min(1).max(MAX_SCOPE_PROFILES)])
  .optional()
  .describe(
    'Who the rule applies to: "all" (default, every AI client) or a list of profile ids (as kebab_config get lists them). A client without full access can only name its own profile.'
  );

export const ruleAddSchema = {
  text: z
    .string()
    .min(1)
    .max(MAX_RULE_CHARS * 2)
    .describe(
      `The rule: one imperative line of at most ${MAX_RULE_CHARS} characters, plain text, no link (e.g. "Never use the em dash character.").`
    ),
  scope: scopeField,
  source: sourceField,
};

export async function checkScopeProfiles(scope: RuleScope): Promise<void> {
  if (scope === "all") return;
  const { listBrainProfiles } = await import("@/core/brain-profiles");
  const known = new Set((await listBrainProfiles()).map((p) => p.id));
  const unknown = scope.profiles.filter((p) => !known.has(p));
  if (unknown.length) {
    throw new RuleError(
      `Unknown profile${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Nothing was asked.`,
      "invalid_scope"
    );
  }
}

export async function handleRuleAdd(args: {
  text: string;
  scope?: "all" | string[] | undefined;
  source: string;
}): Promise<ToolResult> {
  try {
    const { all } = await writableRules();
    const v = viewer();
    const { text, scope } = checkAdd(all, { text: args.text, scope: args.scope ?? "all" }, v);
    // A client without full access names "all" or its own profile only
    // (checked above): no other profile id is confirmed or denied to it.
    if (v === null) await checkScopeProfiles(scope);
    if (shouldPropose("rule_add", getCallerMeta())) {
      return proposeRule({
        action: "add",
        rule: null,
        payload: { text, scope },
        source: args.source,
        what: "a new permanent rule",
      });
    }
    return requestConfirmation({
      tool: "rule_add",
      args,
      items: [{ kind: "rule_add", rule: { text, scope } }],
      shown: [{ title: `New permanent rule, for ${scopeText(scope)}`, text }],
      source: args.source,
    });
  } catch (err) {
    return ruleRefusal(err);
  }
}

// ── rule_remove ──────────────────────────────────────────────────────

const idField = z.string().max(32).describe("The rule id (rul_…), as rule_list gives it.");

export const ruleRemoveSchema = { id: idField, source: sourceField };

async function visibleRule(id: string): Promise<{ rule: PermanentRule; all: PermanentRule[] }> {
  const { all, visible } = await writableRules();
  const rule = visible.find((r) => r.id === id);
  if (!rule) throw new RuleError(`No permanent rule "${id}" for this client.`, "not_found");
  return { rule, all };
}

export async function handleRuleRemove(args: { id: string; source: string }): Promise<ToolResult> {
  try {
    const { rule } = await visibleRule(args.id);
    if (shouldPropose("rule_remove", getCallerMeta())) {
      return proposeRule({
        action: "remove",
        rule,
        payload: { text: rule.text, scope: rule.scope, previousText: rule.text },
        source: args.source,
        what: `to remove permanent rule ${rule.id}`,
      });
    }
    return requestConfirmation({
      tool: "rule_remove",
      args,
      items: [{ kind: "rule_remove", id: rule.id, base: rule.updatedAt }],
      shown: [
        {
          title: `Remove permanent rule ${rule.id} (for ${scopeText(rule.scope)})`,
          text: rule.text,
        },
      ],
      source: args.source,
    });
  } catch (err) {
    return ruleRefusal(err);
  }
}

// ── rule_update ──────────────────────────────────────────────────────

export const ruleUpdateSchema = {
  id: idField,
  text: ruleAddSchema.text.optional().describe("The new wording (one line, plain text)."),
  active: z.boolean().optional().describe("false turns the rule off (kept), true turns it on."),
  source: sourceField,
};

export async function handleRuleUpdate(args: {
  id: string;
  text?: string | undefined;
  active?: boolean | undefined;
  source: string;
}): Promise<ToolResult> {
  if (args.text === undefined && args.active === undefined) {
    return refusal("invalid_arguments", "Pass text (to reword) or active (to turn on or off).");
  }
  try {
    const { rule, all } = await visibleRule(args.id);
    const { after } = checkUpdate(
      all,
      rule.id,
      {
        ...(args.text !== undefined ? { text: args.text } : {}),
        ...(args.active !== undefined ? { active: args.active } : {}),
      },
      undefined,
      undefined,
      viewer()
    );
    const reworded = after.text !== rule.text;
    const toggled = after.active !== rule.active;
    if (!reworded && !toggled) {
      return refusal("no_change", `Rule ${rule.id} is already like this. Nothing was asked.`);
    }
    if (shouldPropose("rule_update", getCallerMeta())) {
      return proposeRule({
        action: "update",
        rule,
        payload: {
          text: after.text,
          scope: rule.scope,
          active: after.active,
          previousText: rule.text,
        },
        source: args.source,
        what: `a change to permanent rule ${rule.id}`,
      });
    }
    const what = reworded
      ? `Reword permanent rule ${rule.id}`
      : `Turn ${after.active ? "on" : "off"} permanent rule ${rule.id}`;
    const shown = reworded
      ? `Now: ${rule.text}\nOnce confirmed: ${after.text}${toggled ? `\nActive: ${after.active ? "yes" : "no"}` : ""}`
      : after.text;
    return requestConfirmation({
      tool: "rule_update",
      args,
      items: [
        {
          kind: "rule_update",
          id: rule.id,
          base: rule.updatedAt,
          ...(reworded ? { text: after.text } : {}),
          ...(toggled ? { active: after.active } : {}),
        },
      ],
      shown: [{ title: `${what} (for ${scopeText(rule.scope)})`, text: shown }],
      source: args.source,
    });
  } catch (err) {
    return ruleRefusal(err);
  }
}
