/**
 * Lot M2 (docs/specs/mcp-first-cdc.md §2.4, PRM-03, PRM-04) — the MCP
 * server instructions: role line, then the permanent rules, then the
 * connectors; 4 000 characters at most; cut in order (catalogue, other
 * connectors, context), never the role line nor the rules.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetKVStoreCache } from "@/core/kv-store";
import {
  LEFT_OUT_NOTE,
  SAFETY_BLOCK,
  SAFETY_LINES,
  MAX_SERVER_INSTRUCTIONS_CHARS,
  assembleServerInstructions,
  type InstructionPart,
} from "@/core/server-instructions";
import { RULES_HEADER, rulesBlock, type PermanentRule } from "@/core/permanent-rules";
import { CONTEXT_INSTRUCTIONS } from "@/connectors/context/manifest";
import { HOUSE_INSTRUCTIONS } from "@/connectors/house/manifest";
import { buildSkillsInstructions } from "@/connectors/skills/lib/library";
import { _resetSkillsCacheForTests, createSkill, listSkills } from "@/connectors/skills/store";

let tmp = "";
const prev = process.env.MYMCP_KV_PATH;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "doggybrain-instr-"));
  process.env.MYMCP_KV_PATH = path.join(tmp, "kv.json");
  resetKVStoreCache();
  _resetSkillsCacheForTests();
});

afterEach(async () => {
  if (prev === undefined) delete process.env.MYMCP_KV_PATH;
  else process.env.MYMCP_KV_PATH = prev;
  resetKVStoreCache();
  _resetSkillsCacheForTests();
  await fs.rm(tmp, { recursive: true, force: true });
});

const rule = (i: number, text: string): PermanentRule => ({
  id: `rul_${String(i).padStart(12, "0")}`,
  text,
  scope: "all",
  active: true,
  author: { label: "Owner (dashboard)" },
  createdAt: "t",
  updatedAt: "t",
});

const ROLE = 'You work as Ana\'s chief of staff. Ana calls this role "Captain".';

function catalogue(): InstructionPart {
  return {
    id: "skills",
    text: buildSkillsInstructions(null),
    shrink: (max) => buildSkillsInstructions(null, max),
  };
}

async function seedSkills(n: number, descLength = 190) {
  for (let i = 0; i < n; i++) {
    await createSkill({
      name: `skill-${String(i).padStart(2, "0")}`,
      description: `${"Long description ".repeat(20)}`.slice(0, descLength),
      content: "Do it.",
      source: { type: "inline" },
    });
  }
  await listSkills(); // warm the sync cache
}

describe("PRM-03 / PRM-04 — the instructions", () => {
  it("without rules and under the cap, the text is the parts joined as before (XMF-01)", () => {
    const parts = [
      { id: "context", text: CONTEXT_INSTRUCTIONS },
      { id: "house", text: HOUSE_INSTRUCTIONS },
    ];
    expect(assembleServerInstructions({ roleLine: null, rulesBlock: null, parts })).toBe(
      [CONTEXT_INSTRUCTIONS, HOUSE_INSTRUCTIONS].join("\n\n")
    );
    expect(assembleServerInstructions({ roleLine: ROLE, rulesBlock: null, parts })).toBe(
      [ROLE, CONTEXT_INSTRUCTIONS, HOUSE_INSTRUCTIONS].join("\n\n")
    );
    expect(assembleServerInstructions({ roleLine: null, rulesBlock: null, parts: [] })).toBeNull();
  });

  it("the rules come right after the role line, before any connector", () => {
    const block = rulesBlock([rule(1, "Never use the em dash character.")])!;
    const text = assembleServerInstructions({
      roleLine: ROLE,
      rulesBlock: block,
      parts: [{ id: "context", text: CONTEXT_INSTRUCTIONS }],
    })!;
    expect(
      text.startsWith(`${ROLE}\n\n${RULES_HEADER}\n- Never use the em dash character.\n\n`)
    ).toBe(true);
    expect(text.indexOf(RULES_HEADER)).toBeLessThan(text.indexOf("Doggybrain is the user's"));
  });

  it("60 long skills: the rules stay, the catalogue is cut with its pointer, total ≤ 4000", async () => {
    await seedSkills(60);
    const full = buildSkillsInstructions(null);
    expect(full.length).toBeGreaterThan(MAX_SERVER_INSTRUCTIONS_CHARS);
    const rules = Array.from({ length: 5 }, (_, i) => rule(i, `${i} ${"r".repeat(196)}.`));
    const block = rulesBlock(rules)!;
    expect(block.length).toBeLessThanOrEqual(1200);
    const text = assembleServerInstructions({
      roleLine: ROLE,
      rulesBlock: block,
      parts: [
        { id: "context", text: CONTEXT_INSTRUCTIONS },
        { id: "house", text: HOUSE_INSTRUCTIONS },
        catalogue(),
      ],
    })!;
    expect(text.length).toBeLessThanOrEqual(MAX_SERVER_INSTRUCTIONS_CHARS);
    expect(text).toContain(block);
    expect(text.startsWith(ROLE)).toBe(true);
    expect(text).toContain(CONTEXT_INSTRUCTIONS);
    expect(text).toContain(HOUSE_INSTRUCTIONS);
    expect(text).toMatch(/- … and \d+ more: call skills_list\./);
    expect(text).not.toContain(LEFT_OUT_NOTE);
  });

  it("no rules, a long catalogue: the cap applies too (announced), the catalogue shrinks first", async () => {
    await seedSkills(40);
    const text = assembleServerInstructions({
      roleLine: null,
      rulesBlock: null,
      parts: [{ id: "context", text: CONTEXT_INSTRUCTIONS }, catalogue()],
    })!;
    expect(text.length).toBeLessThanOrEqual(MAX_SERVER_INSTRUCTIONS_CHARS);
    expect(text.startsWith(CONTEXT_INSTRUCTIONS)).toBe(true);
    expect(text).toMatch(/and \d+ more: call skills_list/);
  });

  it("cut order: catalogue, then the other connectors, then the context; never role nor rules", () => {
    const big = (id: string, n: number): InstructionPart => ({
      id,
      text: `[${id}]${"x".repeat(n)}`,
    });
    const shrinkable: InstructionPart = {
      id: "skills",
      text: "s".repeat(2500),
      shrink: (max) => (max >= 50 ? "short catalogue: call skills_list" : ""),
    };
    const block = rulesBlock([rule(1, "Be brief.")])!;
    // Catalogue alone is enough.
    let text = assembleServerInstructions({
      roleLine: ROLE,
      rulesBlock: block,
      parts: [big("context", 1000), big("house", 1000), shrinkable],
    })!;
    expect(text).toContain("short catalogue");
    expect(text).toContain("[house]");
    expect(text).not.toContain(LEFT_OUT_NOTE);
    // Then the other connectors go, and a last line says what to call.
    text = assembleServerInstructions({
      roleLine: ROLE,
      rulesBlock: block,
      parts: [big("context", 600), big("house", 700), big("vault", 700), shrinkable],
      max: 1800,
    })!;
    expect(text.length).toBeLessThanOrEqual(1800);
    expect(text).toContain(ROLE);
    expect(text).toContain(block);
    expect(text).toContain("[context]");
    expect(text).not.toContain("[vault]");
    expect(text).toContain("[house]");
    expect(text.endsWith(LEFT_OUT_NOTE)).toBe(true);
    // Then the context block.
    text = assembleServerInstructions({
      roleLine: ROLE,
      rulesBlock: block,
      parts: [big("context", 1000), big("house", 700), shrinkable],
      max: 500,
    })!;
    expect(text).toContain(ROLE);
    expect(text).toContain(block);
    expect(text).not.toContain("[context]");
    expect(text).not.toContain("[house]");
  });
});

describe("Lot M2 review — finding 5: a safety floor under the cap", () => {
  const count = (hay: string, needle: string) => hay.split(needle).length - 1;
  // The longest role line: an owner name and a profile name at their
  // limits, a role of 80 characters.
  const owner = "O".repeat(100);
  const MAX_ROLE = `You work as ${owner}'s ${"r".repeat(80)}. ${owner} calls this role "${"n".repeat(60)}".`;
  // The largest rules block: 10 rules, 1 200 characters.
  const MAX_RULES = rulesBlock(
    Array.from({ length: 10 }, (_, i) => rule(i, `${i} ${"word ".repeat(22)}end.`.slice(0, 111)))
  )!;

  it("the context block cut: the safety lines are pinned right after the rules, once", () => {
    expect(MAX_RULES.length).toBeLessThanOrEqual(1200);
    const text = assembleServerInstructions({
      roleLine: MAX_ROLE,
      rulesBlock: MAX_RULES,
      parts: [
        { id: "context", text: `${CONTEXT_INSTRUCTIONS}\n${"c".repeat(3000)}` },
        { id: "house", text: HOUSE_INSTRUCTIONS },
      ],
    })!;
    expect(text.length).toBeLessThanOrEqual(MAX_SERVER_INSTRUCTIONS_CHARS);
    expect(text.startsWith(`${MAX_ROLE}\n\n${MAX_RULES}\n\n${SAFETY_BLOCK}`)).toBe(true);
    for (const line of SAFETY_LINES) expect(count(text, line)).toBe(1);
  });

  it("the context block kept: the safety lines are in it, never twice", () => {
    const text = assembleServerInstructions({
      roleLine: MAX_ROLE,
      rulesBlock: MAX_RULES,
      parts: [{ id: "context", text: CONTEXT_INSTRUCTIONS }],
    })!;
    expect(text).toBe([MAX_ROLE, MAX_RULES, CONTEXT_INSTRUCTIONS].join("\n\n"));
    for (const line of SAFETY_LINES) expect(count(text, line)).toBe(1);
  });
});
