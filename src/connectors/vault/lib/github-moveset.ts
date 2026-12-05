/**
 * Vault spec LAY-09 (taken from lot B into lot C): move a set of files in
 * ONE commit on GitHub, through the Git Data API — used by the
 * reorganisation of the vault layout (`commitMoveSet`). Lot B (BAT-02,
 * BAT-03) extends the same engine (`commitOnHead`) to writes, appends,
 * moves and deletes (`commitChangeSet`): `vault_batch_write` and
 * `vault_move` on GitHub are one commit each.
 *
 *   1. read the branch's ref, its commit and its tree (recursive);
 *   2. check each source (present, at the version expected) and each
 *      destination (free);
 *   3. create a tree on `base_tree`: the source's blob reused at the
 *      destination (same mode), `sha: null` at the source;
 *   4. create the commit (parent: the head read in 1);
 *   5. move the ref with `PATCH` — WITHOUT `force`: GitHub accepts it only
 *      as a fast-forward, so a commit pushed meanwhile is never lost.
 *
 * Head moved between 1 and 5 (GitHub answers 422 "not a fast forward"):
 * when no path of the set changed between the base and the new head, the
 * same set is rebuilt on the new head (3 attempts in all); otherwise the
 * set is refused with `MoveSetConflictError`, which lists the paths, and
 * nothing is written (the unreferenced commit is garbage).
 *
 * A move already applied (source gone, destination holding the expected
 * blob) is reported as `already` and left out, so a step repeated after an
 * interruption is safe.
 */
import { VaultAuthError, VaultNotFoundError } from "@/core/connector-errors";
import { fetchWithTimeout } from "@/core/fetch-utils";
import { encodeRepoPath, githubHeaders, githubTargetOfCall } from "./github";
import { toRepoPath } from "./github-target";
import { validateVaultPath, validateVaultWritePath } from "./paths";
import {
  destinationExistsError,
  versionOf,
  VaultBatchConflictError,
  VaultPathKindError,
  type CommitAuthor,
  type VaultBatchOp,
} from "./backend";

const GITHUB_API = "https://api.github.com";
const TIMEOUT = 20_000;
/** Attempts on a head that moved for other paths (spec: 3). */
const MAX_ATTEMPTS = 3;

export interface MoveSetItem {
  from: string;
  to: string;
  /** Blob SHA the source must still have (from the plan); absent = any. */
  sha?: string | undefined;
}

export interface MoveSetResult {
  /** The commit, or null when every move was already applied. */
  commit: string | null;
  moved: number;
  /** Moves found already applied (source gone, destination holding the expected blob). */
  already: number;
}

/** The set cannot be applied as asked: nothing was written. */
export class MoveSetConflictError extends Error {
  constructor(
    readonly paths: string[],
    readonly reason: "destination_exists" | "source_changed" | "source_missing" | "head_moved"
  ) {
    const what = {
      destination_exists: "a note already exists at the destination",
      source_changed: "the note changed since the plan",
      source_missing: "the note is no longer there",
      head_moved: "the notes changed on GitHub while moving them",
    }[reason];
    super(
      `Nothing was moved: ${what} (${paths.slice(0, 5).join(", ")}${paths.length > 5 ? "…" : ""}).`
    );
    this.name = "MoveSetConflictError";
  }
}

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

async function call<T>(
  method: string,
  url: string,
  pat: string,
  body?: unknown
): Promise<{ ok: true; data: T } | { ok: false; status: number; text: string }> {
  const res = await fetchWithTimeout(
    url,
    {
      method,
      headers: githubHeaders(pat),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    TIMEOUT
  );
  if (res.status === 401 || res.status === 403) {
    throw new VaultAuthError(`GitHub API ${res.status} on ${method} ${new URL(url).pathname}`);
  }
  if (!res.ok) return { ok: false, status: res.status, text: await res.text() };
  return { ok: true, data: (await res.json()) as T };
}

function must<T>(r: { ok: true; data: T } | { ok: false; status: number; text: string }): T {
  if (!r.ok) throw new Error(`GitHub API error: ${r.status} — ${r.text.slice(0, 200)}`);
  return r.data;
}

/** Every blob of a commit's tree, by repository path, and the type of every entry. */
async function treeOf(
  repo: string,
  pat: string,
  commit: string
): Promise<{ tree: string; files: Map<string, TreeEntry>; kinds: Map<string, string> }> {
  const c = must(
    await call<{ tree: { sha: string } }>(
      "GET",
      `${GITHUB_API}/repos/${repo}/git/commits/${commit}`,
      pat
    )
  );
  const t = must(
    await call<{ tree: TreeEntry[]; truncated: boolean }>(
      "GET",
      `${GITHUB_API}/repos/${repo}/git/trees/${c.tree.sha}?recursive=1`,
      pat
    )
  );
  if (t.truncated) throw new RepositoryTooLargeError();
  const files = new Map<string, TreeEntry>();
  const kinds = new Map<string, string>();
  for (const e of t.tree) {
    kinds.set(e.path, e.type);
    if (e.type === "blob") files.set(e.path, e);
  }
  return { tree: c.tree.sha, files, kinds };
}

async function headOf(repo: string, branch: string, pat: string): Promise<string> {
  const r = must(
    await call<{ object: { sha: string } }>(
      "GET",
      `${GITHUB_API}/repos/${repo}/git/ref/heads/${encodeRepoPath(branch)}`,
      pat
    )
  );
  return r.object.sha;
}

interface TreeItem {
  path: string;
  mode: string;
  type: "blob";
  sha?: string | null;
  content?: string;
}

/** What one attempt builds on a base tree: entries to commit, or nothing to do. */
type Plan<T> = { entries: TreeItem[]; value: T } | { done: T };

/** The recursive tree is truncated: the repository is too large for one commit. */
export class RepositoryTooLargeError extends Error {
  constructor() {
    super(
      "The repository is too large to be listed in one request: the notes cannot be changed in one commit."
    );
    this.name = "RepositoryTooLargeError";
  }
}

/**
 * The engine shared by LAY-09 (move sets) and lot B (`vault_batch_write`,
 * `vault_move`): read the head and its tree, let `plan` check the base and
 * list the tree entries, create the tree (`base_tree`) and the commit
 * (parent: the head read), then move the ref WITHOUT forcing it. The head
 * moved meanwhile (422 / 409): when none of `touched` (repository paths)
 * changed between the base and the new head, plan again on the new head
 * (3 attempts in all); otherwise `onHeadMoved` gets the paths that changed.
 */
async function commitOnHead<T>(opts: {
  plan: (files: Map<string, TreeEntry>, kinds: Map<string, string>) => Plan<T>;
  touched: readonly string[];
  message: string;
  author?: CommitAuthor | undefined;
  onHeadMoved: (changed: string[]) => Error;
}): Promise<{ commit: string | null; value: T }> {
  const { pat, repo, branch } = githubTargetOfCall();
  let head = await headOf(repo, branch, pat);
  let base = await treeOf(repo, pat, head);
  for (let attempt = 1; ; attempt++) {
    const planned = opts.plan(base.files, base.kinds);
    if ("done" in planned) return { commit: null, value: planned.done };
    const tree = must(
      await call<{ sha: string }>("POST", `${GITHUB_API}/repos/${repo}/git/trees`, pat, {
        base_tree: base.tree,
        tree: planned.entries,
      })
    );
    const commit = must(
      await call<{ sha: string }>("POST", `${GITHUB_API}/repos/${repo}/git/commits`, pat, {
        message: opts.message,
        tree: tree.sha,
        parents: [head],
        // WRT-04: the author names the AI client; the committer stays the token owner.
        ...(opts.author ? { author: opts.author } : {}),
      })
    );
    // Fast-forward the branch. Never forced: a commit pushed meanwhile stays.
    const moved = await call<unknown>(
      "PATCH",
      `${GITHUB_API}/repos/${repo}/git/refs/heads/${encodeRepoPath(branch)}`,
      pat,
      { sha: commit.sha }
    );
    if (moved.ok) return { commit: commit.sha, value: planned.value };
    if (moved.status !== 422 && moved.status !== 409) {
      throw new Error(`GitHub API error: ${moved.status} — ${moved.text.slice(0, 200)}`);
    }
    // The head moved. Rebuild on the new head only if no path of the set changed.
    const newHead = await headOf(repo, branch, pat);
    const next = await treeOf(repo, pat, newHead);
    const changed = opts.touched.filter(
      (rp) => base.files.get(rp)?.sha !== next.files.get(rp)?.sha
    );
    if (changed.length || attempt >= MAX_ATTEMPTS) throw opts.onHeadMoved(changed);
    head = newHead;
    base = next;
  }
}

/**
 * LAY-09 — move `items` in one commit (fast-forward only, never forced).
 * Paths are vault paths (the repository's root folder is added).
 */
export async function commitMoveSet(
  items: readonly MoveSetItem[],
  message: string
): Promise<MoveSetResult> {
  for (const m of items) {
    validateVaultPath(m.from);
    validateVaultWritePath(m.to);
    if (m.from === m.to) throw new Error(`Source and destination are the same path: ${m.from}`);
  }
  const t = githubTargetOfCall();
  const repoPaths = items.map((m) => ({
    ...m,
    rf: toRepoPath(t, m.from),
    rt: toRepoPath(t, m.to),
  }));
  const vaultPathOf = new Map<string, string>();
  for (const m of repoPaths) {
    vaultPathOf.set(m.rf, m.from);
    vaultPathOf.set(m.rt, m.to);
  }

  const r = await commitOnHead<{ moved: number; already: number }>({
    message,
    touched: repoPaths.flatMap((m) => [m.rf, m.rt]),
    // 2. Sources and destinations, against the base tree.
    plan: (files) => {
      const todo: Array<(typeof repoPaths)[number] & { entry: TreeEntry }> = [];
      let already = 0;
      const taken: string[] = [];
      const changed: string[] = [];
      const missing: string[] = [];
      for (const m of repoPaths) {
        const src = files.get(m.rf);
        const dst = files.get(m.rt);
        if (!src) {
          if (dst && (!m.sha || dst.sha === m.sha)) already++;
          else missing.push(m.from);
          continue;
        }
        if (dst) taken.push(m.to);
        else if (m.sha && src.sha !== m.sha) changed.push(m.from);
        else todo.push({ ...m, entry: src });
      }
      if (taken.length) throw new MoveSetConflictError(taken, "destination_exists");
      if (changed.length) throw new MoveSetConflictError(changed, "source_changed");
      if (missing.length) throw new MoveSetConflictError(missing, "source_missing");
      if (todo.length === 0) return { done: { moved: 0, already } };
      // 3. The tree: blob reused at the destination, removed at the source.
      return {
        entries: todo.flatMap((m) => [
          { path: m.rt, mode: m.entry.mode, type: "blob" as const, sha: m.entry.sha },
          { path: m.rf, mode: m.entry.mode, type: "blob" as const, sha: null },
        ]),
        value: { moved: todo.length, already },
      };
    },
    onHeadMoved: (changed) =>
      new MoveSetConflictError(
        changed.length
          ? [...new Set(changed.map((rp) => vaultPathOf.get(rp) ?? rp))]
          : items.map((m) => m.from),
        "head_moved"
      ),
  });
  return { commit: r.commit, ...r.value };
}

// ── Lot B: writes, appends, moves and deletes in one commit ───────────

/**
 * Vault spec BAT-02 — one change of a set (vault paths). Appends are
 * resolved into writes at the version read before they get here.
 */
export type ChangeSetItem = Exclude<VaultBatchOp, { op: "append" }>;

export interface ChangeSetResult {
  commit: string;
  /** Per item: the note's version after the commit (writes, moves) and whether a write created it. */
  items: Array<{ sha?: string; created?: boolean }>;
}

const DEFAULT_MODE = "100644";
const EXECUTABLE_MODE = "100755";

/** A regular file (not a symbolic link 120000, not a submodule 160000). */
function isPlainFile(mode: string): boolean {
  return mode === DEFAULT_MODE || mode === EXECUTABLE_MODE;
}

/**
 * Security review (lot B): what stops a path from receiving a note. A
 * folder there (a blob in `base_tree` would replace the whole subtree), a
 * note or link among its parents, or a submodule; `added`: the paths the
 * same change set creates (checked the same way). Null: a note can go there.
 */
export function pathKindProblem(
  files: ReadonlyMap<string, unknown>,
  kinds: ReadonlyMap<string, string>,
  repoPath: string,
  added: ReadonlySet<string> = new Set()
): "folder" | "under_note" | "not_a_note" | null {
  const kind = kinds.get(repoPath);
  if (kind === "tree") return "folder";
  if (kind !== undefined && kind !== "blob") return "not_a_note";
  const prefix = `${repoPath}/`;
  for (const p of files.keys()) if (p.startsWith(prefix)) return "folder";
  for (const p of added) if (p.startsWith(prefix)) return "folder";
  const parts = repoPath.split("/");
  for (let n = 1; n < parts.length; n++) {
    const parent = parts.slice(0, n).join("/");
    const k = kinds.get(parent);
    if ((k !== undefined && k !== "tree") || added.has(parent)) return "under_note";
  }
  return null;
}

/**
 * BAT-02 — apply `items` in ONE commit, fast-forward only (LAY-09's engine):
 * each version expected is checked against the base tree; a write carries
 * its text in the tree (GitHub creates the blob), a delete is `sha: null`,
 * a move reuses the source's blob at the destination. Refusals, nothing
 * written: a note missing → `VaultNotFoundError`; a destination taken
 * without `overwrite` → the move's usual error; a version that does not
 * match, or a path of the set changed on GitHub while committing →
 * `VaultBatchConflictError` listing the paths.
 */
export async function commitChangeSet(
  items: readonly ChangeSetItem[],
  message: string,
  author?: CommitAuthor
): Promise<ChangeSetResult> {
  for (const it of items) {
    if (it.op === "move") {
      validateVaultWritePath(it.from);
      validateVaultWritePath(it.to);
      if (it.from === it.to) throw new Error("Source and destination are the same path");
    } else {
      validateVaultWritePath(it.path);
    }
  }
  const t = githubTargetOfCall();
  const rp = (p: string) => toRepoPath(t, p);
  const vaultPathOf = new Map<string, string>();
  for (const it of items) {
    for (const p of it.op === "move" ? [it.from, it.to] : [it.path]) vaultPathOf.set(rp(p), p);
  }
  const r = await commitOnHead<ChangeSetResult["items"]>({
    message,
    author,
    touched: [...vaultPathOf.keys()],
    plan: (files, kinds) => {
      const conflicts: string[] = [];
      const entries: TreeItem[] = [];
      const out: ChangeSetResult["items"] = [];
      // Paths this set puts a note at (a folder or note there is refused).
      const added = new Set<string>();
      const receive = (path: string, index: number) => {
        const problem = pathKindProblem(files, kinds, rp(path), added);
        if (problem) throw new VaultPathKindError(path, problem, index);
        added.add(rp(path));
      };
      /** A move or delete only takes a regular file (never a link or a submodule). */
      const plainSource = (path: string, entry: TreeEntry, index: number) => {
        if (!isPlainFile(entry.mode)) throw new VaultPathKindError(path, "not_a_note", index);
      };
      for (const [index, it] of items.entries()) {
        if (it.op === "write") {
          receive(it.path, index);
          const cur = files.get(rp(it.path));
          if (it.createOnly && cur) conflicts.push(it.path);
          else if (it.expectedVersion !== undefined && cur?.sha !== it.expectedVersion) {
            conflicts.push(it.path);
          }
          entries.push({
            path: rp(it.path),
            // Always a regular file: a link written into is replaced, never retargeted.
            mode: cur?.mode === EXECUTABLE_MODE ? EXECUTABLE_MODE : DEFAULT_MODE,
            type: "blob",
            content: it.content,
          });
          out.push({ sha: versionOf("github", it.content), created: !cur });
        } else if (it.op === "delete") {
          const cur = files.get(rp(it.path));
          if (!cur) throw new VaultNotFoundError(it.path);
          plainSource(it.path, cur, index);
          if (it.expectedVersion !== undefined && cur.sha !== it.expectedVersion) {
            conflicts.push(it.path);
          }
          entries.push({ path: rp(it.path), mode: cur.mode, type: "blob", sha: null });
          out.push({});
        } else {
          const src = files.get(rp(it.from));
          if (!src) throw new VaultNotFoundError(it.from);
          plainSource(it.from, src, index);
          receive(it.to, index);
          if (it.expectedVersion !== undefined && src.sha !== it.expectedVersion) {
            conflicts.push(it.from);
          }
          const dst = files.get(rp(it.to));
          if (dst && !it.overwrite) throw destinationExistsError(it.to);
          if (it.expectedDestVersion !== undefined && dst?.sha !== it.expectedDestVersion) {
            conflicts.push(it.to);
          }
          entries.push(
            { path: rp(it.to), mode: src.mode, type: "blob", sha: src.sha },
            { path: rp(it.from), mode: src.mode, type: "blob", sha: null }
          );
          out.push({ sha: src.sha });
        }
      }
      if (conflicts.length) throw new VaultBatchConflictError(conflicts);
      return { entries, value: out };
    },
    onHeadMoved: (changed) =>
      new VaultBatchConflictError(
        changed.length ? changed.map((p) => vaultPathOf.get(p) ?? p) : [...vaultPathOf.values()]
      ),
  });
  return { commit: r.commit!, items: r.value };
}
