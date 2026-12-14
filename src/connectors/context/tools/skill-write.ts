import { z } from "zod";
import type { ToolResult } from "@/core/types";
import { getCallerMeta, getCurrentSkillScope, isSkillVisible } from "@/core/token-scope";
import { getCurrentTenantId } from "@/core/request-context";
import {
  ABSENT_BASE,
  ProposalError,
  createProposal,
  getProposalEntry,
  proposalBudgetFor,
  type SkillPayload,
  type SkillProposal,
} from "@/core/brain-proposals";
import { readSkillState, skillDigest } from "@/core/brain-proposal-targets";
import {
  MAX_CONFIRMATION_ITEMS,
  applyWithoutConfirmation,
  confirmationAuthor,
  confirmationStatus,
  directResult,
  requestConfirmation,
  type ConfirmationItem,
  type ShownItem,
} from "@/core/confirmations";
import { proposalTitle } from "@/core/proposal-text";
import { restoreKept } from "@/core/confirmation-items";
import { shouldPropose } from "@/core/tool-rules";
import { decideToolAccess } from "@/core/tool-access";
import { toolGateContext } from "@/core/tool-gate-context";
import type { Skill } from "@/connectors/skills/store";
import {
  callerAuthor,
  checkSkillProposal,
  handleBrainProposals,
  handleSkillPropose,
  skillProposeSchema,
  sourceField,
} from "./proposals";

/**
 * MCP-02..04 (docs/specs/mcp-first-cdc.md §4) — the B1 content tools:
 * `skill_save`, `skill_delete`, `skill_restore`, `brain_proposals_decide`,
 * and the `status` action of `brain_proposals` (a read).
 *
 * None writes on its first call: each builds a confirmation request
 * (src/core/confirmations.ts) that the owner confirms in the conversation
 * (elicitation) or through one signed link. An Asks first client never
 * confirms anything, and neither does a client whose profile sets the tool
 * to "Needs approval": their calls become Inbox proposals (XMF-03,
 * `shouldPropose`). The one exception is MCP-06: a profile with "Save
 * skills without asking" applies `skill_save` at once — still with a
 * version, an Activity event and the undo call — unless a "Needs approval"
 * rule applies, which always wins.
 */

function refusal(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: code, message, ...extra }) }],
    structuredContent: { error: code, message, ...extra },
    isError: true,
  };
}

function proposalRefusal(err: unknown): ToolResult {
  if (err instanceof ProposalError) return refusal(err.code, err.message);
  throw err;
}

/** The Inbox path (XMF-03): Asks first, or a "Needs approval" rule on the tool. */
const proposes = (tool: string) => shouldPropose(tool, getCallerMeta());

const WHERE =
  "Nothing is saved until the owner accepts it in their Doggybrain dashboard, Inbox. Tell them to open it there; do not send them a link.";

async function store() {
  return import("@/connectors/skills/store");
}

/** A skill this client can see, by Agent Skills name or id. */
async function visibleSkill(name: string): Promise<Skill | null> {
  const { listSkills } = await store();
  const { findSkill } = await import("@/connectors/skills/lib/library");
  const skill = findSkill(await listSkills(), name);
  if (!skill || !isSkillVisible(skill.tags ?? [], getCurrentSkillScope())) return null;
  return skill;
}

function agentName(skill: Pick<Skill, "id">): string {
  return skill.id.replace(/_/g, "-");
}

/** The SKILL.md and every bundled file, as the owner reads them. */
function skillText(skillMd: string, files: Record<string, string> | null): string {
  const parts = [skillMd];
  for (const [path, content] of Object.entries(files ?? {}).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    parts.push(`--- file ${path} ---`, content);
  }
  return parts.join("\n");
}

async function currentSkillMd(skill: Skill): Promise<string> {
  const { skillMdFor } = await import("@/connectors/skills/lib/library");
  return skillMdFor(skill);
}

/** Conflict: the version the agent read is not the current one. */
async function conflict(skill: Skill, version: number, what: string): Promise<ToolResult> {
  const md = await currentSkillMd(skill);
  const name = agentName(skill);
  return {
    content: [
      {
        type: "text",
        text: `Conflict: ${what}, but skill "${name}" is at version ${version}. Nothing was asked or written. Read its current content below, then call again with base: ${version}.\n\n${md}`,
      },
    ],
    structuredContent: {
      error: "conflict",
      skill: name,
      current_version: version,
      current_skill_md: md,
    },
    isError: true,
  };
}

const baseField = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe(
    "The version of the skill you read (a conflict answer gives it). Required to change, delete or restore an existing skill; omit it to create a new skill."
  );

// ── skill_save (MCP-02) ──────────────────────────────────────────────

export const skillSaveSchema = {
  skill_md: skillProposeSchema.skill_md.describe(
    "The whole SKILL.md: a YAML frontmatter with only name (lowercase-with-hyphens, max 64), description, and optionally tags and arguments, then the instructions in Markdown. An existing name saves a new version of that skill."
  ),
  files: skillProposeSchema.files,
  base: baseField,
  source: sourceField,
};

export async function handleSkillSave(args: {
  skill_md: string;
  files?: Record<string, string> | undefined;
  base?: number | undefined;
  source: string;
}): Promise<ToolResult> {
  // XMF-03: Asks first, or a "Needs approval" rule, proposes (the Inbox),
  // never confirms — and wins over "Save skills directly" (MCP-06).
  if (proposes("skill_save")) {
    return handleSkillPropose({
      skill_md: args.skill_md,
      ...(args.files !== undefined ? { files: args.files } : {}),
      source: args.source,
    });
  }
  const check = await checkSkillProposal(args);
  if (!check.ok) return refusal(check.error, check.message);
  const payload: SkillPayload = check.payload;
  const { listSkills, getSkillCurrentVersion } = await store();
  const { findSkill } = await import("@/connectors/skills/lib/library");
  const existing = findSkill(await listSkills(), payload.name);
  if (existing && !isSkillVisible(existing.tags ?? [], getCurrentSkillScope())) {
    return refusal(
      "name_taken",
      `A skill named "${payload.name}" exists but this client cannot see it. Choose another name.`
    );
  }
  if (existing && existing.source.type !== "inline") {
    return refusal(
      "remote_skill",
      `Skill "${payload.name}" is synced from a URL: it cannot be changed here.`
    );
  }
  let item: ConfirmationItem;
  let title: string;
  if (existing) {
    const version = await getSkillCurrentVersion(existing.id);
    if (args.base !== version) {
      return conflict(
        existing,
        version,
        args.base === undefined ? "a skill with this name exists" : `you read version ${args.base}`
      );
    }
    item = { kind: "skill_save", skill: { ...payload, skillId: existing.id }, base: version };
    title = `Skill "${payload.name}": version ${version} → ${version + 1}`;
  } else {
    if (args.base !== undefined && args.base !== 0) {
      return refusal(
        "conflict",
        `Skill "${payload.name}" does not exist (any more): nothing was asked or written. Omit base to create it.`
      );
    }
    item = { kind: "skill_save", skill: { ...payload, skillId: null } };
    title = `New skill "${payload.name}"`;
  }
  const shown: ShownItem = { title, text: skillText(payload.skillMd, payload.files) };
  // MCP-06: "Save skills without asking" (never Asks first).
  if (getCallerMeta()?.saveSkillsDirectly === true) {
    return directResult(
      await applyWithoutConfirmation({
        tool: "skill_save",
        items: [item],
        shown: [shown],
        source: args.source,
      })
    );
  }
  return requestConfirmation({
    tool: "skill_save",
    args,
    items: [item],
    shown: [shown],
    source: args.source,
  });
}

// ── skill_delete / skill_restore (MCP-03) ────────────────────────────

export const skillDeleteSchema = {
  name: z.string().min(1).max(128).describe("The skill's name (as in skills_list)."),
  base: z
    .number()
    .int()
    .min(1)
    .describe("The version of the skill you read; a conflict answer gives the current one."),
  source: sourceField,
};

/** Asks first: a skill proposal whose acceptance deletes or restores. */
async function proposeSkillChange(input: {
  skill: Skill | null;
  name: string;
  payload: SkillPayload;
  source: string;
  delete?: boolean;
  what: string;
}): Promise<ToolResult> {
  const meta = getCallerMeta();
  const now = input.skill ? await readSkillState(input.skill.id) : null;
  try {
    const budget = await proposalBudgetFor({
      tokenId: meta?.tokenId ?? null,
      access: meta?.access ?? "full",
    });
    const p = await createProposal<SkillProposal>(
      {
        type: "skill",
        author: callerAuthor(),
        source: input.source,
        target: {
          kind: "skill",
          name: input.name,
          skillId: input.skill?.id ?? null,
          tenant: getCurrentTenantId(),
          ...(input.delete ? { delete: true as const } : {}),
        },
        payload: input.payload,
        base: now ? skillDigest(now.state) : ABSENT_BASE,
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
    return proposalRefusal(err);
  }
}

function payloadOf(
  skill: Pick<Skill, "name" | "description" | "content" | "tags" | "arguments">,
  name: string,
  skillMd: string,
  files: Record<string, string> | null
): SkillPayload {
  return {
    name,
    description: skill.description,
    tags: skill.tags ?? [],
    arguments: skill.arguments.map((a) => ({
      name: a.name,
      description: a.description ?? "",
      required: a.required === true,
    })),
    body: skill.content,
    skillMd,
    files,
  };
}

export async function handleSkillDelete(args: {
  name: string;
  base: number;
  source: string;
}): Promise<ToolResult> {
  const skill = await visibleSkill(args.name);
  if (!skill) return refusal("not_found", `No skill "${args.name}" for this client.`);
  const name = agentName(skill);
  const { getSkillCurrentVersion, getSkillFiles } = await store();
  const version = await getSkillCurrentVersion(skill.id);
  const md = await currentSkillMd(skill);
  if (proposes("skill_delete")) {
    return proposeSkillChange({
      skill,
      name,
      payload: payloadOf(skill, name, md, null),
      source: args.source,
      delete: true,
      what: `to delete skill "${name}" (to the trash for 30 days)`,
    });
  }
  if (args.base !== version) return conflict(skill, version, `you read version ${args.base}`);
  return requestConfirmation({
    tool: "skill_delete",
    args,
    items: [{ kind: "skill_delete", id: skill.id, name, base: version }],
    shown: [
      {
        title: `Delete skill "${name}" (version ${version}; to the trash for 30 days, restorable)`,
        text: skillText(md, await getSkillFiles(skill.id)),
      },
    ],
    source: args.source,
  });
}

export const skillRestoreSchema = {
  name: z.string().min(1).max(128).describe("The skill's name."),
  version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "The earlier version to bring back; it becomes the newest version. Omit it to bring a deleted skill back from the trash (30 days). Without it on an existing skill, the answer lists its versions."
    ),
  base: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("The current version of the skill you read. Required with version."),
  source: sourceField,
};

export async function handleSkillRestore(args: {
  name: string;
  version?: number | undefined;
  base?: number | undefined;
  source: string;
}): Promise<ToolResult> {
  const s = await store();
  const skill = await visibleSkill(args.name);

  if (args.version === undefined) {
    if (skill) {
      // List the versions: the agent then picks one.
      const numbers = await s.listSkillVersions(skill.id);
      const entries = (
        await Promise.all(numbers.map((n) => s.getSkillVersion(skill.id, n)))
      ).filter((v) => v !== null);
      const current = await s.getSkillCurrentVersion(skill.id);
      const lines = [...entries]
        .reverse()
        .map((v) => `- version ${v.version} · ${v.savedAt}${v.by ? ` · by ${v.by}` : ""}`);
      return refusal(
        "version_required",
        `Skill "${agentName(skill)}" exists (version ${current}). Pass the version to bring back, and base: ${current}.\n${lines.join("\n")}`,
        { current_version: current, versions: entries.map((v) => v.version) }
      );
    }
    // From the trash: by id, like the library.
    const { toKebabId } = await import("@/connectors/skills/lib/bundle");
    const id = toKebabId(args.name);
    const trashed = await s.getTrashedSkill(id);
    if (!trashed || !isSkillVisible(trashed.skill.tags ?? [], getCurrentSkillScope())) {
      return refusal(
        "not_found",
        `No skill "${args.name}" for this client, and none in the trash (kept 30 days).`
      );
    }
    const name = agentName(trashed.skill);
    const { skillMdFor } = await import("@/connectors/skills/lib/library");
    const md = skillMdFor(trashed.skill);
    if (proposes("skill_restore")) {
      return proposeSkillChange({
        skill: null,
        name,
        payload: payloadOf(
          trashed.skill,
          name,
          md,
          Object.keys(trashed.files).length ? trashed.files : null
        ),
        source: args.source,
        what: `to bring back the deleted skill "${name}"`,
      });
    }
    return requestConfirmation({
      tool: "skill_restore",
      args,
      items: [{ kind: "skill_restore", id, name, base: 0 }],
      shown: [
        {
          title: `Restore skill "${name}" from the trash (deleted ${trashed.deletedAt})`,
          text: skillText(md, trashed.files),
        },
      ],
      source: args.source,
    });
  }

  if (!skill) {
    return refusal(
      "not_found",
      `No skill "${args.name}" for this client. To bring back a deleted skill, omit version.`
    );
  }
  const name = agentName(skill);
  const current = await s.getSkillCurrentVersion(skill.id);
  const entry = await s.getSkillVersion(skill.id, args.version);
  if (!entry) {
    return refusal(
      "version_not_found",
      `Skill "${name}" has no version ${args.version} (current: ${current}).`
    );
  }
  const { skillMdFor } = await import("@/connectors/skills/lib/library");
  // Finding 7: tags and arguments come back when the version stored them
  // (versions saved since lot M1); bundled files are not versioned.
  const restored = {
    ...skill,
    name: entry.name,
    description: entry.description,
    content: entry.content,
    ...(entry.tags !== undefined ? { tags: entry.tags } : {}),
    ...(entry.arguments !== undefined ? { arguments: entry.arguments } : {}),
  };
  if (!isSkillVisible(restored.tags ?? [], getCurrentSkillScope())) {
    return refusal(
      "not_visible",
      `Version ${args.version} of skill "${name}" has tags this client cannot see: the owner restores it in their Doggybrain dashboard.`
    );
  }
  const md = skillMdFor(restored);
  if (proposes("skill_restore")) {
    return proposeSkillChange({
      skill,
      name,
      payload: payloadOf(restored, name, md, null),
      source: args.source,
      what: `to bring back version ${args.version} of skill "${name}"`,
    });
  }
  if (args.base !== current) {
    return conflict(
      skill,
      current,
      args.base === undefined ? "base is required with version" : `you read version ${args.base}`
    );
  }
  return requestConfirmation({
    tool: "skill_restore",
    args,
    items: [{ kind: "skill_restore", id: skill.id, name, version: args.version, base: current }],
    shown: [
      {
        title: `Restore version ${args.version} of skill "${name}" (saved as version ${current + 1})`,
        text: `${md}\n${restoreKept(entry)}`,
      },
    ],
    source: args.source,
  });
}

// ── brain_proposals status / brain_proposals_decide (MCP-04) ─────────

const STATUSES = ["pending", "accepted", "accepted_edited", "rejected"] as const;

/** `brain_proposals`: a read — the list, or the outcome of a confirmation. */
export const brainProposalsActionSchema = {
  action: z
    .enum(["list", "status"])
    .optional()
    .describe(
      "list (default): the proposals and their state. status: the outcome of a confirmation_id."
    ),
  status: z.enum(STATUSES).optional().describe("Only proposals in this state. Default: all."),
  confirmation_id: z
    .string()
    .max(64)
    .optional()
    .describe("status only: the confirmation id (cfm_…) a confirmation returned."),
};

export async function handleBrainProposalsAction(args: {
  action?: "list" | "status" | undefined;
  status?: (typeof STATUSES)[number] | undefined;
  confirmation_id?: string | undefined;
}): Promise<ToolResult> {
  if (args.action === "status") {
    if (!args.confirmation_id) {
      return refusal("invalid_arguments", "status needs confirmation_id (cfm_…).");
    }
    return confirmationStatus(args.confirmation_id);
  }
  return handleBrainProposals({ status: args.status });
}

/** `brain_proposals_decide`: a write, gated like one (security review, finding 1). */
export const brainProposalsDecideSchema = {
  items: z
    .array(
      z.object({
        id: z.string().max(32).describe("The proposal id (prp_…)."),
        decision: z.enum(["accept", "reject"]),
      })
    )
    .min(1)
    .max(MAX_CONFIRMATION_ITEMS)
    .describe(`1 to ${MAX_CONFIRMATION_ITEMS} proposals and the decision for each.`),
  source: sourceField.describe("Why (e.g. 'the owner asked to accept them in this conversation')."),
};

function shownProposalText(
  entry: NonNullable<Awaited<ReturnType<typeof getProposalEntry>>>,
  decision: "accept" | "reject"
): string {
  const p = entry.proposal;
  const head = `Asked by ${p.author.label} · source (claimed): ${p.source}`;
  if (decision === "reject") return `${head}\nRefusing writes nothing.`;
  switch (p.type) {
    case "profile":
      return `${head}\nThe whole text once applied:\n${p.payload.text}`;
    case "skill":
      return p.target.delete
        ? `${head}\nMoves this skill to the trash (30 days):\n${p.payload.skillMd}`
        : `${head}\n${skillText(p.payload.skillMd, p.payload.files)}`;
    case "fact":
      return `${head}\n${p.payload.line}${p.payload.replacedLine ? `\nReplaces: ${p.payload.replacedLine}` : ""}`;
    case "rule":
      return `${head}\n${p.target.action === "remove" ? "Removes: " : ""}${p.payload.text}${p.payload.previousText !== undefined && p.payload.previousText !== p.payload.text ? `\nReplaces: ${p.payload.previousText}` : ""}${p.payload.active !== undefined ? `\nActive once applied: ${p.payload.active ? "yes" : "no"}` : ""}`;
  }
}

/** The write tool whose rules a decision on each kind of proposal follows. */
const WRITE_TOOL_OF: Record<"skill" | "fact" | "profile", { name: string; connectorId: string }> = {
  skill: { name: "skill_save", connectorId: "context" },
  fact: { name: "memory_remember", connectorId: "memory" },
  profile: { name: "my_context_update", connectorId: "context" },
};

/**
 * The write tool a decision follows: by type, and for a rule by its action
 * (rule_add, rule_remove or rule_update; lot M2 review, finding 4).
 */
function writeToolOf(p: NonNullable<Awaited<ReturnType<typeof getProposalEntry>>>["proposal"]): {
  name: string;
  connectorId: string;
} {
  if (p.type === "rule") return { name: `rule_${p.target.action}`, connectorId: "context" };
  return WRITE_TOOL_OF[p.type];
}

/**
 * Why the deciding client may not decide this proposal itself, or null.
 * It may only decide what it could write itself (the rules of its profile
 * for the matching write tool: blocked, not listed, "Needs approval") and
 * what it may read (its skill scope, its vault read folders, its profiles).
 */
async function decisionRefusal(
  p: NonNullable<Awaited<ReturnType<typeof getProposalEntry>>>["proposal"]
): Promise<{ code: string; message: string } | null> {
  const meta = getCallerMeta();
  const tool = writeToolOf(p);
  if (meta) {
    if (shouldPropose(tool.name, meta)) {
      return {
        code: "needs_approval",
        message: `Proposal ${p.id} changes what ${tool.name} writes, and this client's profile sets that to Needs approval: the owner decides it in the Inbox of their Doggybrain dashboard.`,
      };
    }
    const d = decideToolAccess(
      { name: tool.name, destructive: true, memoryWrite: true, effect: "memory" },
      toolGateContext(meta),
      tool.connectorId
    );
    if (!d.allowed || d.approval) {
      return {
        code: "not_allowed",
        message: `Proposal ${p.id} changes what ${tool.name} writes, and this client may not use ${tool.name} directly: the owner decides it in the Inbox of their Doggybrain dashboard.`,
      };
    }
  }
  const hidden = {
    code: "not_found",
    message: `Unknown proposal "${p.id}". Nothing was asked.`,
  };
  switch (p.type) {
    case "skill": {
      const scope = getCurrentSkillScope();
      if (!isSkillVisible(p.payload.tags, scope)) return hidden;
      if (p.target.skillId) {
        const { getSkill } = await store();
        const now = await getSkill(p.target.skillId);
        if (now && !isSkillVisible(now.tags ?? [], scope)) return hidden;
      }
      return null;
    }
    case "fact":
      return vaultPathRefusal(p.id, p.target.path, hidden);
    case "profile": {
      const { boundProfileNames } = await import("./my-context");
      if (!boundProfileNames().includes(p.target.profile)) return hidden;
      if (p.target.storage === "vault" && p.target.path) {
        return vaultPathRefusal(p.id, p.target.path, hidden);
      }
      return null;
    }
    case "rule": {
      // Lot M2: a client without full access decides only the rules that
      // apply to its own profile (as rule_list shows them), now and as proposed.
      if (!meta || meta.access === "full") return null;
      const { appliesTo, callerProfileId, readPermanentRules } =
        await import("@/core/permanent-rules");
      const profile = callerProfileId(meta);
      const proposed = p.payload.scope;
      if (proposed !== "all" && !proposed.profiles.includes(profile)) return hidden;
      if (p.target.ruleId) {
        const now = (await readPermanentRules()).rules.find((r) => r.id === p.target.ruleId);
        if (now && !appliesTo(now, profile)) return hidden;
      }
      return null;
    }
  }
}

/**
 * A proposal that writes a vault note: the note must be in the deciding
 * client's read folders, and under none of its vault path rules (read-only,
 * Needs approval, create-only, append-only): those leave it to the owner.
 */
async function vaultPathRefusal(
  id: string,
  path: string,
  hidden: { code: string; message: string }
): Promise<{ code: string; message: string } | null> {
  const { callerAuditsRefusal, callerCanReadPath } = await import("@/connectors/vault/lib/scoped");
  if (!callerCanReadPath(path)) return hidden;
  // Lot M3: the audit reports folder takes no write from an AI client.
  if (await callerAuditsRefusal(path, "write")) return hidden;
  const meta = getCallerMeta();
  if (!meta?.tokenId) return null;
  const { callerRuleLevels } = await import("@/core/vault-rules-store");
  const { vaultPathConstraints } = await import("@/core/vault-rules");
  const { normalizeZonePath } = await import("@/core/vault-zones");
  let constrained: boolean;
  try {
    const c = vaultPathConstraints(normalizeZonePath(path), await callerRuleLevels(meta));
    constrained = Object.keys(c).length > 0;
  } catch {
    // silent-swallow-ok: a path that cannot be checked is left to the owner.
    constrained = true;
  }
  return constrained
    ? {
        code: "vault_rule",
        message: `Proposal ${id} writes a note under one of this client's vault rules: the owner decides it in the Inbox of their Doggybrain dashboard.`,
      }
    : null;
}

export async function handleBrainProposalsDecide(args: {
  items: { id: string; decision: "accept" | "reject" }[];
  source: string;
}): Promise<ToolResult> {
  const meta = getCallerMeta();
  if (meta?.access === "assist") {
    return refusal(
      "asks_first",
      "A client whose profile asks first never decides proposals: the owner decides them in the Inbox of their Doggybrain dashboard."
    );
  }
  if (meta?.access === "read") {
    return refusal("read_only", "This client is read-only: it cannot decide proposals.");
  }
  // A "Needs approval" rule on this tool: the owner decides in the Inbox.
  if (proposes("brain_proposals_decide")) {
    return refusal(
      "needs_approval",
      "This client's profile sets deciding proposals to Needs approval: the owner decides them in the Inbox of their Doggybrain dashboard. Nothing was asked."
    );
  }
  const items = args.items;
  if (items.length === 0) return refusal("invalid_arguments", "items: [{id, decision}] is empty.");
  if (new Set(items.map((i) => i.id)).size !== items.length) {
    return refusal("invalid_arguments", "Each proposal may appear once.");
  }
  const own = confirmationAuthor(meta).deviceId;
  const tenant = getCurrentTenantId();
  const confirmItems: ConfirmationItem[] = [];
  const shown: ShownItem[] = [];
  let linkOnly = false;
  for (const it of items) {
    const entry = await getProposalEntry(it.id);
    // XMF-05: a proposal of another tenant does not exist here.
    if (!entry || entry.proposal.target.tenant !== tenant) {
      return refusal("not_found", `Unknown proposal "${it.id}". Nothing was asked.`);
    }
    const p = entry.proposal;
    const refused = await decisionRefusal(p);
    if (refused) return refusal(refused.code, refused.message);
    if (entry.decision) {
      return refusal(
        "already_decided",
        `Proposal ${it.id} was already decided. Nothing was asked.`
      );
    }
    if (
      it.decision === "accept" &&
      items.length > 1 &&
      p.type === "fact" &&
      p.target.replaces !== null
    ) {
      return refusal(
        "batch_not_allowed",
        `Proposal ${it.id} replaces a fact: it is never accepted with others. Decide it on its own. Nothing was asked.`
      );
    }
    if (p.author.deviceId === own) linkOnly = true;
    confirmItems.push({
      kind: "proposal_decide",
      id: p.id,
      decision: it.decision,
      payloadDigest: p.payloadDigest,
      base: p.base,
    });
    shown.push({
      title: `${it.decision === "accept" ? "Accept" : "Refuse"}: ${proposalTitle(p)} (${p.id})`,
      text: shownProposalText(entry, it.decision),
    });
  }
  return requestConfirmation({
    tool: "brain_proposals_decide",
    args,
    items: confirmItems,
    shown,
    source: args.source,
    linkOnly,
  });
}
