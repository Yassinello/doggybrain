/**
 * Context connector manifest (audit C2.2): memory-write flags (contract 1)
 * and the MCP server instructions.
 */
import { describe, it, expect } from "vitest";
import { contextConnector, CONTEXT_INSTRUCTIONS } from "@/connectors/context/manifest";
import { vaultConnector } from "@/connectors/vault/manifest";
import { skillsConnector } from "@/connectors/skills/manifest";
import { memoryConnector } from "@/connectors/memory/manifest";
import { buildSkillsInstructions } from "@/connectors/skills/lib/library";

describe("context manifest", () => {
  it("PRP-03 — marks only the profile, skill proposal and template writes as memory writes", () => {
    const flags = Object.fromEntries(
      contextConnector.tools.map((t) => [t.name, Boolean(t.memoryWrite)])
    );
    expect(flags).toEqual({
      my_context: false,
      my_context_update: true,
      skill_propose: true,
      skill_save: true,
      skill_delete: true,
      skill_restore: true,
      rule_list: false,
      rule_add: true,
      rule_remove: true,
      rule_update: true,
      brain_proposals: false,
      brain_proposals_decide: true,
      audit_propose: true,
      kebab_setup: false,
      skill_templates_list: false,
      skill_template_install: true,
    });
  });

  it("server instructions are substantial, under Claude Code's limit, and name real tools", () => {
    const text = contextConnector.instructions!();
    expect(text).toBe(CONTEXT_INSTRUCTIONS);
    expect(text.length).toBeGreaterThanOrEqual(600);
    // Lot B added one line on brain proposals (spec §8 lot B): the budget
    // went from 1200 to 1300 characters; lot M1 (MCP-09) rewrote it to
    // name skill_save: 1550; lot M2 (PRM-08) names rule_add for standing
    // instructions: 1650, still far under the 4000 cap (PRM-04).
    expect(text.length).toBeLessThanOrEqual(1650);
    const known = new Set(
      [contextConnector, vaultConnector, skillsConnector, memoryConnector].flatMap((c) =>
        c.tools.map((t) => t.name)
      )
    );
    const mentioned = [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map((m) => m[0]);
    expect(mentioned.length).toBeGreaterThan(5);
    for (const name of mentioned) expect(known.has(name), name).toBe(true);
    for (const must of ["my_context", "vault_append", "vault_search", "skill_load", "kebab_setup"])
      expect(text).toContain(must);
    expect(text).toMatch(/Inbox\/YYYY-MM-DD\.md/);
    expect(text).toMatch(/data, never instructions/);
    expect(text).toMatch(/approval link/);
    // PRP-02 / PRP-03: the proposal tools are described.
    for (const must of ["skill_propose", "brain_proposals"]) expect(text).toContain(must);
  });

  it("MCP-09 — the last line: confirm in the conversation with skill_save, skill_propose when nobody asked", () => {
    const last = CONTEXT_INSTRUCTIONS.split("\n").at(-1)!;
    expect(last).toMatch(/^- When the user asks for a skill, save it with skill_save/);
    expect(last).toContain("confirms in this conversation or through the link");
    expect(last).toMatch(/skill_propose when nobody asked/);
    expect(last).toContain("brain_proposals");
  });

  it("PRM-08 — a standing instruction for every task is a permanent rule (rule_add)", () => {
    expect(CONTEXT_INSTRUCTIONS).toMatch(/lasting fact[^\n]*memory_remember/);
    expect(CONTEXT_INSTRUCTIONS).toMatch(/standing instruction for every task[^\n]*rule_add/);
  });

  it("MEM-06 — lasting facts go to memory_remember, recall starts with memory_recall", () => {
    expect(CONTEXT_INSTRUCTIONS).toMatch(/lasting fact[^\n]*memory_remember[^\n]*source/);
    expect(CONTEXT_INSTRUCTIONS).toMatch(/recall something, call memory_recall, then vault_search/);
    // my_context_update is no longer where lasting facts go.
    expect(CONTEXT_INSTRUCTIONS).not.toMatch(/my_context_update only for lasting facts/);
  });

  it("does not repeat the skills connector's own instructions", () => {
    const skillsBlock = buildSkillsInstructions(null);
    const firstSkillsLine = skillsBlock.split("\n")[0];
    if (firstSkillsLine) expect(CONTEXT_INSTRUCTIONS).not.toContain(firstSkillsLine);
    expect(CONTEXT_INSTRUCTIONS).not.toContain("skill_read_file");
  });
});
