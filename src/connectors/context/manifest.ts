import { defineTool, type ConnectorManifest } from "@/core/types";
import { myContextTargets } from "@/connectors/vault/lib/targets";
import {
  myContextSchema,
  handleMyContext,
  myContextUpdateSchema,
  handleMyContextUpdate,
} from "./tools/my-context";
import {
  handleKebabSetup,
  handleSkillTemplateInstall,
  handleSkillTemplatesList,
  kebabSetupSchema,
  skillTemplateInstallSchema,
  skillTemplatesListSchema,
} from "./tools/setup";
import { handleSkillPropose, skillProposeSchema } from "./tools/proposals";
import {
  brainProposalsActionSchema,
  brainProposalsDecideSchema,
  handleBrainProposalsAction,
  handleBrainProposalsDecide,
  handleSkillDelete,
  handleSkillRestore,
  handleSkillSave,
  skillDeleteSchema,
  skillRestoreSchema,
  skillSaveSchema,
} from "./tools/skill-write";
import {
  handleRuleAdd,
  handleRuleList,
  handleRuleRemove,
  handleRuleUpdate,
  ruleAddSchema,
  ruleListSchema,
  ruleRemoveSchema,
  ruleUpdateSchema,
} from "./tools/rules";
import { auditProposeSchema, handleAuditPropose } from "./tools/audit";
import { SETUP_PHRASE } from "@/core/client-links";
import { SAFETY_LINES } from "@/core/server-instructions";
import { DEFAULT_LAYOUT, dailyNotePattern, type VaultLayout } from "@/core/vault-layout";
import { currentVaultLayout } from "@/core/vault-layout-store";

/**
 * MCP server instructions (ONB-07): read by clients that support them
 * (Claude Code reads up to 4096 characters). Only real tool names.
 *
 * Vault spec lot C (LAY-04): built for each request from the vault layout
 * (today's note is in the layout's `dailyDir`); `CONTEXT_INSTRUCTIONS` is
 * the text of an instance that never chose a layout.
 */
export function contextInstructions(layout: VaultLayout): string {
  return [
    "Doggybrain is the user's personal hub, shared by all their AI clients: one About you, one skills library, one notes vault.",
    `- At the start of any personal or work task, call my_context to know who the user is, their projects and preferences. If it reports no About you, or the user says "${SETUP_PHRASE}", call kebab_setup and follow its steps.`,
    `- To remember something, use the user's "remember" skill if they have it. A lasting fact (about a person, a project, the user) goes to memory_remember with its source; anything else to today's note ${dailyNotePattern(layout)} with vault_append (it can create the note). A standing instruction for every task ("never use em dashes") is a permanent rule: rule_add.`,
    ...INSTRUCTIONS_TAIL,
  ].join("\n");
}

const INSTRUCTIONS_TAIL = [
  "- To recall something, call memory_recall, then vault_search, before saying you do not know.",
  "- When a request matches one of the user's skills, load it with skill_load (find it with skills_list) and follow it.",
  // The safety lines (pinned after the rules when this block is cut).
  ...SAFETY_LINES,
  "- When the user asks for a skill, save it with skill_save (skill_delete and skill_restore to remove or undo): the user confirms in this conversation or through the link it returns. Use skill_propose when nobody asked (an agent, your own suggestion); for a client whose profile asks first (Asks first), my_context_update is a proposal too. The user decides proposals in their dashboard; check brain_proposals.",
];

/** The instructions of an instance without a vault layout setting (today's folders). */
export const CONTEXT_INSTRUCTIONS = contextInstructions(DEFAULT_LAYOUT);

/**
 * Kebab House phase 0 (CTX-01) — the personal profile, always available.
 *
 * Core connector: loaded on every instance (no credentials needed) and
 * exempt from per-token connector scopes like `skills`, because the
 * profile served is already chosen per token (device `profile`).
 */
export const contextConnector: ConnectorManifest = {
  id: "context",
  label: "Profile",
  description: "Your personal profile (who you are, current projects, preferences), one per hat.",
  requiredEnvVars: [],
  core: true,
  tools: [
    defineTool({
      name: "my_context",
      title: "Read About you",
      description:
        "Get About you (the owner's personal context): role, current projects, priorities, preferences, how they like answers, " +
        "followed by the instructions of this client's profile when it has some. " +
        "Call it at the start of any personal or work task so you don't ask what you could already know. " +
        "It returns the owner's permanent rules first, when there are any: follow them in every task.",
      schema: myContextSchema,
      handler: async () => handleMyContext(),
      destructive: false,
    }),
    defineTool({
      name: "my_context_update",
      title: "Update About you",
      description:
        "Update About you (the owner's personal context, returned by my_context). Only call it when the user asks you to " +
        "remember something about themselves, or after they validated a proposed About you. mode=append adds a section; " +
        "mode=replace rewrites the whole document. For a client whose profile is Asks first the change becomes a proposal the user " +
        "accepts in their dashboard (pass a source).",
      schema: myContextUpdateSchema,
      handler: async (args) => handleMyContextUpdate(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      vaultTargets: myContextTargets,
    }),
    // PRP-03 / PRP-05 (personal brain lot B) — the brain proposal queue.
    defineTool({
      name: "skill_propose",
      title: "Propose a skill",
      description:
        "Propose a new skill, or a new version of an existing one, for the user's skills library. It is never saved directly: " +
        "the user reviews the proposal (full SKILL.md and every file) in their Doggybrain dashboard, Inbox, and accepts, edits or rejects it. " +
        "Pass the whole SKILL.md (frontmatter: name, description, optional tags and arguments; then the instructions) and a source. " +
        "Returns the proposal id; follow it with brain_proposals.",
      schema: skillProposeSchema,
      handler: async (args) => handleSkillPropose(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    // MCP-02 / MCP-03 (docs/specs/mcp-first-cdc.md §4) — family B1: the
    // owner confirms in the conversation, or through one link.
    defineTool({
      name: "skill_save",
      title: "Save a skill",
      description:
        "Create a skill, or save a new version of one, when the user asks for it. Nothing is written until the user confirms: " +
        "in this conversation when the client can ask, otherwise give them the link the call returns (it opens in their signed-in dashboard). " +
        "Pass the whole SKILL.md (frontmatter: name, description, optional tags and arguments; then the instructions), a source, and base = the version you read " +
        "(omit it to create; a conflict answer returns the current version and content). The answer says how to undo.",
      schema: skillSaveSchema,
      handler: async (args) => handleSkillSave(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    defineTool({
      name: "skill_delete",
      title: "Delete a skill",
      description:
        "Move a skill to the trash (kept 30 days, restorable with skill_restore), when the user asks. Nothing is done until the user confirms, " +
        "in this conversation or through the link the call returns. base = the version you read.",
      schema: skillDeleteSchema,
      handler: async (args) => handleSkillDelete(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    defineTool({
      name: "skill_restore",
      title: "Restore a skill",
      description:
        "Bring back an earlier version of a skill (it becomes the newest version), or a deleted skill from the trash (omit version). " +
        "Without version on an existing skill, it lists the versions. Nothing is done until the user confirms, in this conversation or through the link the call returns.",
      schema: skillRestoreSchema,
      handler: async (args) => handleSkillRestore(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    defineTool({
      name: "brain_proposals",
      title: "List brain proposals",
      description:
        "List the profile, skill and fact proposals this client made (a client with full access sees all of them) and their state: " +
        "pending, accepted, accepted_edited or rejected, with the outcome. Optional status filter. " +
        "action=status gives the outcome of a confirmation_id (cfm_…).",
      schema: brainProposalsActionSchema,
      handler: async (args) => handleBrainProposalsAction(args),
      destructive: false,
      openWorld: false,
    }),
    // Lot M2 (docs/specs/mcp-first-cdc.md §5, PRM-02) — permanent rules:
    // a read, and three B1 tools (confirmed in the conversation or by link;
    // an Inbox proposal for Asks first or a Needs approval rule).
    defineTool({
      name: "rule_list",
      title: "List permanent rules",
      description:
        "List the owner's permanent rules (standing instructions served to every AI client at the start of each session): id, text, on or off, who they apply to, who wrote them and how it was confirmed.",
      schema: ruleListSchema,
      handler: async () => handleRuleList(),
      destructive: false,
      openWorld: false,
    }),
    defineTool({
      name: "rule_add",
      title: "Add a permanent rule",
      description:
        'Add a permanent rule when the user gives a standing instruction for every task ("never use em dashes", "always answer in French"). ' +
        "One imperative line, at most 200 characters, plain text without link. At most 10 active rules apply to a client: a rule over the budget is refused and the answer names what to remove. " +
        "Nothing is written until the user confirms, in this conversation or through the link the call returns. " +
        "The rule applies to new sessions of every AI client; an open session gets it from my_context. A fact goes to memory_remember, a preference to my_context_update.",
      schema: ruleAddSchema,
      handler: async (args) => handleRuleAdd(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    defineTool({
      name: "rule_remove",
      title: "Remove a permanent rule",
      description:
        "Remove a permanent rule (id from rule_list), when the user asks. Nothing is done until the user confirms, in this conversation or through the link the call returns. The answer says how to undo.",
      schema: ruleRemoveSchema,
      handler: async (args) => handleRuleRemove(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    defineTool({
      name: "rule_update",
      title: "Change a permanent rule",
      description:
        "Reword a permanent rule (text), or turn it off or on (active), when the user asks. Nothing is done until the user confirms, in this conversation or through the link the call returns. The answer says how to undo.",
      schema: ruleUpdateSchema,
      handler: async (args) => handleRuleUpdate(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    // Security review of lot M1 (finding 1): deciding is a write, gated as one.
    defineTool({
      name: "brain_proposals_decide",
      title: "Decide brain proposals",
      description:
        "Accept or refuse pending proposals made by other clients, when the user asks. Nothing is decided until the user confirms, " +
        "in this conversation or through the link the call returns. Each proposal follows this client's own rules for the tool that would write it " +
        "(skill_save, memory_remember, my_context_update, rule_add, rule_remove, rule_update). Check the outcome with brain_proposals action=status.",
      schema: brainProposalsDecideSchema,
      handler: async (args) => handleBrainProposalsDecide(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    // Lot M3 (docs/specs/mcp-first-cdc.md §6, AUD-04/05) — the usage audit's
    // report and its proposals, in one B1 batch (or the Inbox).
    defineTool({
      name: "audit_propose",
      title: "Send a usage audit",
      description:
        "For the usage-audit skill only (load it with skill_load first). action=previous returns the last audit's summary to compare with. action=script returns the reviewed read-only script and its SHA-256. " +
        "action=submit saves the audit report (counts, reworded themes, proposals; never a quote, a link or a secret) in a vault folder other AI clients do not see, " +
        "and sends the proposals the user chose (install) as ONE confirmation: skills and permanent rules together, each with its evidence (count, sessions). " +
        "Nothing is installed until the user confirms, in this conversation or through the link the call returns; for a client whose profile asks first they become Inbox proposals.",
      schema: auditProposeSchema,
      handler: async (args) => handleAuditPropose(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
    // Kebab House phase 1 (ONB-02..05) — guided setup from the AI client.
    defineTool({
      name: "kebab_setup",
      title: "Set up Doggybrain",
      description:
        "Set up or personalise Doggybrain (the user's personal AI hub): interview, profile, ritual skills, connectors, the Doggybrain skill. " +
        `Call it when the user says "${SETUP_PHRASE}", asks to configure or personalise their assistant/hub, or when my_context reports no About you. ` +
        "It returns the current step and exactly what to do; call it again with action=complete to move on.",
      schema: kebabSetupSchema,
      handler: async (args) => handleKebabSetup(args),
      destructive: false,
      openWorld: false,
    }),
    defineTool({
      name: "skill_templates_list",
      title: "List ritual templates",
      description:
        "List the ritual skill templates that ship with Doggybrain (remember, morning brief, meeting prep, weekly review, read later, hand off) and whether each is installed.",
      schema: skillTemplatesListSchema,
      handler: async () => handleSkillTemplatesList(),
      destructive: false,
      openWorld: false,
    }),
    defineTool({
      name: "skill_template_install",
      title: "Install a ritual template",
      description:
        "Install (or update) one ritual skill template into the user's skills library. Only after the user agreed to it.",
      schema: skillTemplateInstallSchema,
      handler: async (args) => handleSkillTemplateInstall(args),
      destructive: true,
      memoryWrite: true,
      effect: "memory",
      openWorld: false,
    }),
  ],
  // ONB-07: for clients that read server instructions (Claude Code, ChatGPT, Codex).
  // The skills connector adds its own block (the skill catalogue), so the
  // skills line here stays one sentence.
  instructions: () => contextInstructions(currentVaultLayout()),
  // A-04: the "setup" prompt follows kebab_setup; the projections
  // (/api/projections/*, profiles and contract) follow my_context.
  channelGates: { prompts: ["kebab_setup"], projections: ["my_context"] },
  // ONB-02: the same guided setup as an MCP prompt (slash command in Claude Desktop / Claude Code).
  registerPrompts: (serverUnknown) => {
    const server = serverUnknown as {
      registerPrompt: (
        name: string,
        config: { title?: string; description: string },
        handler: () => Promise<{
          messages: { role: "user"; content: { type: "text"; text: string } }[];
        }>
      ) => void;
    };
    server.registerPrompt(
      "setup",
      {
        title: "Set up Doggybrain",
        description: "Guided setup: interview, profile, rituals, connectors, the Doggybrain skill.",
      },
      async () => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `${SETUP_PHRASE}. Call kebab_setup and guide me through each step.`,
            },
          },
        ],
      })
    );
  },
};
