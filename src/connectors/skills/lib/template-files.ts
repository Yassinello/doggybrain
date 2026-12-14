/**
 * Lot M3 security review (decision 7): the files a skill template ships
 * (e.g. the read-only script of `usage-audit`) come from the generated
 * module only — reviewed and versioned in this repository — never from
 * the writable skill store.
 *
 *   - `skill_read_file` serves these paths from here, whatever the store holds;
 *   - `audit_propose {action: "script"}` gives the script with its SHA-256,
 *     which the skill checks before running it;
 *   - no AI write (skill_save, skill_propose, an Inbox accept, audit_propose)
 *     may set the bundled files of a skill whose id is such a template's:
 *     only `skill_template_install` does (`templateFilesRefusal`).
 */
import { createHash } from "node:crypto";
import { parseSkillMd, toKebabId } from "./bundle";
import { SKILL_TEMPLATE_SOURCES } from "./templates.generated";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

let byId: Map<string, { name: string; files: Readonly<Record<string, string>> }> | null = null;

function index() {
  if (!byId) {
    byId = new Map();
    for (const src of SKILL_TEMPLATE_SOURCES) {
      if (!src.files || Object.keys(src.files).length === 0) continue;
      const name = parseSkillMd(src.skillMd).name ?? src.folder;
      byId.set(toKebabId(name), { name, files: src.files });
    }
  }
  return byId;
}

/** The files shipped by the template whose skill id is `skillId` (null: none, or not a template). */
export function templateShippedFiles(skillId: string): Readonly<Record<string, string>> | null {
  return index().get(skillId)?.files ?? null;
}

/** One shipped file with its SHA-256, by template name or skill id. */
export function templateShippedFile(
  nameOrId: string,
  path: string
): { path: string; content: string; sha256: string } | null {
  const files = templateShippedFiles(toKebabId(nameOrId));
  const content = files?.[path];
  if (content === undefined) return null;
  return { path, content, sha256: sha256Hex(content) };
}

/**
 * Why an AI-originated change may not carry `files` for the skill named
 * `name` (null: it may). Any files map counts — adding, changing or
 * removing: a skill with a template's id keeps the template's files,
 * which only `skill_template_install` sets.
 */
export function templateFilesRefusal(
  name: string,
  files: Record<string, string> | null | undefined
): string | null {
  if (files === null || files === undefined) return null;
  const t = index().get(toKebabId(name));
  if (!t) return null;
  return `Skill "${t.name}" is a Doggybrain template that ships its own files: they cannot be added, changed or removed by an AI client. Send the change without files (the shipped files are kept), or ask the owner to reinstall the template.`;
}
