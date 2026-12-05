/**
 * Vault spec LAY-09 (taken from lot B into lot C): move a set of files in
 * ONE commit on GitHub, through the Git Data API. Internal: no tool calls
 * it yet (the reorganisation of the vault layout does; lot B's
 * `vault_batch_write` will extend it instead of redoing it).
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
import { VaultAuthError } from "@/core/connector-errors";
import { fetchWithTimeout } from "@/core/fetch-utils";
import { encodeRepoPath, githubHeaders, githubTargetOfCall } from "./github";
import { toRepoPath } from "./github-target";
import { validateVaultPath, validateVaultWritePath } from "./paths";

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

/** Every blob of a commit's tree, by repository path. */
async function treeOf(
  repo: string,
  pat: string,
  commit: string
): Promise<{ tree: string; files: Map<string, TreeEntry> }> {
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
  if (t.truncated) {
    throw new Error(
      "The repository is too large to be listed in one request: the notes cannot be moved in one commit."
    );
  }
  const files = new Map<string, TreeEntry>();
  for (const e of t.tree) if (e.type === "blob") files.set(e.path, e);
  return { tree: c.tree.sha, files };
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
  const { pat, repo, branch } = t;
  const repoPaths = items.map((m) => ({
    ...m,
    rf: toRepoPath(t, m.from),
    rt: toRepoPath(t, m.to),
  }));

  let head = await headOf(repo, branch, pat);
  let base = await treeOf(repo, pat, head);
  for (let attempt = 1; ; attempt++) {
    // 2. Sources and destinations, against the base tree.
    const todo: Array<(typeof repoPaths)[number] & { entry: TreeEntry }> = [];
    let already = 0;
    const taken: string[] = [];
    const changed: string[] = [];
    const missing: string[] = [];
    for (const m of repoPaths) {
      const src = base.files.get(m.rf);
      const dst = base.files.get(m.rt);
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
    if (todo.length === 0) return { commit: null, moved: 0, already };

    // 3. The tree: blob reused at the destination, removed at the source.
    const tree = must(
      await call<{ sha: string }>("POST", `${GITHUB_API}/repos/${repo}/git/trees`, pat, {
        base_tree: base.tree,
        tree: todo.flatMap((m) => [
          { path: m.rt, mode: m.entry.mode, type: "blob", sha: m.entry.sha },
          { path: m.rf, mode: m.entry.mode, type: "blob", sha: null },
        ]),
      })
    );
    // 4. The commit.
    const commit = must(
      await call<{ sha: string }>("POST", `${GITHUB_API}/repos/${repo}/git/commits`, pat, {
        message,
        tree: tree.sha,
        parents: [head],
      })
    );
    // 5. Fast-forward the branch. Never `force`: a commit pushed meanwhile stays.
    const moved = await call<unknown>(
      "PATCH",
      `${GITHUB_API}/repos/${repo}/git/refs/heads/${encodeRepoPath(branch)}`,
      pat,
      { sha: commit.sha }
    );
    if (moved.ok) return { commit: commit.sha, moved: todo.length, already };
    if (moved.status !== 422 && moved.status !== 409) {
      throw new Error(`GitHub API error: ${moved.status} — ${moved.text.slice(0, 200)}`);
    }
    // The head moved. Rebuild on the new head only if no path of the set changed.
    const newHead = await headOf(repo, branch, pat);
    const next = await treeOf(repo, pat, newHead);
    const touched = repoPaths.flatMap((m) => [
      [m.rf, m.from],
      [m.rt, m.to],
    ]);
    const moving = touched
      .filter(([rp]) => base.files.get(rp!)?.sha !== next.files.get(rp!)?.sha)
      .map(([, vp]) => vp!);
    if (moving.length || attempt >= MAX_ATTEMPTS) {
      throw new MoveSetConflictError(
        moving.length ? [...new Set(moving)] : items.map((m) => m.from),
        "head_moved"
      );
    }
    head = newHead;
    base = next;
  }
}
