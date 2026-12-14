/**
 * MCP-02..04 — how each confirmation item is applied, once the owner
 * confirmed it (src/core/confirmations.ts), and what the AI client is told:
 * every message ends with the exact call that undoes it (§3.3).
 *
 * The checks of the item are made again here, at apply time: the skill's
 * version must still be the one the agent read (`base`), else nothing is
 * written (conflict). The conflict message names the skill and its current
 * version only (it is stored with the request); the current SKILL.md goes
 * in `current`, for the live answer, and only when the asking client may
 * see the skill as it is now.
 */
import type { ConfirmationAuthor, ConfirmationItem, ConfirmedVia } from "./confirmations";
import { decideProposal, getProposalEntry, type Proposal } from "./brain-proposals";
import { getCurrentTenantId } from "./request-context";
import { getCurrentSkillScope, isSkillVisible } from "./token-scope";

export interface ItemApplyContext {
  author: ConfirmationAuthor;
  source: string;
  via: ConfirmedVia | "setting" | "template";
}

export interface ItemApplyOutcome {
  outcome: "applied" | "conflict" | "failed";
  /** Activity event name (`skill_saved`, `skill_deleted`…). */
  event: string;
  /** Stored with the request: never skill content. */
  message: string;
  /** Live answer only (never stored): the current SKILL.md on a conflict. */
  current?: string;
}

const VIA_TEXT: Record<ItemApplyContext["via"], string> = {
  client: "confirmed in client",
  link: "confirmed via link",
  setting: "saved without asking",
  template: "template",
};

/** The version author: "<client> (confirmed in client)". */
export function versionAuthor(ctx: ItemApplyContext): string {
  if (ctx.via === "template") return `template via ${ctx.author.label}`;
  return `${ctx.author.label} (${VIA_TEXT[ctx.via]})`;
}

function versionMeta(ctx: ItemApplyContext) {
  return { by: versionAuthor(ctx), source: ctx.source, confirmedVia: ctx.via };
}

/** `{name: "x", version: 3}` as the agent writes it. */
function call(tool: string, args: Record<string, string | number>): string {
  const inner = Object.entries(args)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");
  return `${tool} {${inner}}`;
}

/** The undo of a save that produced `version` (1 = created). */
export function undoOfSave(name: string, version: number): string {
  return version <= 1
    ? `To undo: ${call("skill_delete", { name, base: version })}`
    : `To undo: ${call("skill_restore", { name, version: version - 1, base: version })}`;
}

async function skillConflict(
  name: string,
  id: string,
  expected: string
): Promise<ItemApplyOutcome> {
  const store = await import("@/connectors/skills/store");
  const { skillMdFor } = await import("@/connectors/skills/lib/library");
  const skill = await store.getSkill(id);
  if (!skill) {
    return {
      outcome: "conflict",
      event: "skill_conflict",
      message: `Conflict: skill "${name}" does not exist any more (${expected}). Nothing was written.`,
    };
  }
  const version = await store.getSkillCurrentVersion(id);
  // Fresh visibility check: the skill as it is now, for the asking client.
  const visible = isSkillVisible(skill.tags ?? [], getCurrentSkillScope());
  return {
    outcome: "conflict",
    event: "skill_conflict",
    message: `Conflict: skill "${name}" (${id}) is now at version ${version} (${expected}). Nothing was written.${visible ? ` Read it again, then call again with base: ${version}.` : ""}`,
    ...(visible ? { current: skillMdFor(skill) } : {}),
  };
}

async function applySkillSave(
  item: Extract<ConfirmationItem, { kind: "skill_save" }>,
  ctx: ItemApplyContext
): Promise<ItemApplyOutcome> {
  const store = await import("@/connectors/skills/store");
  const { toKebabId } = await import("@/connectors/skills/lib/bundle");
  const s = item.skill;
  const id = s.skillId ?? toKebabId(s.name);
  // Lot M3 (decision 7): a template's shipped files are set by skill_template_install only.
  const { templateFilesRefusal } = await import("@/connectors/skills/lib/template-files");
  const shipped = templateFilesRefusal(id, s.files);
  if (shipped) return { outcome: "failed", event: "skill_saved", message: shipped };
  const existing = await store.getSkill(id);
  if (s.skillId === null) {
    if (existing) return skillConflict(s.name, id, "the save expected a new skill");
  } else {
    if (!existing) {
      return {
        outcome: "conflict",
        event: "skill_conflict",
        message: `Conflict: skill "${s.name}" was deleted meanwhile. Nothing was written.`,
      };
    }
    const now = await store.getSkillCurrentVersion(id);
    if (now !== item.base)
      return skillConflict(s.name, id, `the save was based on version ${item.base}`);
  }
  const fields = {
    description: s.description,
    content: s.body,
    tags: s.tags,
    arguments: s.arguments,
  };
  if (existing) {
    const updated = await store.updateSkillVersioned(id, fields, versionMeta(ctx));
    if (!updated)
      return {
        outcome: "failed",
        event: "skill_saved",
        message: "The skill disappeared while saving.",
      };
  } else {
    await store.createSkillVersioned(
      { id, name: s.name, ...fields, source: { type: "inline" } },
      versionMeta(ctx)
    );
  }
  if (s.files !== null) {
    const r = await store.setSkillFiles(id, s.files);
    if ("error" in r) return { outcome: "failed", event: "skill_saved", message: r.error };
  }
  const version = await store.getSkillCurrentVersion(id);
  return {
    outcome: "applied",
    event: "skill_saved",
    message: `${existing ? `Saved as version ${version}` : `Created (version ${version})`}. ${undoOfSave(s.name, version)}`,
  };
}

async function applySkillDelete(
  item: Extract<ConfirmationItem, { kind: "skill_delete" }>,
  ctx: ItemApplyContext
): Promise<ItemApplyOutcome> {
  const store = await import("@/connectors/skills/store");
  if (!(await store.getSkill(item.id))) {
    return {
      outcome: "conflict",
      event: "skill_conflict",
      message: `Conflict: skill "${item.name}" does not exist any more. Nothing was written.`,
    };
  }
  const now = await store.getSkillCurrentVersion(item.id);
  if (now !== item.base) {
    return skillConflict(item.name, item.id, `the deletion was based on version ${item.base}`);
  }
  const done = await store.trashSkill(item.id, versionMeta(ctx));
  if (!done)
    return {
      outcome: "failed",
      event: "skill_deleted",
      message: "The skill could not be deleted.",
    };
  return {
    outcome: "applied",
    event: "skill_deleted",
    message: `Moved to the trash for 30 days. To undo: ${call("skill_restore", { name: item.name })}`,
  };
}

/** What a version restore leaves as it is: files always, tags and arguments on older versions. */
export function restoreKept(entry: { tags?: unknown; arguments?: unknown } | null): string {
  const kept = [
    "bundled files (not versioned)",
    ...(entry?.tags === undefined ? ["tags"] : []),
    ...(entry?.arguments === undefined ? ["arguments"] : []),
  ];
  return `Not restored, kept as they are now: ${kept.join(", ")}.`;
}

async function applySkillRestore(
  item: Extract<ConfirmationItem, { kind: "skill_restore" }>,
  ctx: ItemApplyContext
): Promise<ItemApplyOutcome> {
  const store = await import("@/connectors/skills/store");
  if (item.version === undefined) {
    if (await store.getSkill(item.id)) {
      return {
        outcome: "conflict",
        event: "skill_conflict",
        message: `Conflict: a skill "${item.name}" exists again. Nothing was written.`,
      };
    }
    const restored = await store.restoreSkillFromTrash(item.id, versionMeta(ctx));
    if (!restored) {
      return {
        outcome: "conflict",
        event: "skill_conflict",
        message: `Conflict: skill "${item.name}" is not in the trash any more (restored, or past 30 days). Nothing was written.`,
      };
    }
    const version = await store.getSkillCurrentVersion(item.id);
    return {
      outcome: "applied",
      event: "skill_restored",
      message: `Restored from the trash as version ${version}. To undo: ${call("skill_delete", { name: item.name, base: version })}`,
    };
  }
  if (!(await store.getSkill(item.id))) {
    return {
      outcome: "conflict",
      event: "skill_conflict",
      message: `Conflict: skill "${item.name}" does not exist any more. Nothing was written.`,
    };
  }
  const now = await store.getSkillCurrentVersion(item.id);
  if (now !== item.base) {
    return skillConflict(item.name, item.id, `the restore was based on version ${item.base}`);
  }
  const entry = await store.getSkillVersion(item.id, item.version);
  const updated = await store.rollbackSkill(item.id, item.version, versionMeta(ctx));
  if (!updated) {
    return {
      outcome: "failed",
      event: "skill_restored",
      message: `Version ${item.version} does not exist.`,
    };
  }
  const version = await store.getSkillCurrentVersion(item.id);
  return {
    outcome: "applied",
    event: "skill_restored",
    message: `Version ${item.version} restored as version ${version}. ${restoreKept(entry)} To undo: ${call("skill_restore", { name: item.name, version: now, base: version })}`,
  };
}

async function applyProposalDecide(
  item: Extract<ConfirmationItem, { kind: "proposal_decide" }>
): Promise<ItemApplyOutcome> {
  const entry = await getProposalEntry(item.id);
  // XMF-05: a proposal of another tenant is never decided from this one.
  if (!entry || entry.proposal.target.tenant !== getCurrentTenantId()) {
    return { outcome: "failed", event: "proposal_decided", message: "Unknown proposal." };
  }
  const r = await decideProposal(item.id, {
    decision: item.decision,
    payloadDigest: item.payloadDigest,
    base: item.base,
  });
  if (!r.ok) {
    // Never the target's content: it is stored with the request, and the
    // deciding client may not be allowed to read it.
    const conflict = r.error === "conflict" || r.error === "digest_mismatch";
    return {
      outcome: conflict ? "conflict" : "failed",
      event: "proposal_decided",
      message: conflict
        ? `${r.message} The owner decides it in the Inbox of their Doggybrain dashboard.`
        : r.message,
    };
  }
  if (r.status === "rejected") {
    return {
      outcome: "applied",
      event: "proposal_decided",
      message: "Refused: nothing was written, nothing to undo.",
    };
  }
  const p = entry.proposal;
  let undo: string;
  if (p.target.kind === "skill") {
    const { toKebabId } = await import("@/connectors/skills/lib/bundle");
    const store = await import("@/connectors/skills/store");
    const version = await store.getSkillCurrentVersion(
      p.target.skillId ?? toKebabId(p.target.name)
    );
    undo = undoOfSave(p.target.name, version);
  } else if (p.target.kind === "profile") {
    undo =
      "To undo: the owner restores the previous text in Doggybrain → About you → History (or my_context_update with the previous text).";
  } else if (p.target.kind === "rule") {
    undo = ruleProposalUndo(p.target, (p as Extract<Proposal, { type: "rule" }>).payload);
  } else {
    undo = `To undo: memory_forget {id} with the id memory_recall gives for this fact of "${p.target.subject}".`;
  }
  return { outcome: "applied", event: "proposal_decided", message: `${r.outcome} ${undo}` };
}

/** Lot M2: the undo of an accepted rule proposal. */
function ruleProposalUndo(
  t: Extract<Proposal["target"], { kind: "rule" }>,
  payload: Extract<Proposal, { type: "rule" }>["payload"]
): string {
  if (t.action === "remove") {
    // The rule's text is content: it is not stored with the request.
    return `To undo: rule_add with the same text and scope: ${JSON.stringify(payload.scope === "all" ? "all" : payload.scope.profiles)} (the Inbox keeps the proposal).`;
  }
  if (t.action === "add") return "To undo: rule_remove {id} with the id rule_list gives for it.";
  return `To undo: rule_update {id: ${JSON.stringify(t.ruleId)}, ...} with its previous state (rule_list shows the current one).`;
}

/** Apply one confirmed item. Throws only on an unexpected store failure. */
export async function applyConfirmationItem(
  item: ConfirmationItem,
  ctx: ItemApplyContext
): Promise<ItemApplyOutcome> {
  switch (item.kind) {
    case "skill_save":
      return applySkillSave(item, ctx);
    case "skill_delete":
      return applySkillDelete(item, ctx);
    case "skill_restore":
      return applySkillRestore(item, ctx);
    case "proposal_decide":
      return applyProposalDecide(item);
    // Lot M2 (PRM-02): permanent rules (src/core/permanent-rule-items.ts).
    case "rule_add":
    case "rule_remove":
    case "rule_update": {
      const { applyRuleItem } = await import("./permanent-rule-items");
      return applyRuleItem(item, ctx);
    }
    case "config":
      return applyConfigItem(item);
  }
}

/**
 * Lot M4 (PAR-03, PAR-04): a tightening of rights, re-validated now and
 * applied only if it is still a tightening (src/core/config-proposals.ts).
 * Its undo is a loosening: always confirmed in the browser.
 */
async function applyConfigItem(
  item: Extract<ConfirmationItem, { kind: "config" }>
): Promise<ItemApplyOutcome> {
  const { applyConfigChange } = await import("./config-proposals");
  const r = await applyConfigChange(item.change, { tighteningOnly: true });
  const vault = "vault_rules" in item.change;
  const event = vault ? "vault_rule_changed" : "client_restricted";
  if (!r.ok) {
    const conflict = /changed since|no longer|base/.test(r.error);
    return { outcome: conflict ? "conflict" : "failed", event, message: r.error };
  }
  const undo = vault
    ? "To undo: vault_rules_propose with the reverse change (a loosening: the owner confirms it in the browser), or the owner changes it in the dashboard (Memory → Rules, Profiles)."
    : "To undo: kebab_config propose the previous setting (a widening: the owner confirms it in the browser), or the owner changes it in the dashboard (AI clients, Profiles).";
  return { outcome: "applied", event, message: `${r.message} ${undo}` };
}
