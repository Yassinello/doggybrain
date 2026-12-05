/**
 * Vault spec lot C (LAY-05, §3.3) — "Reorganize": move the notes of the
 * vault into a new layout (e.g. `Memory/` → `_brain/memory/`), then switch.
 *
 * 1. **Plan** (`planLayoutMove`, nothing written): every file under a folder
 *    that moves (memory, agents, the profile note; the daily and articles
 *    folders only when asked — they are the user's own), with its
 *    destination; the destinations already taken (the move is refused until
 *    they are resolved); the profile and client zones that will be
 *    rewritten; the profile path setting; the installed skills that still
 *    name an old folder; a warning when the vault holds folders of another
 *    layout.
 * 2. **Move** (`startLayoutMove`, then `stepLayoutMove` until done): on
 *    GitHub, batches of 300 moves, ONE commit each (`commitMoveSet`, LAY-09:
 *    fast-forward only, never forced; 480 notes = 2 commits); on KV and
 *    Drive, one move at a time (KV under its lock, Drive renames). The
 *    search index follows the moved paths (no full reindex). Resumable: the
 *    job, its list and a lock live in the tenant KV (`vlayout:*`, agent
 *    state: never exported nor restored); a repeated move is recognised
 *    (source gone, destination at the expected version) and skipped.
 * 3. **During**: the job's phase (`move`, `switch`) is the "reorganizing"
 *    state read by `vault-layout-store.ts`: the old AND the new reserved
 *    folders are protected, and writes under a folder being moved are
 *    refused ("reorganization in progress"), memory_remember and
 *    my_context_update included.
 * 4. **Switch** (last): the zones of profiles and clients are rewritten,
 *    the profile path setting follows, and only then the new layout is
 *    stored (on GitHub, after the last commit).
 * 5. **Undo**: the same plan the other way (`planLayoutRollback`), offered
 *    for 30 days (`vlayout:last`). Cancelling a move half-way moves back
 *    what was already moved.
 */
import { randomBytes } from "node:crypto";
import type { KVStore } from "@/core/kv-store";
import { VaultNotFoundError } from "@/core/connector-errors";
import { toMsg } from "@/core/error-utils";
import { ALSO_RESERVED_KEY, LAST_LAYOUT_MOVE_KEY, LAYOUT_JOB_KEY } from "@/core/vault-layout-store";
import {
  chainedMappings,
  classicLayout,
  layoutMappings,
  mapPath,
  validateLayout,
  type LayoutIssue,
  type LayoutMapping,
  type VaultLayout,
} from "@/core/vault-layout";
import type { TreeFile, VaultBackend, VaultBackendKind } from "./backend";
import { validateVaultWritePath } from "./paths";
import type { MoveSetItem, MoveSetResult } from "./github-moveset";

const ITEMS_PREFIX = "vlayout:items:";
const LOCK_KEY = "vlayout:lock";
const UNDO_TTL_SECONDS = 30 * 24 * 3600;
const CHUNK = 500;
/** Moves per GitHub commit (spec §3.3: 480 notes = 2 commits). */
export const GITHUB_BATCH = 300;
const CONCURRENCY = 4;
const SAMPLE_CAP = 20;
const FAILURE_CAP = 50;

export type LayoutMovePhase = "ready" | "move" | "switch" | "done";

interface Item {
  /** From. */
  f: string;
  /** To. */
  t: string;
  /** Version at the source when planned (GitHub/KV blob SHA, Drive MD5), if known. */
  s?: string;
}

/**
 * A client or profile folder that would contain a reserved folder of the new
 * layout (e.g. a zone `System/` when the system folder becomes `System/`):
 * that client could then read the memory or other agents' notes by path.
 */
export interface ZoneExposure {
  kind: "profile" | "client";
  id: string;
  name: string;
  field: "vaultWrite" | "vaultRead";
  folder: string;
  /** The reserved folder (or profile note) it would contain. */
  exposes: string;
}

/** A client or profile zone the switch rewrites. */
export interface ZoneRewrite {
  kind: "profile" | "client";
  id: string;
  name: string;
  field: "vaultWrite" | "vaultRead";
  from: string[];
  to: string[];
}

export interface LayoutMoveReport {
  /** Files to move, and some of them. */
  moves: number;
  samples: Array<{ from: string; to: string }>;
  /** Per mapping: how many files move. */
  byMapping: Array<LayoutMapping & { files: number }>;
  /** Destinations already taken: the move is refused until they are resolved. */
  conflicts: Array<{ from: string; to: string }>;
  zones: ZoneRewrite[];
  /** The profile path setting, rewritten at the switch. */
  contextSetting: { from: string; to: string } | null;
  /** Installed skills whose text still names a folder that changes. */
  skills: Array<{ id: string; name: string; cites: string[] }>;
  /** Zones that would contain a reserved folder of the new layout (start needs a confirmation). */
  exposures: ZoneExposure[];
  warnings: string[];
}

export interface LayoutMoveJob {
  id: string;
  /** `reorganize`; `rollback` (undo of the last one); `cancel` (moving back a half-done one). */
  kind: "reorganize" | "rollback" | "cancel";
  phase: LayoutMovePhase;
  storage: VaultBackendKind;
  from: VaultLayout;
  to: VaultLayout;
  mappings: LayoutMapping[];
  options: { moveDaily: boolean; moveArticles: boolean };
  report: LayoutMoveReport;
  items: number;
  chunks: number;
  cursor: number;
  /** GitHub: commits made, and how many batches in all. */
  commits: string[];
  batches: number;
  progress: { moved: number; already: number; failed: number };
  failures: Array<{ path: string; error: string }>;
  /** KV / Drive: moves that failed, retried before the switch (never skipped silently). */
  retry?: Item[];
  /** Moves the owner chose to leave where they are ("Skip"), out of the final sweep. */
  skipped?: Item[];
  /** Final sweeps done (notes that arrived in an old folder after the plan). */
  sweeps?: number;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  error: string | null;
}

export interface LastLayoutMove {
  from: VaultLayout;
  to: VaultLayout;
  mappings: LayoutMapping[];
  options: { moveDaily: boolean; moveArticles: boolean };
  storage: VaultBackendKind;
  finishedAt: string;
}

export interface LayoutMoveDeps {
  kv: () => KVStore;
  /** The storage in use. */
  storage: () => VaultBackendKind;
  /** The vault in use, with index maintenance (KV and Drive moves go through it). */
  vault: () => VaultBackend;
  /** GitHub: LAY-09. */
  commitMoveSet: (items: MoveSetItem[], message: string) => Promise<MoveSetResult>;
  /** After a GitHub commit: the search index follows the moved paths. */
  indexMoved: (moves: Array<{ from: string; to: string }>) => Promise<void>;
  currentLayout: () => Promise<VaultLayout>;
  saveLayout: (layout: VaultLayout) => Promise<void>;
  /** The profile path setting (`settings:contextPath`). */
  setContextPath: (path: string) => Promise<void>;
  /** The zones that start with an old folder (dry), or rewrite them. */
  zones: (mappings: readonly LayoutMapping[], apply: boolean) => Promise<ZoneRewrite[]>;
  /** Zones of profiles and clients that would contain a reserved folder of `to` (after the rewrite). */
  exposures: (
    mappings: readonly LayoutMapping[],
    from: VaultLayout,
    to: VaultLayout
  ) => Promise<ZoneExposure[]>;
  /** Installed skills naming one of `folders`. */
  skillsCiting: (
    folders: string[]
  ) => Promise<Array<{ id: string; name: string; cites: string[] }>>;
  now?: () => number;
}

export class LayoutMoveError extends Error {
  constructor(
    readonly code:
      | "busy"
      | "invalid"
      | "conflicts"
      | "not_ready"
      | "no_job"
      | "no_undo"
      | "exposures"
      | "stale",
    message: string,
    readonly issues: LayoutIssue[] = []
  ) {
    super(message);
    this.name = "LayoutMoveError";
  }
}

// ── KV helpers ───────────────────────────────────────────────────────

function parseJob(raw: string | null): LayoutMoveJob | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as LayoutMoveJob;
  } catch {
    return null;
  }
}

export async function readLayoutMoveJob(kv: KVStore): Promise<LayoutMoveJob | null> {
  return parseJob(await kv.get(LAYOUT_JOB_KEY));
}

export async function readLastLayoutMove(kv: KVStore): Promise<LastLayoutMove | null> {
  const raw = await kv.get(LAST_LAYOUT_MOVE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as LastLayoutMove;
  } catch {
    return null;
  }
}

function stamp(deps: LayoutMoveDeps): string {
  return new Date((deps.now ?? Date.now)()).toISOString();
}

async function saveJob(deps: LayoutMoveDeps, job: LayoutMoveJob): Promise<void> {
  job.updatedAt = stamp(deps);
  await deps.kv().set(LAYOUT_JOB_KEY, JSON.stringify(job));
}

async function writeItems(kv: KVStore, id: string, items: Item[]): Promise<number> {
  const chunks = Math.ceil(items.length / CHUNK);
  for (let c = 0; c < chunks; c++) {
    await kv.set(
      `${ITEMS_PREFIX}${id}:${c}`,
      JSON.stringify(items.slice(c * CHUNK, (c + 1) * CHUNK))
    );
  }
  return chunks;
}

async function readItems(
  kv: KVStore,
  job: LayoutMoveJob,
  from: number,
  n: number
): Promise<Item[]> {
  const out: Item[] = [];
  if (n <= 0 || from >= job.items) return out;
  const first = Math.floor(from / CHUNK);
  const last = Math.floor((Math.min(from + n, job.items) - 1) / CHUNK);
  for (let c = first; c <= last && c < job.chunks; c++) {
    const raw = await kv.get(`${ITEMS_PREFIX}${job.id}:${c}`);
    const chunk = raw ? (JSON.parse(raw) as Item[]) : [];
    chunk.forEach((item, j) => {
      const idx = c * CHUNK + j;
      if (idx >= from && idx < from + n) out.push(item);
    });
  }
  return out;
}

/** Add moves at the end of the job's list (a sweep). */
async function appendItems(kv: KVStore, job: LayoutMoveJob, more: Item[]): Promise<void> {
  const all = [...(await readItems(kv, job, 0, job.items)), ...more];
  await dropItems(kv, job);
  job.chunks = await writeItems(kv, job.id, all);
  job.items = all.length;
}

async function dropItems(kv: KVStore, job: LayoutMoveJob): Promise<void> {
  for (let c = 0; c < job.chunks; c++) await kv.delete(`${ITEMS_PREFIX}${job.id}:${c}`);
}

async function withLock<T>(kv: KVStore, budgetMs: number, fn: () => Promise<T>): Promise<T> {
  const token = randomBytes(8).toString("hex");
  if (typeof kv.setIfNotExists === "function") {
    const r = await kv.setIfNotExists(LOCK_KEY, token, {
      ttlSeconds: Math.ceil(budgetMs / 1000) + 60,
    });
    if (!r.ok) {
      throw new LayoutMoveError(
        "busy",
        "A reorganization step is already running. Try again in a minute."
      );
    }
  }
  try {
    return await fn();
  } finally {
    if (typeof kv.setIfNotExists === "function" && (await kv.get(LOCK_KEY)) === token) {
      await kv.delete(LOCK_KEY);
    }
  }
}

// ── Plan ─────────────────────────────────────────────────────────────

/** A mapping whose destination lies inside its source (or the reverse) would move twice. */
function nestedMapping(m: LayoutMapping): boolean {
  if (m.kind !== "folder") return false;
  const a = m.from.toLowerCase();
  const b = m.to.toLowerCase();
  return a.startsWith(b) || b.startsWith(a);
}

/** Folders of the classic layout found in a vault whose layout is another one. */
function otherLayoutWarnings(tree: TreeFile[], layout: VaultLayout): string[] {
  if (layout.systemDir === "") return [];
  const classic = classicLayout();
  const out: string[] = [];
  for (const dir of [classic.memoryDir, classic.agentsDir]) {
    const n = tree.filter((f) => f.path.startsWith(dir)).length;
    if (n > 0) {
      out.push(
        `Your vault still has ${n} file${n === 1 ? "" : "s"} in ${dir}, a folder of the classic layout: they are ordinary notes for this layout.`
      );
    }
  }
  if (tree.some((f) => f.path === classic.contextPath)) {
    out.push(`Your vault still has ${classic.contextPath} (the classic profile note).`);
  }
  return out;
}

async function buildPlan(
  deps: LayoutMoveDeps,
  input: {
    kind: LayoutMoveJob["kind"];
    from: VaultLayout;
    to: VaultLayout;
    options: { moveDaily: boolean; moveArticles: boolean };
  }
): Promise<{ job: LayoutMoveJob; items: Item[] }> {
  const mappings = layoutMappings(input.from, input.to, input.options);
  const nested = mappings.filter(nestedMapping);
  if (nested.length) {
    throw new LayoutMoveError(
      "invalid",
      `A folder cannot move inside itself (${nested.map((m) => `${m.from} → ${m.to}`).join(", ")}): choose a folder outside it.`
    );
  }
  const chained = chainedMappings(mappings);
  if (chained.length) {
    throw new LayoutMoveError(
      "invalid",
      `These moves overlap (${chained.map((m) => `${m.from} → ${m.to}`).join(", ")}): one would land where another starts. Reorganize in two steps.`
    );
  }
  const storage = deps.storage();
  const tree = mappings.length ? await deps.vault().tree() : [];
  // Destinations compared ignoring case (a case-insensitive checkout would merge them).
  const present = new Set(tree.map((f) => f.path.toLowerCase()));
  const sources = new Set<string>();
  const items: Item[] = [];
  const conflicts: Array<{ from: string; to: string }> = [];
  const counts = new Map<LayoutMapping, number>();
  for (const f of tree) {
    const to = mapPath(f.path, mappings);
    if (to === null) continue;
    const m = mappings.find((x) => mapPath(f.path, [x]) !== null)!;
    counts.set(m, (counts.get(m) ?? 0) + 1);
    sources.add(f.path);
    try {
      validateVaultWritePath(to);
    } catch (err) {
      conflicts.push({ from: f.path, to: `${to} (${toMsg(err)})` });
      continue;
    }
    items.push({ f: f.path, t: to, ...(f.sha ? { s: f.sha } : {}) });
  }
  for (const it of items) {
    // Mappings never chain (checked above): a taken destination is a conflict.
    if (present.has(it.t.toLowerCase())) conflicts.push({ from: it.f, to: it.t });
  }
  const zones = await deps.zones(mappings, false);
  const exposures = await deps.exposures(mappings, input.from, input.to);
  const contextSetting =
    input.from.contextPath !== input.to.contextPath
      ? { from: input.from.contextPath, to: input.to.contextPath }
      : null;
  const changedFolders = mappings.map((m) => m.from);
  if (input.from.dailyDir !== input.to.dailyDir) changedFolders.push(input.from.dailyDir);
  const skills = changedFolders.length ? await deps.skillsCiting([...new Set(changedFolders)]) : [];
  const now = stamp(deps);
  const id = randomBytes(6).toString("hex");
  const job: LayoutMoveJob = {
    id,
    kind: input.kind,
    phase: "ready",
    storage,
    from: input.from,
    to: input.to,
    mappings,
    options: input.options,
    report: {
      moves: items.length,
      samples: items.slice(0, SAMPLE_CAP).map((i) => ({ from: i.f, to: i.t })),
      byMapping: mappings.map((m) => ({ ...m, files: counts.get(m) ?? 0 })),
      conflicts: conflicts.slice(0, 200),
      zones,
      contextSetting,
      skills,
      exposures,
      // Folders of the classic layout that stay behind (not moved by this plan).
      warnings: otherLayoutWarnings(
        tree.filter((f) => !sources.has(f.path)),
        input.to
      ),
    },
    items: items.length,
    chunks: 0,
    cursor: 0,
    commits: [],
    batches: storage === "github" ? Math.ceil(items.length / GITHUB_BATCH) : 0,
    progress: { moved: 0, already: 0, failed: 0 },
    failures: [],
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    error: null,
  };
  return { job, items };
}

async function storePlan(
  deps: LayoutMoveDeps,
  plan: { job: LayoutMoveJob; items: Item[] }
): Promise<LayoutMoveJob> {
  const kv = deps.kv();
  const previous = await readLayoutMoveJob(kv);
  if (previous && (previous.phase === "move" || previous.phase === "switch")) {
    throw new LayoutMoveError(
      "busy",
      "A reorganization is in progress. Let it finish, or cancel it, before planning another one."
    );
  }
  if (previous) await dropItems(kv, previous);
  plan.job.chunks = await writeItems(kv, plan.job.id, plan.items);
  await saveJob(deps, plan.job);
  return plan.job;
}

/**
 * Dry run: what moving to `target` would do. Stored as the job to start
 * (phase `ready`); nothing is moved. Throws on an invalid layout.
 */
export async function planLayoutMove(
  deps: LayoutMoveDeps,
  input: { to: VaultLayout; moveDaily?: boolean; moveArticles?: boolean },
  opts: { budgetMs?: number } = {}
): Promise<LayoutMoveJob> {
  const v = validateLayout(input.to);
  if (!v.ok) {
    throw new LayoutMoveError("invalid", v.issues.map((i) => i.message).join(" "), v.issues);
  }
  const kv = deps.kv();
  return withLock(kv, opts.budgetMs ?? 40_000, async () => {
    const from = await deps.currentLayout();
    const plan = await buildPlan(deps, {
      kind: "reorganize",
      from,
      to: v.layout,
      options: { moveDaily: input.moveDaily === true, moveArticles: input.moveArticles === true },
    });
    return storePlan(deps, plan);
  });
}

/** "Undo": the last reorganisation the other way (30 days). */
export async function planLayoutRollback(
  deps: LayoutMoveDeps,
  opts: { budgetMs?: number } = {}
): Promise<LayoutMoveJob> {
  const kv = deps.kv();
  return withLock(kv, opts.budgetMs ?? 40_000, async () => {
    const last = await readLastLayoutMove(kv);
    if (!last) throw new LayoutMoveError("no_undo", "There is no reorganization to undo.");
    const from = await deps.currentLayout();
    // The daily and articles folders go back only if the reorganisation moved them.
    const to: VaultLayout = {
      ...last.from,
      dailyDir: last.options.moveDaily ? last.from.dailyDir : from.dailyDir,
      articlesDir: last.options.moveArticles ? last.from.articlesDir : from.articlesDir,
    };
    return storePlan(
      deps,
      await buildPlan(deps, { kind: "rollback", from, to, options: last.options })
    );
  });
}

// ── Steps ────────────────────────────────────────────────────────────

function fail(job: LayoutMoveJob, path: string, err: unknown): void {
  job.progress.failed++;
  if (job.failures.length < FAILURE_CAP)
    job.failures.push({ path, error: toMsg(err).slice(0, 300) });
}

async function readOrNull(v: VaultBackend, path: string) {
  try {
    return await v.read(path);
  } catch (err) {
    if (err instanceof VaultNotFoundError) return null;
    throw err;
  }
}

/**
 * KV / Drive: one move. A move already made (source gone, destination
 * there) counts as done; a half-made one (the copy is there with the same
 * content, the original could not be removed) is finished.
 */
async function moveOne(vault: VaultBackend, item: Item): Promise<"moved" | "already"> {
  const src = await readOrNull(vault, item.f);
  if (!src) {
    const dst = await readOrNull(vault, item.t);
    if (dst && (!item.s || dst.sha === item.s)) return "already";
    throw new Error("No longer at its place, and not at its destination.");
  }
  const half = await readOrNull(vault, item.t);
  if (half && half.content === src.content) {
    await vault.delete(item.f, {
      message: "Doggybrain: reorganize vault layout",
      expectedVersion: src.sha,
    });
    return "moved";
  }
  const r = await vault.move(item.f, item.t, { message: "Doggybrain: reorganize vault layout" });
  if (r.deleteError)
    throw new Error(`Copied, but the original could not be removed: ${r.deleteError}`);
  return "moved";
}

function label(job: LayoutMoveJob): string {
  return job.kind === "reorganize" ? "reorganize vault layout" : "undo vault reorganization";
}

async function moveStep(
  deps: LayoutMoveDeps,
  job: LayoutMoveJob,
  deadline: number,
  maxItems: number
): Promise<void> {
  const kv = deps.kv();
  const now = deps.now ?? Date.now;
  let handled = 0;
  if (job.storage === "github") {
    while (job.cursor < job.items && now() < deadline && handled < maxItems) {
      const batch = await readItems(kv, job, job.cursor, GITHUB_BATCH);
      if (batch.length === 0) break;
      const n = job.commits.length + 1;
      const r = await deps.commitMoveSet(
        batch.map((i) => ({ from: i.f, to: i.t, sha: i.s })),
        `Doggybrain: ${label(job)} (${n}/${Math.max(job.batches, n)})`
      );
      if (r.commit) job.commits.push(r.commit);
      job.progress.moved += r.moved;
      job.progress.already += r.already;
      job.cursor += batch.length;
      handled += batch.length;
      await saveJob(deps, job);
      try {
        await deps.indexMoved(batch.map((i) => ({ from: i.f, to: i.t })));
      } catch (err) {
        // The index catches up by itself (SHA sync); never fails the move.
        console.warn(`[Doggybrain] layout move: index update skipped: ${toMsg(err)}`);
      }
    }
  } else {
    const vault = deps.vault();
    while (job.cursor < job.items && now() < deadline && handled < maxItems) {
      // Drive: one move at a time — two moves into a folder not created yet
      // would each create it (Drive allows two folders of the same name).
      const width = job.storage === "drive" ? 1 : CONCURRENCY;
      const batch = await readItems(kv, job, job.cursor, Math.min(width, maxItems - handled));
      if (batch.length === 0) break;
      const failedBefore = (job.retry ?? []).length;
      await moveBatch(vault, job, batch);
      // A failed move is kept for a retry (never left behind): the cursor
      // only says which moves were tried.
      job.cursor += batch.length;
      handled += batch.length;
      await saveJob(deps, job);
      if ((job.retry ?? []).length > failedBefore) throw failedError(job);
    }
    if (job.cursor >= job.items && (job.retry ?? []).length > 0 && now() < deadline) {
      const again = job.retry!;
      job.retry = [];
      await moveBatch(vault, job, again);
      await saveJob(deps, job);
      if (job.retry.length > 0) throw failedError(job);
    }
  }
  if (job.cursor >= job.items && (job.retry ?? []).length === 0 && now() < deadline) {
    // Notes that reached an old folder after the plan (an Obsidian push, a
    // write before the move started) move too; the switch waits for them.
    if (await sweep(deps, job)) {
      await saveJob(deps, job);
      return;
    }
    job.phase = "switch";
    await saveJob(deps, job);
  }
}

/** KV / Drive: a batch of moves; the failed ones go to `job.retry`. */
async function moveBatch(vault: VaultBackend, job: LayoutMoveJob, batch: Item[]): Promise<void> {
  const outcomes = await Promise.all(
    batch.map(async (item) => {
      try {
        return await moveOne(vault, item);
      } catch (err) {
        fail(job, item.f, err);
        if (!(job.retry ?? []).some((r) => r.f === item.f)) (job.retry ??= []).push(item);
        return "failed" as const;
      }
    })
  );
  for (const o of outcomes) {
    if (o === "moved") job.progress.moved++;
    else if (o === "already") job.progress.already++;
  }
  job.progress.failed = (job.retry ?? []).length;
}

function failedError(job: LayoutMoveJob): LayoutMoveError {
  const paths = (job.retry ?? []).map((i) => i.f);
  return new LayoutMoveError(
    "conflicts",
    `${paths.length} note${paths.length === 1 ? "" : "s"} could not be moved (${paths
      .slice(0, 3)
      .join(
        ", "
      )}${paths.length > 3 ? "…" : ""}): the folders do not switch until they are. Fix them and continue, or skip them (they stay where they are, as ordinary notes).`
  );
}

const MAX_SWEEPS = 5;

/**
 * Before the switch: list the vault again; any file still under a folder
 * that moves (it arrived after the plan) is added to the moves. Returns
 * true when it added some. A destination taken stops the move (resolve,
 * then continue).
 */
async function sweep(deps: LayoutMoveDeps, job: LayoutMoveJob): Promise<boolean> {
  if (job.mappings.length === 0) return false;
  const vault = deps.vault();
  const tree = await vault.tree();
  const present = new Set(tree.map((f) => f.path.toLowerCase()));
  const skipped = new Set((job.skipped ?? []).map((i) => i.f));
  const more: Item[] = [];
  const taken: string[] = [];
  for (const f of tree) {
    if (skipped.has(f.path)) continue;
    const to = mapPath(f.path, job.mappings);
    if (to === null) continue;
    if (present.has(to.toLowerCase())) {
      // A listing that lags behind a move it already made is not a conflict.
      if (!(await readOrNull(vault, f.path))) continue;
      taken.push(`${f.path} → ${to}`);
      continue;
    }
    more.push({ f: f.path, t: to, ...(f.sha ? { s: f.sha } : {}) });
  }
  if (taken.length) {
    throw new LayoutMoveError(
      "conflicts",
      `Notes arrived in a folder being moved, and their destination is taken (${taken
        .slice(0, 3)
        .join(", ")}): move or rename them, then continue.`
    );
  }
  if (more.length === 0) return false;
  job.sweeps = (job.sweeps ?? 0) + 1;
  if (job.sweeps > MAX_SWEEPS) {
    throw new LayoutMoveError(
      "busy",
      "Notes keep arriving in the folders being moved (an AI client or Obsidian is still writing there): stop it, then continue."
    );
  }
  await appendItems(deps.kv(), job, more);
  job.report.moves += more.length;
  if (job.storage === "github")
    job.batches = job.commits.length + Math.ceil((job.items - job.cursor) / GITHUB_BATCH);
  return true;
}

/** The owner leaves the notes that could not be moved where they are (explicit). */
export async function skipFailedLayoutMoves(deps: LayoutMoveDeps): Promise<LayoutMoveJob> {
  const kv = deps.kv();
  return withLock(kv, 40_000, async () => {
    const job = await readLayoutMoveJob(kv);
    if (!job || job.phase !== "move" || (job.retry ?? []).length === 0) {
      throw new LayoutMoveError("not_ready", "There is no failed move to skip.");
    }
    job.skipped = [...(job.skipped ?? []), ...job.retry!];
    job.retry = [];
    job.progress.failed = 0;
    job.report.warnings.push(
      `${job.skipped.length} note${job.skipped.length === 1 ? " was" : "s were"} left where ${job.skipped.length === 1 ? "it was" : "they were"} at your request: ${job.skipped
        .slice(0, 5)
        .map((i) => i.f)
        .join(", ")}.`
    );
    job.error = null;
    await saveJob(deps, job);
    return job;
  });
}

async function switchStep(deps: LayoutMoveDeps, job: LayoutMoveJob): Promise<void> {
  const kv = deps.kv();
  if (job.kind !== "cancel") {
    // Zones first, then the profile path, then the layout itself (last).
    await deps.zones(job.mappings, true);
    if (job.report.contextSetting) await deps.setContextPath(job.to.contextPath);
  }
  await deps.saveLayout(job.to);
  // The owner chose: a second layout kept reserved for the storage is resolved.
  if (job.kind !== "cancel") await kv.delete(ALSO_RESERVED_KEY);
  const finishedAt = stamp(deps);
  if (job.kind === "reorganize") {
    const last: LastLayoutMove = {
      from: job.from,
      to: job.to,
      mappings: job.mappings,
      options: job.options,
      storage: job.storage,
      finishedAt,
    };
    await kv.set(LAST_LAYOUT_MOVE_KEY, JSON.stringify(last), UNDO_TTL_SECONDS);
  } else if (job.kind === "rollback") {
    await kv.delete(LAST_LAYOUT_MOVE_KEY);
  }
  job.phase = "done";
  job.finishedAt = finishedAt;
  await dropItems(kv, job);
  await saveJob(deps, job);
}

export interface StepOptions {
  budgetMs?: number | undefined;
  /** Cap on the files handled by this step (tests, and a guard). */
  maxItems?: number | undefined;
}

/** Advance the job for at most a time budget. Returns the job (null when there is none). */
export async function stepLayoutMove(
  deps: LayoutMoveDeps,
  opts: StepOptions = {}
): Promise<LayoutMoveJob | null> {
  const kv = deps.kv();
  const budgetMs = opts.budgetMs ?? 40_000;
  const now = deps.now ?? Date.now;
  const deadline = now() + budgetMs;
  const maxItems = opts.maxItems ?? Number.POSITIVE_INFINITY;
  return withLock(kv, budgetMs, async () => {
    const job = await readLayoutMoveJob(kv);
    if (!job) return null;
    try {
      if (job.phase === "move") await moveStep(deps, job, deadline, maxItems);
      if (job.phase === "switch") await switchStep(deps, job);
    } catch (err) {
      job.error = toMsg(err).slice(0, 500);
      await saveJob(deps, job);
      throw err;
    }
    if (job.error) {
      job.error = null;
      await saveJob(deps, job);
    }
    return job;
  });
}

function sameFolders(a: VaultLayout, b: VaultLayout): boolean {
  return (
    a.systemDir === b.systemDir &&
    a.memoryDir === b.memoryDir &&
    a.agentsDir === b.agentsDir &&
    a.contextPath === b.contextPath &&
    a.dailyDir === b.dailyDir &&
    a.articlesDir === b.articlesDir
  );
}

/**
 * After the plan: start moving, then run a first step. Under the lock, the
 * vault is listed again (notes that arrived since the plan are included) and
 * the start is refused while a destination is taken, while a profile or
 * client folder would contain a reserved folder of the new layout (unless
 * `confirmExposures`), or when the layout or the storage changed since.
 */
export async function startLayoutMove(
  deps: LayoutMoveDeps,
  opts: StepOptions & { confirmExposures?: boolean } = {}
): Promise<LayoutMoveJob> {
  const kv = deps.kv();
  await withLock(kv, opts.budgetMs ?? 40_000, async () => {
    const job = await readLayoutMoveJob(kv);
    if (!job) throw new LayoutMoveError("no_job", "Check the plan first.");
    if (job.phase !== "ready") {
      throw new LayoutMoveError("not_ready", "This reorganization has already started.");
    }
    if (job.storage !== deps.storage()) {
      throw new LayoutMoveError(
        "stale",
        "The storage changed since the plan: check the plan again."
      );
    }
    if (!sameFolders(await deps.currentLayout(), job.from)) {
      throw new LayoutMoveError(
        "stale",
        "The folders changed since the plan: check the plan again."
      );
    }
    // Re-diff: the vault as it is now.
    const fresh = await buildPlan(deps, {
      kind: job.kind,
      from: job.from,
      to: job.to,
      options: job.options,
    });
    await dropItems(kv, job);
    const next: LayoutMoveJob = { ...fresh.job, id: job.id, createdAt: job.createdAt };
    next.chunks = await writeItems(kv, next.id, fresh.items);
    const conflicts = next.report.conflicts.length;
    if (conflicts > 0) {
      await saveJob(deps, next);
      throw new LayoutMoveError(
        "conflicts",
        `${conflicts} destination${conflicts === 1 ? " is" : "s are"} already taken: move or rename those notes, then check the plan again.`
      );
    }
    if (next.report.exposures.length > 0 && opts.confirmExposures !== true) {
      await saveJob(deps, next);
      throw new LayoutMoveError(
        "exposures",
        `${next.report.exposures.length} profile or client folder${next.report.exposures.length === 1 ? "" : "s"} would contain a reserved folder of the new layout: narrow ${next.report.exposures.length === 1 ? "it" : "them"} first, or confirm.`
      );
    }
    next.phase = next.items === 0 ? "switch" : "move";
    await saveJob(deps, next);
  });
  return (await stepLayoutMove(deps, opts)) ?? (await readLayoutMoveJob(kv))!;
}

/**
 * Cancel. Before any move: the plan is forgotten. Half-way: the notes
 * already moved are moved back (a `cancel` job, which then restores
 * nothing else: the layout never changed). During the switch: refused.
 */
export async function cancelLayoutMove(deps: LayoutMoveDeps): Promise<LayoutMoveJob | null> {
  const kv = deps.kv();
  return withLock(kv, 40_000, async () => {
    const job = await readLayoutMoveJob(kv);
    if (!job) return null;
    if (job.phase === "switch") {
      throw new LayoutMoveError("busy", "The switch is happening now: wait a few seconds.");
    }
    if (job.phase !== "move" || job.kind === "cancel") {
      if (job.phase === "move" && job.kind === "cancel") {
        throw new LayoutMoveError("busy", "The notes are being moved back: let it finish.");
      }
      await dropItems(kv, job);
      await kv.delete(LAYOUT_JOB_KEY);
      return null;
    }
    // Every planned move goes back, not only those the cursor counted: a
    // batch whose commit landed just before an interruption is moved back
    // too (a move never made reads as already in place).
    const done = (await readItems(kv, job, 0, job.items)).reverse();
    await dropItems(kv, job);
    const back: Item[] = done.map((i) => ({ f: i.t, t: i.f, ...(i.s ? { s: i.s } : {}) }));
    const now = stamp(deps);
    const cancel: LayoutMoveJob = {
      ...job,
      id: randomBytes(6).toString("hex"),
      kind: "cancel",
      phase: back.length ? "move" : "switch",
      from: job.to,
      to: job.from,
      mappings: job.mappings.map((m) => ({ ...m, from: m.to, to: m.from })),
      items: back.length,
      chunks: 0,
      cursor: 0,
      commits: [],
      batches: job.storage === "github" ? Math.ceil(back.length / GITHUB_BATCH) : 0,
      progress: { moved: 0, already: 0, failed: 0 },
      failures: [],
      retry: [],
      skipped: [],
      sweeps: 0,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      error: null,
    };
    cancel.chunks = await writeItems(kv, cancel.id, back);
    await saveJob(deps, cancel);
    return cancel;
  });
}

/** Forget a finished job (the screen's "Close"). */
export async function clearFinishedLayoutMove(deps: LayoutMoveDeps): Promise<void> {
  const kv = deps.kv();
  const job = await readLayoutMoveJob(kv);
  if (job && job.phase === "done") await kv.delete(LAYOUT_JOB_KEY);
}
