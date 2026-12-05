/**
 * VLT-01 (Kebab House phase 2): the storage interface behind the 14 vault
 * tools, the `vault://` resources and `my_context` in vault mode.
 *
 * Three implementations:
 *   - `github` (VLT-02) — the original GitHub Contents/Trees/Commits code
 *     (`./github.ts`) behind this interface. Tool outputs are unchanged.
 *   - `kv` (VLT-03) — notes in the tenant-scoped KV store (Upstash or the
 *     filesystem KV), one key per note plus an index (`./kv-backend.ts`).
 *   - `drive` (Memory spec v2, lot 2) — Markdown files in a Google Drive
 *     folder, sub-folders as paths (`./drive-backend.ts`).
 *
 * Selection (VLT-04) lives in `./select.ts`.
 *
 * The interface is shaped by what the tools need, not by either storage:
 *   - `read` / `write` / `delete` / `move` — one note at a time. `write` and
 *     `delete` take an optional `expectedVersion` (the `sha` returned by
 *     `read`): GitHub enforces it server-side (409 on mismatch), the KV
 *     backend compares it with the stored note's version.
 *   - `list` — direct children of a folder; `tree` — every file under it.
 *   - `search`, `recent`, `stats`, `health`.
 *   - `linkCandidates` / `dueCandidates` — optional narrowing hints. A
 *     backend that keeps an index (KV) answers them so `vault_backlinks` and
 *     `vault_due` read a handful of notes instead of the whole vault; when
 *     absent (GitHub) the tools scan the tree exactly as before.
 */
import { createHash } from "node:crypto";
import { VaultConflictError, VaultNotFoundError } from "@/core/connector-errors";
import { ErrorCode, McpToolError } from "@/core/errors";
import type { Provenance } from "./provenance";

export type VaultBackendKind = "github" | "kv" | "drive";

export interface VaultFile {
  path: string;
  name: string;
  /**
   * Version of the note: the git blob SHA on GitHub and KV, the MD5 of the
   * content on Drive (`md5Checksum`) — see `versionOf`.
   */
  sha: string;
  content: string;
  size: number;
}

export interface VaultListEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number;
}

export interface TreeFile {
  path: string;
  size: number;
  /** Version (see `VaultFile.sha`) when the backend knows it (import, index sync, copy). */
  sha?: string;
  /** Last change (ISO) when the backend knows it without another request (Drive). */
  mtime?: string;
}

export interface SearchResult {
  name: string;
  path: string;
  textMatches: string[];
  /** TRU-03: set when the backend already knows the note's provenance. */
  provenance?: Provenance;
}

export interface SearchOptions {
  folder?: string | undefined;
  limit: number;
  page: number;
}

export interface SearchOutcome {
  results: SearchResult[];
  totalCount: number;
  method: "github_search" | "tree_grep" | "kv_index" | "drive_search";
  /** KV only: the content scan stopped at its cap; more matches may exist. */
  truncated?: boolean;
}

export interface RecentNote {
  path: string;
  message: string;
  date: string;
  author: string;
  /**
   * Vault spec WRT-07: the note's version when the backend knows it (KV,
   * Drive) — matched with the last writer recorded by Doggybrain. Internal:
   * `vault_recent` does not show it.
   */
  version?: string;
}

export interface RecentOptions {
  folder?: string | undefined;
  since?: string | undefined;
}

/** Vault spec WRT-04: the Git author of a commit (GitHub only; the committer stays the token owner). */
export interface CommitAuthor {
  name: string;
  email: string;
}

export interface WriteOptions {
  /**
   * Commit message (GitHub) or change note (KV, shown by vault_recent). It
   * may carry trailers after a blank line (WRT-04): KV keeps the first line.
   */
  message?: string | undefined;
  /** Optimistic concurrency: the version (`sha`) the caller last read. */
  expectedVersion?: string | undefined;
  /**
   * Vault spec WRT-03 / RUL-03: create the note only if it does not exist —
   * atomically per storage (GitHub: PUT without `sha`; KV: SET NX; Drive:
   * create, list again, keep the oldest). An existing note → `VaultConflictError`.
   */
  createOnly?: boolean | undefined;
  /** WRT-04: commit author (GitHub). */
  author?: CommitAuthor | undefined;
  /**
   * Vault spec WRT-01 (read by the scoped wrapper, never by a storage): the
   * tool that writes (commit message, audit) and the escape of the unread
   * note refusal (`overwrite: true`).
   */
  tool?: string | undefined;
  overwrite?: boolean | undefined;
  /** The message used when the commit author setting is "the token owner" (the pre-lot-A one). */
  ownerMessage?: string | undefined;
}

/** WRT-01: what a write replaced without the caller having read it (protection off, or `overwrite`). */
export interface OverwroteInfo {
  /** Who wrote the replaced version, when Doggybrain recorded it. */
  by: string | null;
  at: string | null;
  /** Null when the caller may not read the note (outside its read folders). */
  previous_sha: string | null;
  /** How to get the replaced version back. */
  recover: string;
}

export interface WriteResult {
  path: string;
  sha: string;
  created: boolean;
  /** KV only: soft-limit warning (vault above the recommended total size). */
  warning?: string;
  /** WRT-01: set when an unread version was replaced (scoped wrapper only). */
  overwrote?: OverwroteInfo;
}

export interface MoveOptions {
  message?: string | undefined;
  /** Replace the destination when a note already exists there (default: refuse). */
  overwrite?: boolean | undefined;
  /** WRT-04: commit author (GitHub). */
  author?: CommitAuthor | undefined;
  /** WRT-05 (scoped wrapper only): the pre-lot-A message, used when the author setting is the token owner. */
  ownerMessage?: string | undefined;
  /**
   * Lot A (review): the version the note at the destination must still have
   * when `overwrite` replaces it (checked by the caller) — enforced by each
   * storage; a destination changed or gone meanwhile → `VaultConflictError`.
   */
  expectedDestVersion?: string | undefined;
}

/** B2 (2026-11 audit): vault_move never replaces an existing note silently. */
export function destinationExistsError(to: string): Error {
  return new Error(
    `A note already exists at ${to}. Choose another destination, or move again with ` +
      `overwrite: true to replace it.`
  );
}

export interface MoveResult {
  from: string;
  to: string;
  /** Set when the note was copied but the original could not be removed. */
  deleteError?: string;
  /** WRT-01: the destination replaced was not read by the caller (protection off). */
  overwrote?: OverwroteInfo;
}

// ── Lot B: several changes at once (vault spec §5) ─────────────────────

/**
 * Vault spec BAT-01: one operation of a batch. A storage reads:
 *   - `write`: `expectedVersion` → the note must still have it; `createOnly`
 *     → it must not exist; neither → written whatever it holds;
 *   - `append`: the note's text + `separator` + `content` (created when
 *     absent only with `createIfMissing`), at the version read;
 *   - `move`: the source (at `expectedVersion` when given) to a free
 *     destination, or one replaced with `overwrite` (at
 *     `expectedDestVersion` when given);
 *   - `delete`: at `expectedVersion` when given.
 * `overwrite` on a write or a delete is read by the scoped wrapper only
 * (the escape of the unread-note refusal, lot A).
 */
export type VaultBatchOp =
  | {
      op: "write";
      path: string;
      content: string;
      expectedVersion?: string | undefined;
      createOnly?: boolean | undefined;
      overwrite?: boolean | undefined;
    }
  | {
      op: "append";
      path: string;
      content: string;
      separator?: string | undefined;
      createIfMissing?: boolean | undefined;
    }
  | {
      op: "move";
      from: string;
      to: string;
      overwrite?: boolean | undefined;
      expectedVersion?: string | undefined;
      expectedDestVersion?: string | undefined;
    }
  | {
      op: "delete";
      path: string;
      expectedVersion?: string | undefined;
      overwrite?: boolean | undefined;
    };

export interface BatchOptions {
  /** The commit message (GitHub, one commit for the batch) or change note (KV). */
  message?: string | undefined;
  /** WRT-05: the message when commits are authored by the token owner. */
  ownerMessage?: string | undefined;
  /** WRT-04: commit author (GitHub). */
  author?: CommitAuthor | undefined;
}

export type BatchOpStatus = "applied" | "failed" | "not_attempted";

export interface VaultBatchOpResult {
  op: VaultBatchOp["op"];
  /** The note written, appended to or deleted; the destination of a move. */
  path: string;
  /** A move's source. */
  from?: string;
  status: BatchOpStatus;
  /** The note's version after the operation (not for a delete). */
  sha?: string;
  /** A write or an append created the note. */
  created?: boolean;
  /** Google Drive, a batch replayed: this operation was found already applied. */
  already?: boolean;
  error?: string;
  /** WRT-01: what the operation replaced without the caller having read it. */
  overwrote?: OverwroteInfo;
}

export interface VaultBatchOutcome {
  /** All or nothing (GitHub: one commit; KV: undone on error). False on Google Drive. */
  atomic: boolean;
  /** GitHub: the one commit of the batch. */
  commit?: string;
  /** One per operation, in the order given. */
  results: VaultBatchOpResult[];
  /** KV only: soft-limit warning. */
  warning?: string;
}

/**
 * An atomic batch was refused because notes changed (version expected not
 * found, or changed on GitHub while the commit was built): nothing was
 * written. `paths` are vault paths.
 */
export class VaultBatchConflictError extends VaultConflictError {
  constructor(readonly paths: string[]) {
    super(paths.slice(0, 5).join(", ") + (paths.length > 5 ? "…" : ""));
    this.name = "VaultBatchConflictError";
  }
}

/**
 * Lot B (security review): a path that is not a plain note — a folder, a
 * path under a note, a symbolic link or a submodule. Refused before
 * anything is written: writing there would replace a whole folder with one
 * file, or retarget a link. `index`: the batch operation, when there is one.
 */
export class VaultPathKindError extends McpToolError {
  constructor(
    readonly path: string,
    readonly reason: "folder" | "under_note" | "not_a_note",
    readonly index: number | null = null
  ) {
    const what = {
      folder: `"${path}" is a folder, not a note`,
      under_note: `"${path}" is under a note (a note cannot hold other notes)`,
      not_a_note: `"${path}" is not a plain note (a symbolic link or a submodule)`,
    }[reason];
    super({
      code: ErrorCode.INVALID_INPUT,
      toolName: "vault",
      message: `Nothing was written: ${what}.`,
      userMessage: `Nothing was written: ${what}.`,
      retryable: false,
      recovery: {
        folder: "Name a note inside the folder (e.g. a path ending in .md), not the folder itself.",
        under_note: "Choose a path whose folders are not notes.",
        not_a_note: "Leave this file alone: change it outside the vault tools if needed.",
      }[reason],
    });
    this.name = "VaultPathKindError";
  }
}

/**
 * Lot B (KV, security review): a batch failed and some of the operations
 * already applied could not be put back — another writer changed those
 * notes after the batch wrote them, and their change is kept. `cause`: the
 * error that stopped the batch.
 */
export class VaultBatchRollbackError extends Error {
  constructor(
    readonly notRestored: string[],
    override readonly cause: unknown
  ) {
    super(
      `The batch failed and ${notRestored.length} note(s) it had already changed were changed again by someone else, so they were left as they are: ${notRestored.join(", ")}.`
    );
    this.name = "VaultBatchRollbackError";
  }
}

export interface VaultStats {
  totalNotes: number;
  totalSize: number;
  folderCounts: Record<string, number>;
  /** KV only: soft-limit warning. */
  warning?: string;
}

export interface VaultHealth {
  ok: boolean;
  backend: VaultBackendKind;
  message: string;
  details?: Record<string, unknown>;
}

export interface VaultBackend {
  readonly kind: VaultBackendKind;
  read(path: string): Promise<VaultFile>;
  write(path: string, content: string, opts?: WriteOptions): Promise<WriteResult>;
  delete(path: string, opts?: WriteOptions): Promise<{ path: string; overwrote?: OverwroteInfo }>;
  move(from: string, to: string, opts?: MoveOptions): Promise<MoveResult>;
  list(folder?: string): Promise<VaultListEntry[]>;
  tree(folder?: string): Promise<TreeFile[]>;
  search(query: string, opts: SearchOptions): Promise<SearchOutcome>;
  recent(limit: number, opts?: RecentOptions): Promise<RecentNote[]>;
  stats(folder?: string): Promise<VaultStats>;
  health(): Promise<VaultHealth>;
  /** Paths of notes that may link to `path` (superset). Absent → scan the tree. */
  linkCandidates?(path: string): Promise<string[]>;
  /** Paths of notes under `folder` that declare `resurface`. Absent → scan the tree. */
  dueCandidates?(folder?: string): Promise<string[]>;
  /**
   * Vault spec BAT-01: apply `ops` together — atomically on GitHub (one
   * commit) and KV (undone on error); in order on Google Drive, stopping at
   * the first error (`atomic: false`). Absent → applied one by one
   * (`sequentialBatch`). An atomic storage throws when nothing was written.
   */
  batch?(ops: VaultBatchOp[], opts?: BatchOptions): Promise<VaultBatchOutcome>;
}

/**
 * MST-03: a backend that knows when a note last changed (ISO, null when
 * unknown) — which copy of a conflict is newer. Kept out of `VaultBackend`:
 * only the copy between storages uses it, on the raw backends.
 */
export interface DatedVaultBackend extends VaultBackend {
  modifiedAt?(path: string): Promise<string | null>;
}

/**
 * The version a backend gives to `content`: the git blob SHA (`git
 * hash-object`) on GitHub and KV, the MD5 of the bytes on Drive. Lets two
 * storages be compared without reading both (MST-03).
 */
export function versionOf(kind: VaultBackendKind, content: string): string {
  const buf = Buffer.from(content, "utf8");
  if (kind === "drive") return createHash("md5").update(buf).digest("hex");
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

/** Two backends name versions the same way (same content → same `sha`). */
export function sameVersionScheme(a: VaultBackendKind, b: VaultBackendKind): boolean {
  return (a === "drive") === (b === "drive");
}

/**
 * Notes per folder, total size — the `vault_stats` computation, shared by
 * both backends so the numbers mean the same thing. Only `.md` files count.
 */
export function computeStats(tree: TreeFile[]): VaultStats {
  const folderCounts: Record<string, number> = {};
  let totalNotes = 0;
  let totalSize = 0;
  for (const file of tree) {
    if (!file.path.endsWith(".md")) continue;
    totalNotes++;
    totalSize += file.size || 0;
    const folder = file.path.includes("/") ? file.path.split("/").slice(0, -1).join("/") : "(root)";
    folderCounts[folder] = (folderCounts[folder] || 0) + 1;
  }
  return { totalNotes, totalSize, folderCounts };
}

/**
 * Read the first of `paths` that exists (B1: a path given without `.md` may
 * name a note stored with it, or a legacy note stored without it). Rethrows
 * the first "not found" when none exists, and any other error at once.
 */
export async function readFirstExisting(vault: VaultBackend, paths: string[]): Promise<VaultFile> {
  let firstMissing: unknown = null;
  for (const p of paths) {
    try {
      return await vault.read(p);
    } catch (err) {
      if (!(err instanceof VaultNotFoundError)) throw err;
      firstMissing ??= err;
    }
  }
  throw firstMissing ?? new VaultNotFoundError(paths[0] ?? "");
}
