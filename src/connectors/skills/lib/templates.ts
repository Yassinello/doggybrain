/**
 * Kebab House phase 0 — ritual templates (RIT-01..04).
 *
 * Templates are public, generic Agent Skills shipped with the app
 * (`content/skill-templates/<name>/SKILL.md`, inlined into
 * `templates.generated.ts` so serverless bundles always carry them).
 * Installing one goes through the regular import path (planImport →
 * applyImport): same parsing, versioning and update-instead-of-duplicate.
 *
 * Installing never touches other skills — in particular the pre-phase-0
 * starter skills a user may already have stay as they are (RIT-04).
 */

import { parseFrontmatter } from "@/core/frontmatter";
import { getSkillFiles, listSkills, type Skill, type SkillVersionMetaInput } from "../store";
import { MAX_TAGS, parseSkillMd, toKebabId } from "./bundle";
import { sha256Hex } from "./template-files";
import { applyImport, planImport } from "./importer";
import { SKILL_TEMPLATE_SOURCES } from "./templates.generated";

/** Tag carried by every ritual template (drives per-token tag scope, RIT-03). */
export const RITUALS_TAG = "rituals";

/** Display order; templates not listed here follow alphabetically. */
const ORDER = [
  "remember",
  "morning-brief",
  "meeting-prep",
  "weekly-review",
  "read-later",
  "handoff",
  // COS-04 (personal brain lot E): unattended rituals of a chief of staff.
  "chief-of-staff-brief",
  "chief-of-staff-review",
  // Lot M3 (AUD-01): on demand, not a ritual (see unattended-templates.ts).
  "usage-audit",
];

export interface SkillTemplate {
  /** Agent Skills name (`morning-brief`). */
  name: string;
  /** Doggybrain id it installs as (`morning_brief`). */
  id: string;
  title: string;
  description: string;
  /** One benefit sentence for humans (`metadata.summary`); the description is for the model. */
  summary: string;
  /** What the user says to start it (`metadata.example`), e.g. "Morning brief". */
  example: string;
  icon: string;
  tags: string[];
  /** Instructions (SKILL.md body without frontmatter). */
  body: string;
  /** Raw SKILL.md, fed to the importer. */
  skillMd: string;
  /**
   * Lot M3 (AUD-02, owner's decision 7): the files shipped with the template
   * (path → content), e.g. the read-only script of `usage-audit`. Trusted
   * because they ship with Doggybrain (reviewed, versioned in the
   * repository); they come only from the generated module, never from a
   * caller. An AI-written skill still cannot bundle a script (PRP-03).
   */
  files: Readonly<Record<string, string>>;
}

/** A string field of the SKILL.md `metadata` block (trimmed), else `fallback`. */
function metaString(skillMd: string, key: string, fallback: string): string {
  const meta = parseFrontmatter(skillMd).meta.metadata;
  const v = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[key] : undefined;
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

function loadTemplates(): SkillTemplate[] {
  const out = SKILL_TEMPLATE_SOURCES.map((src): SkillTemplate => {
    const parsed = parseSkillMd(src.skillMd);
    const name = parsed.name ?? src.folder;
    const tags = parsed.tags.includes(RITUALS_TAG) ? parsed.tags : [RITUALS_TAG, ...parsed.tags];
    return {
      name,
      id: toKebabId(name),
      title: parsed.title ?? name,
      description: parsed.description,
      summary: metaString(src.skillMd, "summary", parsed.description),
      example: metaString(src.skillMd, "example", parsed.title ?? name),
      icon: metaString(src.skillMd, "icon", "✨"),
      tags,
      body: parsed.body,
      skillMd: src.skillMd,
      files: src.files ?? {},
    };
  });
  const rank = (n: string) => {
    const i = ORDER.indexOf(n);
    return i === -1 ? ORDER.length : i;
  };
  return out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

let cache: SkillTemplate[] | null = null;

export function listSkillTemplates(): SkillTemplate[] {
  if (!cache) cache = loadTemplates();
  return cache;
}

/** Accepts the Agent Skills name (`morning-brief`) or the Doggybrain id (`morning_brief`). */
function findSkillTemplate(nameOrId: string): SkillTemplate | null {
  const id = toKebabId(nameOrId);
  return listSkillTemplates().find((t) => t.id === id) ?? null;
}

// ── Install status ──────────────────────────────────────────────────────

/**
 * - `available`: no skill with this id yet.
 * - `installed`: the skill matches the template (instructions, description, tags).
 * - `modified`: a skill with this id exists but differs (edited by the user,
 *   or an older template version). Installing again saves a new version.
 */
export type TemplateStatus = "available" | "installed" | "modified";

function statusOf(t: SkillTemplate, existing: Skill[]): TemplateStatus {
  const s = existing.find((x) => x.id === t.id);
  if (!s) return "available";
  const same =
    s.content.trim() === t.body.trim() &&
    s.description.trim() === t.description.trim() &&
    t.tags.every((tag) => (s.tags ?? []).includes(tag));
  return same ? "installed" : "modified";
}

/**
 * Lot M3 (security review): a template that ships files is installed only
 * when the store holds exactly those paths with the same SHA-256 (a
 * template without files keeps its historical check: the skill's own
 * files are the owner's).
 */
async function sameFiles(t: SkillTemplate): Promise<boolean> {
  const paths = Object.keys(t.files).sort();
  if (paths.length === 0) return true;
  const stored = await getSkillFiles(t.id);
  const have = Object.keys(stored).sort();
  return (
    have.length === paths.length &&
    have.every((p, i) => p === paths[i] && sha256Hex(stored[p]!) === sha256Hex(t.files[p]!))
  );
}

async function statusWithFiles(t: SkillTemplate, existing: Skill[]): Promise<TemplateStatus> {
  const status = statusOf(t, existing);
  if (status !== "installed" || Object.keys(t.files).length === 0) return status;
  try {
    return (await sameFiles(t)) ? "installed" : "modified";
  } catch {
    // silent-swallow-ok: files that cannot be read are not the template's (reinstall offered).
    return "modified";
  }
}

export interface TemplateCatalogEntry {
  id: string; // Agent Skills name — the stable template identifier in the API
  name: string;
  skillId: string;
  title: string;
  /** For the model (when to use it). Show `summary` and `example` to humans instead. */
  description: string;
  /** One benefit sentence for humans. */
  summary: string;
  /** What the user says to start it, e.g. "Morning brief". */
  example: string;
  icon: string;
  tags: string[];
  status: TemplateStatus;
  installed: boolean;
}

/** Templates + install status against the current store (status `available` if KV is unreadable). */
export async function templateCatalog(): Promise<TemplateCatalogEntry[]> {
  let existing: Skill[] = [];
  try {
    existing = await listSkills();
  } catch {
    // silent-swallow-ok: the catalogue stays usable without KV; every template then reads "available"
    existing = [];
  }
  const statuses = await Promise.all(listSkillTemplates().map((t) => statusWithFiles(t, existing)));
  return listSkillTemplates().map((t, i) => {
    const status = statuses[i]!;
    return {
      id: t.name,
      name: t.name,
      skillId: t.id,
      title: t.title,
      description: t.description,
      summary: t.summary,
      example: t.example,
      icon: t.icon,
      tags: t.tags,
      status,
      installed: status !== "available",
    };
  });
}

// ── Install ─────────────────────────────────────────────────────────────

export type InstallTemplateResult =
  | { ok: true; id: string; name: string; action: "created" | "updated" | "unchanged" }
  | { ok: false; error: string; status: 400 | 404 | 500 };

/**
 * Install (or update) one template through the regular import path.
 * Idempotent: an up-to-date install is a no-op (no new version). An update
 * keeps the user's display name, bundled files and extra tags.
 */
export async function installSkillTemplate(
  nameOrId: string,
  /** MCP-08: the author of the saved version ("template via <client>"). */
  meta: SkillVersionMetaInput = {}
): Promise<InstallTemplateResult> {
  const t = findSkillTemplate(nameOrId);
  if (!t) return { ok: false, error: "Unknown template", status: 404 };

  const existing = await listSkills();
  if ((await statusWithFiles(t, existing)) === "installed") {
    return { ok: true, id: t.id, name: t.name, action: "unchanged" };
  }

  const plan = await planImport({ skillMd: t.skillMd });
  if (!plan.ok) return { ok: false, error: plan.error, status: 400 };
  const match = existing.find((s) => s.id === t.id);
  // Lot M3: a template's shipped files replace the skill's files (only here:
  // they come from the generated module, never from the caller).
  const shipped = Object.keys(t.files).length > 0;
  const items = plan.items.map((it) => {
    const withFiles = shipped ? { ...it, files: { ...t.files }, keepFiles: false } : it;
    if (!match) return withFiles;
    const extra = (match.tags ?? []).filter((tag) => !it.tags.includes(tag));
    return { ...withFiles, title: match.name, tags: [...it.tags, ...extra].slice(0, MAX_TAGS) };
  });

  const [result] = await applyImport(items, meta);
  if (!result) return { ok: false, error: "Nothing to install", status: 500 };
  if (result.error) return { ok: false, error: result.error, status: 500 };
  return { ok: true, id: result.id, name: result.name, action: result.action };
}
