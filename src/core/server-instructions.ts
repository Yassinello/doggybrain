/**
 * Lot M2 (docs/specs/mcp-first-cdc.md §2.4, PRM-03, PRM-04) — the MCP
 * server instructions (`initialize.instructions`), assembled:
 *
 *   1. the role line of the caller's profile (PRF-13), when it has a role;
 *   2. the owner's permanent rules for the caller's profile (PRM-03);
 *   3. each in-scope connector's contribution, in registry order.
 *
 * The whole text is capped at 4 000 characters for every client (Claude
 * Code keeps 4 096). Over it, cuts happen in this order: the skills
 * catalogue shortens itself first (it ends with "… and N more: call
 * skills_list"), then the other connectors' blocks are left out (last
 * first), then the context block; a last line then says what to call for
 * the rest. The role line and the rules are never cut (the rules have their
 * own budget, refused when a rule is added, src/core/permanent-rules.ts).
 *
 * Under the cap and without rules, the text is exactly what it was before
 * lot M2: the parts joined by a blank line.
 */

export const MAX_SERVER_INSTRUCTIONS_CHARS = 4000;

const SEP = "\n\n";

/** Said once anything but the catalogue had to be left out. */
export const LEFT_OUT_NOTE =
  "(Some instructions were left out to stay under 4000 characters: call my_context and skills_list for the rest.)";

export interface InstructionPart {
  /** The connector id (`skills` is the catalogue, `context` the context block). */
  id: string;
  text: string;
  /** The same contribution within `maxChars` (the catalogue only). */
  shrink?: ((maxChars: number) => string) | undefined;
}

const CATALOGUE = "skills";
const CONTEXT = "context";

export function assembleServerInstructions(input: {
  roleLine: string | null;
  rulesBlock: string | null;
  parts: readonly InstructionPart[];
  max?: number;
}): string | null {
  const max = input.max ?? MAX_SERVER_INSTRUCTIONS_CHARS;
  const fixed = [input.roleLine, input.rulesBlock].filter((x): x is string => Boolean(x));
  let parts = input.parts.filter((p) => p.text).map((p) => ({ ...p }));
  let leftOut = false;
  const render = (list = parts) =>
    [...fixed, ...list.map((p) => p.text), ...(leftOut ? [LEFT_OUT_NOTE] : [])].join(SEP);
  const over = () => render().length > max;

  if (fixed.length === 0 && parts.length === 0) return null;
  if (!over()) return render();

  const shrinkCatalogue = () => {
    const i = parts.findIndex((p) => p.id === CATALOGUE);
    if (i === -1) return;
    const p = parts[i]!;
    const others = parts.filter((_, j) => j !== i);
    const room = max - render(others).length - SEP.length;
    const text = room > 0 && p.shrink ? p.shrink(room) : "";
    if (text && text.length <= room) {
      parts[i] = { ...p, text };
    } else {
      parts = others;
    }
  };

  // 1. The catalogue.
  shrinkCatalogue();
  // 2. The other connectors, last first.
  while (over()) {
    const i = parts.map((p) => p.id).findLastIndex((id) => id !== CATALOGUE && id !== CONTEXT);
    if (i === -1) break;
    parts = parts.filter((_, j) => j !== i);
    leftOut = true;
    shrinkCatalogue();
  }
  // 3. The context block.
  if (over() && parts.some((p) => p.id === CONTEXT)) {
    parts = parts.filter((p) => p.id !== CONTEXT);
    leftOut = true;
    shrinkCatalogue();
  }
  // Never the role line nor the rules.
  if (over()) parts = parts.filter((p) => p.id !== CATALOGUE);
  return render();
}
