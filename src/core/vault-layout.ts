/**
 * Vault spec, lot C (LAY-01, LAY-02) — the vault layout: which folder holds
 * what. The ONE place that names the system folders of the vault; the
 * security zones (`vault-zones.ts`), the memory, the presets, the server
 * instructions, the skills, `save_article` and the `.dbrain` export all
 * take a `VaultLayout` derived from here (a contract test, `layout-literals`,
 * keeps the folder names out of every other source file).
 *
 * Pure module (no KV, no config): importable by client components. The
 * tenant's layout is read by `getVaultLayout()` (`./vault-layout-store.ts`),
 * from the setting `settings:vaultLayout`, the variable
 * `KEBAB_VAULT_SYSTEM_DIR` (wins for `systemDir`) and the existing profile
 * path setting (`settings:contextPath` / `KEBAB_CONTEXT_PATH`).
 *
 * Defaults (hard constraint of the spec): an instance without a stored
 * layout keeps the folders it always had (`systemDir = ""`: `Memory/`,
 * `Agents/`, `System/context.md`, `Inbox/`, `Veille/`). A new instance and a
 * new cloud tenant start from `_brain/` (owner's decisions 1 and 9): their
 * layout is written when they are created (`seedNewVaultLayout`).
 */
import { normalizeZonePath, VaultZonePathError } from "./vault-zones";

export interface VaultLayout {
  /** "" (the vault root: the classic folders) or a folder such as "_brain/". */
  systemDir: string;
  /** Remembered facts (`memory_remember`), reserved (rule 7, B-01). */
  memoryDir: string;
  /** The work folders of Asks first agents (rule 8). */
  agentsDir: string;
  /** The profile note (vault mode), reserved (rule 7, B-01). */
  contextPath: string;
  /** Today's notes (`YYYY-MM-DD.md`): server instructions and rituals. */
  dailyDir: string;
  /** Default folder of `save_article`. */
  articlesDir: string;
  /** Sources (provenance, lot G; file cards, lot F); null = none. */
  sourcesDir: string | null;
  /** Default folder of files kept in the vault (lot F). */
  attachmentsDir: string;
}

/** What `settings:vaultLayout` holds: `systemDir` and the fields set explicitly. */
export type StoredVaultLayout = Partial<Omit<VaultLayout, "contextPath">>;

/** The folder fields of a layout (all but `contextPath`). */
export const LAYOUT_FOLDER_FIELDS = [
  "systemDir",
  "memoryDir",
  "agentsDir",
  "dailyDir",
  "articlesDir",
  "sourcesDir",
  "attachmentsDir",
] as const;
export type LayoutFolderField = (typeof LAYOUT_FOLDER_FIELDS)[number];

/**
 * The instance (or tenant) setting that holds the layout. Absent = an
 * existing instance: the folders it always had.
 */
export const VAULT_LAYOUT_KV_KEY = "settings:vaultLayout";

/** Decision 1: the system folder proposed to every instance (visible, sorted first). */
export const BRAIN_SYSTEM_DIR = "_brain/";

/** Default vault path of the profile note of an instance without a system folder. */
export const DEFAULT_CONTEXT_PATH = "System/context.md";

/** The folders of an instance without a system folder (what every instance had before lot C). */
const CLASSIC = {
  memoryDir: "Memory/",
  agentsDir: "Agents/",
  attachmentsDir: "Files/",
} as const;

/** The user's own folders: the same whatever the system folder. */
const DEFAULT_DAILY_DIR = "Inbox/";
const DEFAULT_ARTICLES_DIR = "Veille/";

/** The layout `systemDir` gives when nothing else is set. */
export function deriveLayout(systemDir: string): VaultLayout {
  if (systemDir === "") {
    return {
      systemDir: "",
      memoryDir: CLASSIC.memoryDir,
      agentsDir: CLASSIC.agentsDir,
      contextPath: DEFAULT_CONTEXT_PATH,
      dailyDir: DEFAULT_DAILY_DIR,
      articlesDir: DEFAULT_ARTICLES_DIR,
      sourcesDir: null,
      attachmentsDir: CLASSIC.attachmentsDir,
    };
  }
  return {
    systemDir,
    memoryDir: `${systemDir}memory/`,
    agentsDir: `${systemDir}agents/`,
    contextPath: `${systemDir}context.md`,
    dailyDir: DEFAULT_DAILY_DIR,
    articlesDir: DEFAULT_ARTICLES_DIR,
    sourcesDir: null,
    attachmentsDir: `${systemDir}files/`,
  };
}

/** The layout of an existing instance that never chose one: today's folders. */
export const DEFAULT_LAYOUT: VaultLayout = Object.freeze(deriveLayout(""));

/** The layout a new instance or a new cloud tenant starts from (decisions 1 and 9). */
export const NEW_INSTANCE_LAYOUT: StoredVaultLayout = Object.freeze({
  systemDir: BRAIN_SYSTEM_DIR,
});

/**
 * The effective layout: `env.systemDir` (`KEBAB_VAULT_SYSTEM_DIR`) wins over
 * the stored `systemDir`; a field set explicitly wins over the derivation;
 * `contextPath` is the existing profile path setting when there is one.
 */
export function resolveLayout(
  stored: StoredVaultLayout | null | undefined,
  env: { systemDir?: string | null; contextPath?: string | null } = {}
): VaultLayout {
  const systemDir = env.systemDir ?? stored?.systemDir ?? "";
  const base = deriveLayout(systemDir);
  const out: VaultLayout = { ...base };
  if (stored) {
    for (const f of LAYOUT_FOLDER_FIELDS) {
      if (f === "systemDir") continue;
      const v = stored[f];
      if (v === undefined) continue;
      if (f === "sourcesDir") out.sourcesDir = v;
      else if (typeof v === "string") out[f] = v;
    }
  }
  if (env.contextPath) out.contextPath = env.contextPath;
  return out;
}

/** A folder as stored: normalised, with its trailing slash ("" for the root). */
export function normalizeLayoutFolder(folder: string): string {
  const n = normalizeZonePath(folder.trim());
  if (n === "") return "";
  return n.endsWith("/") ? n : `${n}/`;
}

/**
 * `KEBAB_VAULT_SYSTEM_DIR`: unset or empty → null (no override); "/" → the
 * root (""); otherwise the folder, normalised. An invalid value (a dot
 * folder, `..`) is ignored, never "fixed" into another folder.
 */
export function parseSystemDirEnv(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const v = raw.trim();
  if (v === "") return null;
  if (v === "/") return "";
  try {
    const n = normalizeLayoutFolder(v);
    if (n.split("/").some((seg) => seg.startsWith("."))) return null;
    return n;
  } catch {
    return null;
  }
}

/** `settings:vaultLayout` as stored, or null when absent or unreadable. */
export function parseStoredLayout(raw: string | null | undefined): StoredVaultLayout | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const out: StoredVaultLayout = {};
  for (const f of LAYOUT_FOLDER_FIELDS) {
    const x = o[f];
    if (f === "sourcesDir" && x === null) {
      out.sourcesDir = null;
      continue;
    }
    if (typeof x !== "string" || x.length > 200) continue;
    try {
      const n = normalizeLayoutFolder(x);
      // A stored folder that would not pass validation is ignored (the
      // derived one serves), never used as is.
      if (n.split("/").some((seg) => seg.startsWith("."))) continue;
      out[f] = n;
    } catch {
      // silent-swallow-ok: an unreadable folder falls back to the derived one.
    }
  }
  return out;
}

export interface LayoutIssue {
  field: keyof VaultLayout;
  message: string;
}

function lower(s: string): string {
  return s.normalize("NFC").toLowerCase();
}

/** `a` is `b` or inside it (folders with a trailing slash), ignoring case. */
function within(a: string, b: string): boolean {
  return lower(a).startsWith(lower(b));
}

const LABELS: Record<keyof VaultLayout, string> = {
  systemDir: "The system folder",
  memoryDir: "The memory folder",
  agentsDir: "The agents folder",
  contextPath: "The profile note",
  dailyDir: "The daily notes folder",
  articlesDir: "The articles folder",
  sourcesDir: "The sources folder",
  attachmentsDir: "The files folder",
};

/**
 * LAY-01 — validate a layout (§3.1). Returns the layout with every path
 * normalised, or the issues: relative paths only; never the root for
 * `memoryDir`, `agentsDir` and `dailyDir`; no segment starting with a dot
 * (Obsidian ignores dot folders, and they sit next to `.git`, `.github`,
 * `.obsidian`, `.trash`); no two folders equal ignoring case; `memoryDir`
 * neither inside nor above `agentsDir`; the profile note and the daily,
 * articles, sources and files folders outside `memoryDir` and `agentsDir`.
 */
export function validateLayout(
  input: VaultLayout
): { ok: true; layout: VaultLayout } | { ok: false; issues: LayoutIssue[] } {
  const issues: LayoutIssue[] = [];
  const out = { ...input };
  const folder = (field: LayoutFolderField, allowRoot: boolean): void => {
    const raw = input[field];
    if (raw === null && field === "sourcesDir") return;
    if (typeof raw !== "string") {
      issues.push({ field, message: `${LABELS[field]} must be a folder.` });
      return;
    }
    if (raw.length > 200) {
      issues.push({ field, message: `${LABELS[field]} is too long.` });
      return;
    }
    if (/^\s*\//.test(raw) && raw.trim() !== "/") {
      issues.push({ field, message: `${LABELS[field]} must be relative to the vault root.` });
      return;
    }
    let n: string;
    try {
      n = raw.trim() === "/" ? "" : normalizeLayoutFolder(raw);
    } catch (err) {
      const why = err instanceof VaultZonePathError ? err.message : "invalid path";
      issues.push({ field, message: `${LABELS[field]}: ${why}.` });
      return;
    }
    if (n === "" && !allowRoot) {
      issues.push({ field, message: `${LABELS[field]} cannot be the vault root.` });
      return;
    }
    if (n.split("/").some((seg) => seg.startsWith("."))) {
      issues.push({
        field,
        message: `${LABELS[field]} cannot start with a dot: Obsidian hides dot folders. Use a name such as ${BRAIN_SYSTEM_DIR}.`,
      });
      return;
    }
    (out as Record<string, unknown>)[field] = n;
  };
  folder("systemDir", true);
  folder("memoryDir", false);
  folder("agentsDir", false);
  folder("dailyDir", false);
  folder("articlesDir", true);
  folder("sourcesDir", false);
  folder("attachmentsDir", false);

  // The profile note: a file path.
  let ctx = "";
  try {
    ctx = typeof input.contextPath === "string" ? normalizeZonePath(input.contextPath.trim()) : "";
    if (ctx === "" || ctx.endsWith("/")) {
      issues.push({ field: "contextPath", message: "The profile note must be a file path." });
    } else if (ctx.split("/").some((seg) => seg.startsWith("."))) {
      issues.push({ field: "contextPath", message: "The profile note cannot be in a dot folder." });
    } else {
      out.contextPath = ctx;
    }
  } catch (err) {
    const why = err instanceof VaultZonePathError ? err.message : "invalid path";
    issues.push({ field: "contextPath", message: `The profile note: ${why}.` });
  }
  if (issues.length > 0) return { ok: false, issues };

  // Relations, ignoring case.
  const named: Array<[LayoutFolderField, string]> = (
    ["memoryDir", "agentsDir", "dailyDir", "articlesDir", "sourcesDir", "attachmentsDir"] as const
  )
    .map((f): [LayoutFolderField, string | null] => [f, out[f]])
    .filter((x): x is [LayoutFolderField, string] => typeof x[1] === "string" && x[1] !== "");
  for (let i = 0; i < named.length; i++) {
    for (let j = i + 1; j < named.length; j++) {
      const [fa, a] = named[i]!;
      const [fb, b] = named[j]!;
      if (lower(a) === lower(b)) {
        issues.push({ field: fb, message: `${LABELS[fb]} is the same as ${lower(LABELS[fa])}.` });
      }
    }
  }
  if (within(out.memoryDir, out.agentsDir) || within(out.agentsDir, out.memoryDir)) {
    issues.push({
      field: "memoryDir",
      message: "The memory folder cannot be inside the agents folder, nor contain it.",
    });
  }
  const reservedFolders: Array<[LayoutFolderField, string]> = [
    ["memoryDir", out.memoryDir],
    ["agentsDir", out.agentsDir],
  ];
  for (const [rf, r] of reservedFolders) {
    if (within(ctx, r)) {
      issues.push({
        field: "contextPath",
        message: `The profile note cannot be inside ${lower(LABELS[rf])}.`,
      });
    }
    for (const f of ["dailyDir", "articlesDir", "sourcesDir", "attachmentsDir"] as const) {
      const v = out[f];
      if (typeof v !== "string") continue;
      if (v === "" ? false : within(v, r) || within(r, v)) {
        issues.push({
          field: f,
          message: `${LABELS[f]} cannot be inside ${lower(LABELS[rf])}, nor contain it.`,
        });
      }
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, layout: out };
}

/** Today's note (`Inbox/YYYY-MM-DD.md`), as the instructions and the rituals name it. */
export function dailyNotePattern(layout: Pick<VaultLayout, "dailyDir">): string {
  return `${layout.dailyDir}YYYY-MM-DD.md`;
}

/**
 * Lot M3 (AUD-04) — the folder of the usage audit reports:
 * `<systemDir>audits/`, and `System/audits/` for an instance without a
 * system folder (next to its profile note). Not a layout field: it follows
 * `systemDir`. Hidden from every AI client (src/core/vault-hidden.ts).
 */
export function auditsDirOf(layout: Pick<VaultLayout, "systemDir">): string {
  return layout.systemDir === "" ? "System/audits/" : `${layout.systemDir}audits/`;
}

/**
 * LAY-04 — the variables every skill can use (`{{vault_daily_dir}}`…),
 * injected after the arguments so an argument can never replace them.
 */
export function layoutSkillVars(layout: VaultLayout): Record<string, string> {
  return {
    vault_system_dir: layout.systemDir || "(vault root)",
    vault_memory_dir: layout.memoryDir,
    vault_agents_dir: layout.agentsDir,
    vault_context_path: layout.contextPath,
    vault_daily_dir: layout.dailyDir,
    vault_daily_note: dailyNotePattern(layout),
    vault_articles_dir: layout.articlesDir || "(vault root)",
    vault_sources_dir: layout.sourcesDir ?? layout.articlesDir ?? "",
    vault_files_dir: layout.attachmentsDir,
  };
}

const LAYOUT_VAR = /\{\{\s*(vault_[a-z_]+)\s*\}\}/g;

/** Replace the `{{vault_…}}` variables of `text` (an unknown one renders empty). */
export function renderLayoutVars(text: string, layout: VaultLayout): string {
  if (!text.includes("{{")) return text;
  const vars = layoutSkillVars(layout);
  return text.replace(LAYOUT_VAR, (_m, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? vars[name]! : ""
  );
}

/** True when `text` still names a `{{vault_…}}` variable. */
export function hasLayoutVars(text: string): boolean {
  return new RegExp(LAYOUT_VAR.source).test(text);
}

/** The agent's work folder in the agents folder (`Agents/<slug>/`). */
export function agentWorkFolder(layout: Pick<VaultLayout, "agentsDir">, slug: string): string {
  return `${layout.agentsDir}${slug}/`;
}

/** The note of a memory subject (`Memory/<slug>.md`). */
export function memoryNotePath(layout: Pick<VaultLayout, "memoryDir">, slug: string): string {
  return `${layout.memoryDir}${slug}.md`;
}

// ── Moves between two layouts (LAY-05) ──────────────────────────────

/** One thing a reorganisation moves: a folder (prefix) or one file. */
export interface LayoutMapping {
  what: "memory" | "agents" | "context" | "daily" | "articles";
  /** Folder (trailing slash) or file path. */
  from: string;
  to: string;
  kind: "folder" | "file";
}

/**
 * What changes between two layouts: the memory and agents folders and the
 * profile note always move with the layout; the daily and articles folders
 * are the user's own and move only when asked (they are offered unchecked).
 */
export function layoutMappings(
  from: VaultLayout,
  to: VaultLayout,
  opts: { moveDaily?: boolean; moveArticles?: boolean } = {}
): LayoutMapping[] {
  const out: LayoutMapping[] = [];
  if (from.memoryDir !== to.memoryDir) {
    out.push({ what: "memory", from: from.memoryDir, to: to.memoryDir, kind: "folder" });
  }
  if (from.agentsDir !== to.agentsDir) {
    out.push({ what: "agents", from: from.agentsDir, to: to.agentsDir, kind: "folder" });
  }
  if (from.contextPath !== to.contextPath) {
    out.push({ what: "context", from: from.contextPath, to: to.contextPath, kind: "file" });
  }
  if (opts.moveDaily && from.dailyDir !== to.dailyDir) {
    out.push({ what: "daily", from: from.dailyDir, to: to.dailyDir, kind: "folder" });
  }
  if (opts.moveArticles && from.articlesDir !== to.articlesDir && from.articlesDir !== "") {
    out.push({ what: "articles", from: from.articlesDir, to: to.articlesDir, kind: "folder" });
  }
  return out;
}

/**
 * `path` starts with the folder `prefix`, ignoring case (the reserved folders
 * are matched case-insensitively, so their moves are too).
 */
function startsWithFolder(path: string, prefix: string): boolean {
  return path.toLowerCase().startsWith(prefix.toLowerCase());
}

/** Where `path` goes under `mappings` (null when no mapping covers it), ignoring case. */
export function mapPath(path: string, mappings: readonly LayoutMapping[]): string | null {
  for (const m of mappings) {
    if (m.kind === "file") {
      const p = path.toLowerCase();
      const from = m.from.toLowerCase();
      if (p === from) return m.to;
      if (`${p}.md` === from) return m.to.replace(/\.md$/, "");
      continue;
    }
    // The rest of the path keeps its own case.
    if (startsWithFolder(path, m.from)) return `${m.to}${path.slice(m.from.length)}`;
  }
  return null;
}

/** A zone folder (trailing slash) under the new layout: prefix rewritten (any case), else unchanged. */
export function mapZoneFolder(folder: string, mappings: readonly LayoutMapping[]): string {
  for (const m of mappings) {
    if (m.kind !== "folder") continue;
    if (startsWithFolder(folder, m.from)) return `${m.to}${folder.slice(m.from.length)}`;
  }
  return folder;
}

/**
 * Mappings chained or swapped (one's destination inside another's source,
 * or the reverse): the order of the moves would decide where a note lands,
 * so such a reorganisation is refused (do it in two steps).
 */
export function chainedMappings(mappings: readonly LayoutMapping[]): LayoutMapping[] {
  const overlap = (a: LayoutMapping, b: LayoutMapping) => {
    const x = a.to.toLowerCase();
    const y = b.from.toLowerCase();
    if (a.kind === "folder" && b.kind === "folder") return x.startsWith(y) || y.startsWith(x);
    if (a.kind === "folder") return y.startsWith(x);
    if (b.kind === "folder") return x.startsWith(y);
    return x === y;
  };
  const out = new Set<LayoutMapping>();
  for (const a of mappings) {
    for (const b of mappings) {
      if (a !== b && overlap(a, b)) {
        out.add(a);
        out.add(b);
      }
    }
  }
  return [...out];
}

/** The layout with `systemDir` changed and every derived field following it. */
export function withSystemDir(
  current: VaultLayout,
  systemDir: string,
  keep: Partial<Pick<VaultLayout, "dailyDir" | "articlesDir" | "sourcesDir">> = {}
): VaultLayout {
  const base = deriveLayout(systemDir);
  return {
    ...base,
    dailyDir: keep.dailyDir ?? current.dailyDir,
    articlesDir: keep.articlesDir ?? current.articlesDir,
    sourcesDir: keep.sourcesDir === undefined ? current.sourcesDir : keep.sourcesDir,
    // A custom profile path stays where it is; the classic one follows the system folder.
    contextPath:
      current.contextPath === deriveLayout(current.systemDir).contextPath
        ? base.contextPath
        : current.contextPath,
  };
}

/** What `settings:vaultLayout` stores for `layout`: `systemDir` + what differs from its derivation. */
export function storedFormOf(layout: VaultLayout): StoredVaultLayout {
  const base = deriveLayout(layout.systemDir);
  const out: StoredVaultLayout = { systemDir: layout.systemDir };
  for (const f of LAYOUT_FOLDER_FIELDS) {
    if (f === "systemDir") continue;
    if (layout[f] !== base[f]) {
      if (f === "sourcesDir") out.sourcesDir = layout.sourcesDir;
      else out[f] = layout[f];
    }
  }
  return out;
}

/** Names of the classic system folders, for the detection of a vault in another layout. */
export function classicLayout(): VaultLayout {
  return deriveLayout("");
}

/**
 * The profile path an instance has without choosing one: the layout's
 * derived path (`System/context.md` without a system folder). A different
 * configured path means the profile is a vault note (vault mode inference).
 */
export function layoutDefaultContextPath(cfg: { vaultLayout?: VaultLayout | undefined }): string {
  return deriveLayout(cfg.vaultLayout?.systemDir ?? "").contextPath;
}

// ── The current layout, for synchronous text (client-safe) ─────────

/**
 * Some modules shape a TEXT with the layout synchronously and are also
 * bundled into client components (the tool access messages, the untrusted
 * framing). They read the layout through this hook, which
 * `vault-layout-store.ts` points at its per-tenant snapshot when the server
 * loads it; until then (and in the browser) it is the default layout.
 */
let source: { layout: () => VaultLayout; zones: () => VaultLayout[] } = {
  layout: () => DEFAULT_LAYOUT,
  zones: () => [DEFAULT_LAYOUT],
};

export function setCurrentLayoutSource(next: typeof source): void {
  source = next;
}

/** The tenant's layout as last loaded on this server (default before any load). */
export function currentLayoutNow(): VaultLayout {
  return source.layout();
}

/** The layouts whose agents folders apply now (two during a reorganisation). */
export function currentZoneLayoutsNow(): VaultLayout[] {
  return source.zones();
}
