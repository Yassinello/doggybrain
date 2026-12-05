/**
 * VLT-02 (Kebab House phase 2): the GitHub backend — the original GitHub
 * Contents/Trees/Commits code (`./github.ts`, unchanged) behind the
 * `VaultBackend` interface. Every method delegates to the same function the
 * tools used to call, with the same arguments, so tool outputs and GitHub
 * API traffic are identical to the pre-interface code.
 *
 * Vault spec lot B: `move` and `batch` are one commit each through the Git
 * Data API (`./github-moveset.ts`, BAT-02 / BAT-03); the other writes keep
 * one Contents API commit per note (BAT-05).
 *
 * MST-01 / MST-02: `createGithubVaultBackend(target)` builds the same
 * backend for the repository chosen in Memory → Storage (its token, branch
 * and root folder): every call runs inside `withGithubTarget`. Without a
 * target (`githubVaultBackend`) the functions read the environment.
 */
import { toMsg } from "@/core/error-utils";
import {
  checkVaultHealth,
  vaultDelete,
  vaultLastModified,
  vaultList,
  vaultRead,
  vaultRecentCommits,
  vaultSearch,
  vaultTree,
  vaultWrite,
} from "./github";
import { withGithubTarget, type GithubTarget } from "./github-target";
import { VaultConflictError, VaultNotFoundError } from "@/core/connector-errors";
import {
  computeStats,
  destinationExistsError,
  VaultBatchConflictError,
  type DatedVaultBackend,
  type MoveOptions,
} from "./backend";
import { batchOpTarget, checkBatchShape, resolveAppends } from "./batch";
import { commitChangeSet, RepositoryTooLargeError } from "./github-moveset";

export interface GithubVaultBackend extends DatedVaultBackend {
  readonly kind: "github";
  /** Run `fn` against this backend's repository (the index reads blobs through it). */
  run<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * The move of before lot B (copy, then delete the original), kept for a
 * repository too large to be listed in one request (its tree cannot be
 * rebuilt in one commit): the copy may stay if the delete fails
 * (`deleteError`, the tool answers `partial_move`).
 */
async function legacyMove(from: string, to: string, opts: MoveOptions | undefined) {
  const source = await vaultRead(from);
  let destSha: string | undefined;
  try {
    destSha = (await vaultRead(to)).sha;
  } catch (error) {
    if (!(error instanceof VaultNotFoundError)) throw error;
  }
  if (destSha && !opts?.overwrite) throw destinationExistsError(to);
  if (opts?.expectedDestVersion !== undefined && destSha !== opts.expectedDestVersion) {
    throw new VaultConflictError(to);
  }
  const author = { author: opts?.author };
  const message = opts?.message || opts?.ownerMessage;
  await vaultWrite(to, source.content, message, destSha, author);
  try {
    await vaultDelete(from, message, source.sha, author);
  } catch (error) {
    return { from, to, deleteError: toMsg(error) };
  }
  return { from, to };
}

export function createGithubVaultBackend(target?: () => GithubTarget): GithubVaultBackend {
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    target ? withGithubTarget(target(), fn) : fn();

  return {
    kind: "github",
    run,

    read: (path) => run(() => vaultRead(path)),

    write: (path, content, opts) =>
      run(() =>
        vaultWrite(path, content, opts?.message || opts?.ownerMessage, opts?.expectedVersion, {
          author: opts?.author,
          createOnly: opts?.createOnly,
        })
      ),

    delete: (path, opts) =>
      run(() =>
        vaultDelete(path, opts?.message || opts?.ownerMessage, opts?.expectedVersion, {
          author: opts?.author,
        })
      ),

    move: (from, to, opts) =>
      run(async () => {
        if (from === to) throw new Error("Source and destination are the same path");
        // Vault spec BAT-03: one commit (Git Data API) — never a copy left
        // behind without its delete, never a note lost between two calls.
        try {
          await commitChangeSet(
            [
              {
                op: "move",
                from,
                to,
                overwrite: opts?.overwrite,
                // Lot A (review): the destination replaced is the version the caller checked.
                expectedDestVersion: opts?.expectedDestVersion,
              },
            ],
            opts?.message || opts?.ownerMessage || `Move ${from} → ${to}`,
            opts?.author
          );
        } catch (error) {
          if (error instanceof RepositoryTooLargeError) return legacyMove(from, to, opts);
          // The single-note contract: a plain conflict naming the note.
          if (error instanceof VaultBatchConflictError) {
            throw new VaultConflictError(error.paths[0] ?? to);
          }
          throw error;
        }
        return { from, to };
      }),

    batch: (ops, opts) =>
      run(async () => {
        checkBatchShape(ops);
        // Appends become writes at the version read: the commit refuses a change made meanwhile.
        const items = await resolveAppends((p) => vaultRead(p), ops);
        const r = await commitChangeSet(
          items,
          opts?.message || opts?.ownerMessage || `Batch of ${ops.length} changes via Doggybrain`,
          opts?.author
        );
        return {
          atomic: true,
          commit: r.commit,
          results: ops.map((op, i) => ({
            op: op.op,
            path: batchOpTarget(op),
            ...(op.op === "move" ? { from: op.from } : {}),
            status: "applied" as const,
            ...(r.items[i]?.sha !== undefined ? { sha: r.items[i]!.sha } : {}),
            ...(op.op === "write" || op.op === "append"
              ? { created: r.items[i]?.created === true }
              : {}),
          })),
        };
      }),

    list: (folder) => run(() => vaultList(folder)),

    tree: (folder) => run(() => vaultTree(folder)),

    search: (query, opts) => run(() => vaultSearch(query, opts.folder, opts.limit, opts.page)),

    recent: (limit, opts) => run(() => vaultRecentCommits(limit, opts?.folder, opts?.since)),

    async stats(folder) {
      return computeStats(await run(() => vaultTree(folder)));
    },

    modifiedAt: (path) => run(() => vaultLastModified(path)),

    async health() {
      let h: Awaited<ReturnType<typeof checkVaultHealth>>;
      try {
        h = await run(() => checkVaultHealth());
      } catch (error) {
        return { ok: false, backend: "github", message: toMsg(error) };
      }
      return {
        ok: h.ok,
        backend: "github",
        message: h.ok ? "GitHub repository reachable" : `GitHub API error ${h.error ?? ""}`.trim(),
        details: {
          patValid: h.patValid,
          repoAccessible: h.repoAccessible,
          rateLimit: h.rateLimit,
          // WRT-06: a public repository publishes the commit authors (the AI clients' names).
          ...(h.private === false ? { public: true } : {}),
        },
      };
    },
  };
}

/** The GitHub vault of the environment (`GITHUB_PAT`, `GITHUB_REPO`). */
export const githubVaultBackend: GithubVaultBackend = createGithubVaultBackend();
