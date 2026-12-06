/**
 * Vault spec, lot A — "safe writes": the layer common to the three
 * storages (KV, GitHub, Drive) that the scoped wrapper (`./scoped.ts`) runs
 * around every write of an MCP client.
 *
 * §4.1 Concurrency (WRT-01, owner's decision 3). The server remembers which
 * version of each note each client has read:
 *
 *   1. `sha` given: unchanged (refused when the note moved); the refusal
 *      carries the current content.
 *   2. no `sha`, the note exists, and this client has NOT read it at its
 *      current version (never, forgotten, or an older version): refused
 *      (`VaultWriteConflictError`) with `current_sha`, the last writer and
 *      date when known, and the current content (whole up to 20 KB, else an
 *      excerpt). Content returned whole COUNTS AS READ: the same call made
 *      again goes through, without another read.
 *   3. no `sha`, read (or last written) by this client at its current
 *      version: the write goes through — with that version as the expected
 *      one, so a change made meanwhile is still caught.
 *   4. `overwrite: true`: case 2 lets the write through; traced in the
 *      audit; the answer says what was replaced (`overwrote`).
 *   5. the note does not exist: created — create-only, so a note created
 *      meanwhile by someone else is refused instead of replaced.
 *
 * Setting "Protect unread notes" off (Memory → Storage → Writes): case 2
 * behaves as case 4. The same rules apply to `vault_delete`, to the
 * destination `vault_move` replaces, and to `save_article` over an existing
 * note. `vault_append` passes the version it read (case 1) and retries
 * itself (WRT-03).
 *
 * Server memory (tenant KV, agent state: never exported nor restored):
 *   - `vault:seen:<client>:<hash(path)>` → version, 7 days — set by
 *     `vault_read`, `vault_batch_read`, the `vault://` resources, the
 *     refusals of case 2 (content returned whole) and the client's own
 *     writes. `<client>` is the device id, plus the client software (a hash
 *     of its User-Agent) when the transport identified it: two AI clients
 *     sharing one key do not share what they read. Bounded by time: every
 *     key expires 7 days after its last write; one key per note and per
 *     client app that read it (an app whose User-Agent changes starts new
 *     keys, and the old ones expire).
 *   - `vault:lastwriter:<hash(path)>` → `{ client, label, version, date }`,
 *     30 days: who wrote a note last through Doggybrain (refusals, and the
 *     `author` of `vault_recent` on KV and Drive, WRT-07).
 *   - `vault:prev:<hash(path)>` → the last 3 versions replaced or deleted
 *     without having been read (KV storage only, each kept 7 days, written
 *     only once the write succeeded, purged when the note is deleted):
 *     `vault_read` with `previous: true` gives them back. GitHub keeps the
 *     history, Drive its revisions.
 *
 * Read folders (security review): a refusal shows a note only when the
 * caller may read it (`canRead`, the scoped wrapper's read rules); outside
 * its read folders the refusal carries no content, version nor writer. A
 * returned content that comes from outside the user (`provenance:
 * external`, an agent's note, an unreadable frontmatter) is framed as
 * untrusted data, as `vault_read` frames it.
 *
 * WRT-04 / WRT-05 (owner's decision 2) — the commit identity, setting
 * "Commit author" (default: each AI client, existing instances included):
 * author `"<client> via Doggybrain" <client-<id>@users.noreply.doggybrain.invalid>`
 * (`<client>` is the name the owner gave the key, else the name the app
 * declares marked "(self-reported)"; `<id>` the device id, else a keyed
 * hash of the token id — never the token id itself),
 * committer left to GitHub (the token owner), message `<client>: <tool>
 * <path>` (≤ 72 characters) or the client's own message, and the trailers
 * `Doggybrain-Client: <id>` / `Doggybrain-Tool: <tool>`. "The token owner":
 * exactly the messages and author of before (no client name anywhere).
 */
import { createHash, createHmac } from "node:crypto";
import { VaultConflictError, VaultNotFoundError } from "@/core/connector-errors";
import { getContextKVStore } from "@/core/request-context";
import type { KVStore } from "@/core/kv-store";
import { frameText, untrustedFramingEnabled } from "@/core/untrusted-content";
import { getSigningSecret } from "@/core/signing-secret";
import { deviceDisplayName, hasDeviceName } from "@/core/device-name";
import { BRAND } from "@/core/constants/brand";
import { toMsg } from "@/core/error-utils";
import { recordAuditEvent } from "@/core/audit";
import { getCallerMeta, type CallerMeta } from "@/core/token-scope";
import { readVaultWriteSettings, type VaultWriteSettings } from "@/core/vault-write-settings";
import {
  destinationExistsError,
  VaultBatchConflictError,
  VaultPathKindError,
  type BatchOptions,
  type CommitAuthor,
  type MoveOptions,
  type MoveResult,
  type OverwroteInfo,
  type RecentNote,
  type VaultBackend,
  type VaultBackendKind,
  type VaultBatchOp,
  type VaultBatchOpResult,
  type VaultBatchOutcome,
  type VaultFile,
  type WriteOptions,
  type WriteResult,
} from "./backend";
import { APPEND_SEPARATOR, appendedNote, batchOpPaths, batchOpTarget } from "./batch";
import { hasUnreadableFrontmatter, noteAgent, noteProvenance } from "./provenance";
import {
  BATCH_RETRY_KEY_PREFIX,
  LAST_WRITER_KEY_PREFIX,
  pathHash,
  previousKey,
  SEEN_KEY_PREFIX,
} from "./write-memory-keys";

export { LAST_WRITER_KEY_PREFIX, PREVIOUS_KEY_PREFIX, SEEN_KEY_PREFIX } from "./write-memory-keys";
/** At most this many replaced versions are kept per note (KV storage). */
export const PREVIOUS_MAX = 3;
export const SEEN_TTL_SECONDS = 7 * 24 * 3600;
export const LAST_WRITER_TTL_SECONDS = 30 * 24 * 3600;
export const PREVIOUS_TTL_SECONDS = 7 * 24 * 3600;
/** Lot B (Drive): how long a batch that stopped partway can be sent again as a replay. */
export const BATCH_RETRY_TTL_SECONDS = 3600;
/** A refusal carries the whole note up to this size, else an excerpt. */
export const CONFLICT_CONTENT_MAX_BYTES = 20 * 1024;
const EXCERPT_CHARS = 4000;
/** WRT-05: commit subject length. */
export const COMMIT_SUBJECT_MAX = 72;
const LABEL_MAX = 60;
/** The label as it appears in a commit subject (the author keeps up to 60). */
const SUBJECT_LABEL_MAX = 32;
export const NOREPLY_DOMAIN = "users.noreply.doggybrain.invalid";

// ── Who writes ────────────────────────────────────────────────────────

export interface VaultWriter {
  /** Stable internal id (device id, else token id): server memory and audit, never published. */
  id: string;
  /** The device id when the key has one (published in commits as is). */
  deviceId?: string | null;
  /** The token id (only ever published through a keyed hash). */
  tokenId?: string;
  /** What reads are remembered under: the id, plus the client software when known. */
  key: string;
  /** Owner-facing name of the client (one line, no `<>`, ≤ 60 characters). */
  label: string;
}

const ID_RE = /[^A-Za-z0-9_-]/g;

/** WRT-04: one line, without `<` `>` or control characters, at most 60 characters. */
export function cleanClientLabel(label: string): string {
  const one = label
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (one.length <= LABEL_MAX) return one || "Unnamed device";
  return `${one.slice(0, LABEL_MAX - 1).trimEnd()}…`;
}

const SELF_REPORTED = " (self-reported)";

/**
 * The writer behind an MCP caller, or null (no token: server code, the
 * owner on loopback). Its label is the name the owner gave the key; else
 * the name the app declares, marked "(self-reported)" (an app can call
 * itself anything); else "Unnamed device · <id>".
 */
export function vaultWriterOf(meta: CallerMeta | null | undefined): VaultWriter | null {
  if (!meta || !meta.tokenId) return null;
  const id = (meta.deviceId ?? meta.tokenId).replace(ID_RE, "_").slice(0, 64) || "unknown";
  const ua = meta.client?.uaHash ?? null;
  const key = ua && /^[0-9a-f]{6,64}$/.test(ua) ? `${id}.${ua}` : id;
  const declared = meta.client?.name?.trim();
  const label = hasDeviceName(meta.label)
    ? cleanClientLabel(meta.label)
    : declared
      ? `${cleanClientLabel(declared)
          .slice(0, LABEL_MAX - SELF_REPORTED.length)
          .trimEnd()}${SELF_REPORTED}`
      : cleanClientLabel(deviceDisplayName({ label: meta.label, tokenId: meta.tokenId }));
  const deviceId = meta.deviceId ? meta.deviceId.replace(ID_RE, "_").slice(0, 64) : null;
  return { id, key, label, deviceId, tokenId: meta.tokenId };
}

/**
 * The id published in commits (trailer, noreply email): the device id, else
 * `key-` + an HMAC of the token id with the instance's signing secret —
 * never the token id itself.
 */
export async function publicClientId(
  writer: VaultWriter,
  secret: () => Promise<string> = getSigningSecret
): Promise<string> {
  if (writer.deviceId) return writer.deviceId;
  const tokenId = writer.tokenId ?? writer.id;
  let key: string;
  try {
    key = await secret();
  } catch {
    // silent-swallow-ok: without the instance secret, a domain-separated hash.
    key = "doggybrain-client-id";
  }
  const mac = createHmac("sha256", key).update(`vault-client:${tokenId}`).digest("hex");
  return `key-${mac.slice(0, 16)}`;
}

// ── Keys ──────────────────────────────────────────────────────────────

export function seenKey(writer: Pick<VaultWriter, "key">, path: string): string {
  return `${SEEN_KEY_PREFIX}${writer.key}:${pathHash(path)}`;
}

/**
 * Lot B (Drive): the marker of a batch that stopped partway, per client and
 * per batch (a hash of its operations). Only while it exists is the same
 * batch sent again a replay: ops found applied by this client are skipped.
 */
export function batchRetryKey(
  writer: Pick<VaultWriter, "key">,
  ops: readonly VaultBatchOp[]
): string {
  const hash = createHash("sha256").update(JSON.stringify(ops), "utf8").digest("hex");
  return `${BATCH_RETRY_KEY_PREFIX}${writer.key}:${hash.slice(0, 32)}`;
}

function lastWriterKey(path: string): string {
  return `${LAST_WRITER_KEY_PREFIX}${pathHash(path)}`;
}

const VERSION_RE = /^[0-9a-f]{16,64}$/i;

export async function rememberRead(
  kv: KVStore,
  writer: Pick<VaultWriter, "key">,
  path: string,
  version: string
): Promise<void> {
  if (!VERSION_RE.test(version)) return;
  await kv.set(seenKey(writer, path), version, SEEN_TTL_SECONDS);
}

export async function seenVersion(
  kv: KVStore,
  writer: Pick<VaultWriter, "key">,
  path: string
): Promise<string | null> {
  const v = await kv.get(seenKey(writer, path));
  return v && VERSION_RE.test(v) ? v : null;
}

export interface LastWriter {
  client: string;
  label: string;
  version: string;
  date: string;
}

function parseLastWriter(raw: string | null): LastWriter | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<LastWriter>;
    if (
      typeof v.client !== "string" ||
      typeof v.label !== "string" ||
      typeof v.version !== "string" ||
      typeof v.date !== "string"
    ) {
      return null;
    }
    return { client: v.client, label: v.label, version: v.version, date: v.date };
  } catch {
    // silent-swallow-ok: an unreadable record is no record.
    return null;
  }
}

export async function lastWriterOf(kv: KVStore, path: string): Promise<LastWriter | null> {
  return parseLastWriter(await kv.get(lastWriterKey(path)));
}

async function recordLastWriter(
  kv: KVStore,
  writer: VaultWriter,
  path: string,
  version: string
): Promise<void> {
  const value: LastWriter = {
    client: writer.id,
    label: writer.label,
    version,
    date: new Date().toISOString(),
  };
  await kv.set(lastWriterKey(path), JSON.stringify(value), LAST_WRITER_TTL_SECONDS);
}

/** KV storage: a version replaced or deleted without having been read (7 days). */
export interface PreviousVersion {
  path: string;
  sha: string;
  content: string;
  at: string;
  by: string;
}

function parsePrevious(v: unknown, path: string): PreviousVersion | null {
  if (!v || typeof v !== "object") return null;
  const p = v as Partial<PreviousVersion>;
  if (typeof p.content !== "string" || typeof p.sha !== "string") return null;
  return {
    path: typeof p.path === "string" ? p.path : path,
    sha: p.sha,
    content: p.content,
    at: typeof p.at === "string" ? p.at : "",
    by: typeof p.by === "string" ? p.by : "",
  };
}

/** The kept versions of `path`, newest first, each at most 7 days old. */
export async function readPreviousVersions(
  path: string,
  kv: KVStore = getContextKVStore()
): Promise<PreviousVersion[]> {
  const raw = await kv.get(previousKey(path));
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    // silent-swallow-ok: an unreadable record is no record.
    return [];
  }
  // A record of the first lot A build held one version, not a list.
  const items: unknown[] = Array.isArray(list) ? list : [list];
  const oldest = Date.now() - PREVIOUS_TTL_SECONDS * 1000;
  return items
    .map((v) => parsePrevious(v, path))
    .filter((v): v is PreviousVersion => v !== null && (Date.parse(v.at) || 0) >= oldest)
    .slice(0, PREVIOUS_MAX);
}

/** Keep `version` in front of the kept ones (never replacing them: the last 3 stay). */
async function keepPreviousVersion(kv: KVStore, version: PreviousVersion): Promise<void> {
  const kept = await readPreviousVersions(version.path, kv);
  const next = [version, ...kept].slice(0, PREVIOUS_MAX);
  await kv.set(previousKey(version.path), JSON.stringify(next), PREVIOUS_TTL_SECONDS);
}

// ── Commit identity (WRT-04, WRT-05) ──────────────────────────────────

/** WRT-04: the author; `publicId` from `publicClientId` (enough of it to stay unique). */
export function commitAuthorOf(writer: VaultWriter, publicId: string): CommitAuthor {
  const short =
    publicId
      .replace(/[^A-Za-z0-9]/g, "")
      .toLowerCase()
      .slice(0, 24) || "unknown";
  return {
    name: `${writer.label} via ${BRAND.displayName}`,
    email: `client-${short}@${NOREPLY_DOMAIN}`,
  };
}

/** Shorten `s` to `max` characters by cutting its middle. */
function middleCut(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 1) return "…".slice(0, max);
  const head = Math.ceil((max - 1) / 2);
  const tail = max - 1 - head;
  return `${s.slice(0, head)}…${tail > 0 ? s.slice(s.length - tail) : ""}`;
}

/** WRT-05: `<client>: <tool> <path>`, at most 72 characters (the path is cut in the middle). */
export function defaultCommitSubject(label: string, tool: string, target: string): string {
  const who =
    label.length > SUBJECT_LABEL_MAX
      ? `${label.slice(0, SUBJECT_LABEL_MAX - 1).trimEnd()}…`
      : label;
  const prefix = `${who}: ${tool} `;
  return prefix + middleCut(target, Math.max(8, COMMIT_SUBJECT_MAX - prefix.length));
}

/** The commit message: the subject, a blank line, the trailers. */
export function commitMessageWithTrailers(subject: string, publicId: string, tool: string): string {
  const s = subject.trim() || "Update";
  return `${s}\n\nDoggybrain-Client: ${publicId}\nDoggybrain-Tool: ${tool}`;
}

interface Identity {
  message: string | undefined;
  author: CommitAuthor | undefined;
}

function identityFor(
  settings: VaultWriteSettings,
  writer: VaultWriter,
  publicId: string,
  tool: string,
  target: string,
  message: string | undefined,
  ownerMessage: string | undefined
): Identity {
  if (settings.commitAuthor === "owner") {
    // The switch: exactly as before lot A.
    return { message: message || ownerMessage, author: undefined };
  }
  const subject = message?.trim() ? message : defaultCommitSubject(writer.label, tool, target);
  return {
    message: commitMessageWithTrailers(subject, publicId, tool),
    author: commitAuthorOf(writer, publicId),
  };
}

// ── Refusal ───────────────────────────────────────────────────────────

export type ConflictReason = "unread" | "changed" | "unread_destination";

export interface WriteConflictDetails {
  path: string;
  reason: ConflictReason;
  /** The note's version now (null: it no longer exists). */
  current_sha: string | null;
  /** Who changed it last through Doggybrain, and when — when known. */
  last_change: { by: string; at: string } | null;
  /** The current content: whole up to 20 KB, else an excerpt (`content_truncated`). */
  content: string | null;
  content_truncated: boolean;
  /** The content returned counts as read: the same call made again goes through. */
  counted_as_read: boolean;
  /** What to do next. */
  conduct: string;
}

const REASON_TEXT: Record<ConflictReason, string> = {
  unread:
    "you have not read this note at its current version (another client, the owner or an app may have changed it)",
  changed: "the note changed since the version (sha) you gave",
  unread_destination:
    "you have not read the note at the destination at its current version, and the move would replace it",
};

/**
 * WRT-01: a write refused because the client did not read the note at its
 * current version. A `VaultConflictError` (same code, retryable), with the
 * note's current state for the client.
 */
export class VaultWriteConflictError extends VaultConflictError {
  readonly details: WriteConflictDetails;
  constructor(details: WriteConflictDetails) {
    super(details.path);
    this.name = "VaultWriteConflictError";
    this.details = details;
    // McpToolError fields are readonly: shape the user-facing text here.
    Object.defineProperty(this, "userMessage", {
      value: `Nothing was written to "${details.path}": ${REASON_TEXT[details.reason]}.`,
    });
    Object.defineProperty(this, "recovery", { value: details.conduct });
  }
}

/** The JSON a tool answers for a refused write. */
export function writeConflictPayload(err: VaultWriteConflictError): Record<string, unknown> {
  const d = err.details;
  return {
    success: false,
    error: "conflict",
    reason: d.reason,
    message: err.userMessage,
    path: d.path,
    current_sha: d.current_sha,
    last_change: d.last_change,
    content: d.content,
    ...(d.content_truncated ? { content_truncated: true } : {}),
    counted_as_read: d.counted_as_read,
    conduct: d.conduct,
  };
}

/** A tool result for a refused write (`isError`), or null when `err` is something else. */
export function writeConflictResult(
  err: unknown
): { content: Array<{ type: "text"; text: string }>; isError: true } | null {
  if (!(err instanceof VaultWriteConflictError)) return null;
  return {
    content: [{ type: "text", text: JSON.stringify(writeConflictPayload(err), null, 2) }],
    isError: true,
  };
}

/** A note's text from outside the user: framed as `vault_read` would frame it. */
export function frameNoteIfUntrusted(
  path: string,
  content: string,
  full = content,
  /** Lot D: agent content by its path (agents folder, a hidden work folder). */
  agentPath = false
): string {
  if (!untrustedFramingEnabled()) return content;
  const untrusted =
    agentPath ||
    noteProvenance(full) === "external" ||
    noteAgent(full) !== null ||
    hasUnreadableFrontmatter(full);
  return untrusted ? frameText(content, `vault note ${path}`) : content;
}

const UNREADABLE_CONDUCT =
  "This note is outside this client's read folders: Doggybrain does not show it. It can only be replaced or deleted with overwrite: true; the owner sets the folders in Doggybrain → Profiles (Accounts & data).";

const BATCH_UNSHOWN_CONDUCT =
  "Several notes of this batch were refused: this one is not shown, to keep the answer short. Read it with vault_read or vault_batch_read, then call vault_batch_write again.";

/** Lot B: a batch shows at most this much refused text in all (each note: 20 KB at most). */
export const BATCH_CONFLICT_CONTENT_MAX_BYTES = 100 * 1024;

/**
 * Vault spec §5.1 / WRT-01: a batch refused because some of its notes were
 * not read at their current version, or changed: nothing was written. One
 * entry per refused operation, each a lot A refusal (content counted as
 * read when shown whole): calling the same batch again goes through.
 */
export class VaultBatchWriteConflictError extends VaultConflictError {
  constructor(
    readonly conflicts: Array<{
      index: number;
      op: VaultBatchOp["op"];
      error: VaultWriteConflictError;
    }>
  ) {
    super(conflicts.map((c) => c.error.details.path).join(", "));
    this.name = "VaultBatchWriteConflictError";
  }
}

/** Lot B: one operation of a batch refused for another reason (missing note, destination taken). */
export class VaultBatchOpError extends Error {
  constructor(
    readonly index: number,
    readonly op: VaultBatchOp["op"],
    readonly reason: unknown
  ) {
    super(toMsg(reason));
    this.name = "VaultBatchOpError";
  }
}

/** The text of a note without its frontmatter block. */
function bodyText(content: string): string {
  if (!content.startsWith("---")) return content.trim();
  const end = content.indexOf("\n---", 3);
  return (end === -1 ? content : content.slice(end + 4)).trim();
}

/** WRT-05 for a batch: its first note, and how many more. */
export function batchCommitTarget(ops: readonly VaultBatchOp[]): string {
  const first = ops[0] ? batchOpTarget(ops[0]) : "";
  return ops.length > 1 ? `${first} +${ops.length - 1}` : first;
}

const BATCH_TOOL = "vault_batch_write";
/** Lot B: notes of a batch read at once before planning. */
const BATCH_READ_CONCURRENCY = 8;
/** Lot B: an atomic batch that lost a race on appended notes only is planned again (4 attempts). */
const BATCH_APPEND_BACKOFF_MS = [200, 400, 800] as const;
let batchSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Tests: no real wait between attempts. */
export function __setBatchSleepForTests(fn: ((ms: number) => Promise<void>) | null): void {
  batchSleep = fn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
}

function conductFor(
  op: "write" | "delete" | "move",
  reason: ConflictReason,
  whole: boolean
): string {
  if (!whole) {
    return "The note is long: only an excerpt is shown. Read it with vault_read, then write again (or pass overwrite: true to replace it anyway).";
  }
  if (reason === "changed") {
    return "Merge your change into the current content above, then write again with sha: current_sha (or without sha: you now count as having read it).";
  }
  if (op === "delete") {
    return "Check the current content above. If it should still go, call vault_delete again: it now goes through.";
  }
  if (op === "move") {
    return "Check the note at the destination (content above). To replace it, call vault_move again with overwrite: true: it now goes through.";
  }
  return "Merge your change into the current content above and write again: the same call now goes through (you count as having read it). To replace the note without merging, pass overwrite: true.";
}

// ── The guard ─────────────────────────────────────────────────────────

export interface WriteGuardDeps {
  /** Default: the tenant's KV. */
  kv?: () => KVStore;
  /** Default: the tenant's `settings:vaultWrites`. */
  settings?: () => Promise<VaultWriteSettings>;
  /**
   * Whether the caller may read `path` (its read folders). A refusal shows
   * nothing of a note it may not read. Default: everything.
   */
  canRead?: (path: string) => boolean;
  /**
   * Lot D (security review): a path whose text is agent content for this
   * caller whatever its frontmatter says (the agents folder, another
   * profile's hidden work folder): framed when a refusal shows it.
   * Default: none.
   */
  isAgentPath?: (path: string) => Promise<boolean>;
  /** The secret of the published client id. Default: the instance's signing secret. */
  secret?: () => Promise<string>;
}

export interface WriteGuard {
  write(
    path: string,
    opts: WriteOptions | undefined,
    perform: (opts: WriteOptions) => Promise<WriteResult>
  ): Promise<WriteResult>;
  delete(
    path: string,
    opts: WriteOptions | undefined,
    perform: (opts: WriteOptions) => Promise<{ path: string }>
  ): Promise<{ path: string; overwrote?: OverwroteInfo }>;
  move(
    from: string,
    to: string,
    opts: MoveOptions | undefined,
    perform: (opts: MoveOptions) => Promise<MoveResult>
  ): Promise<MoveResult>;
  /**
   * Lot B (§5.1): the concurrency rules of each operation of a batch, all
   * checked before anything is written (`VaultBatchWriteConflictError`,
   * `VaultBatchOpError`); `perform` gets the operations as the storage
   * applies them (appends resolved, versions expected set). `atomic: false`
   * (Google Drive): an operation found already applied by this client (a
   * batch replayed after a partial failure) is reported, not done again.
   */
  batch(
    ops: VaultBatchOp[],
    opts: BatchOptions | undefined,
    perform: (ops: VaultBatchOp[], opts: BatchOptions) => Promise<VaultBatchOutcome>,
    mode: { atomic: boolean }
  ): Promise<VaultBatchOutcome>;
  /** WRT-07: the client as the author of notes listed by `vault_recent` (KV, Drive). */
  recent(notes: RecentNote[]): Promise<RecentNote[]>;
  /** The id published in this client's commits. */
  publicId(): Promise<string>;
}

/** Best effort: bookkeeping never fails a write that happened. */
async function quietly(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch {
    // silent-swallow-ok: the write itself succeeded; the server memory is a convenience.
  }
}

function recoverText(kind: VaultBackendKind, path: string, sha: string): string {
  if (kind === "github") {
    return `The replaced version is in the repository history (blob ${sha}): open the history of ${path} on GitHub.`;
  }
  if (kind === "drive") {
    return "Google Drive keeps the replaced version: open the file's version history (Manage versions) in Google Drive.";
  }
  return `Doggybrain keeps the replaced version for 7 days: read it with vault_read (path: "${path}", previous: true).`;
}

/**
 * The guard of one client's writes on `inner` (the storage as the scoped
 * wrapper sees it). `writer === null` (no token) returns null: no guard.
 */
export function createWriteGuard(
  inner: VaultBackend,
  writer: VaultWriter,
  deps: WriteGuardDeps = {}
): WriteGuard {
  const kvOf = deps.kv ?? (() => getContextKVStore());
  let settingsP: Promise<VaultWriteSettings> | null = null;
  const settings = (): Promise<VaultWriteSettings> =>
    (settingsP ??= (deps.settings ?? (() => readVaultWriteSettings(kvOf())))());
  const canRead = deps.canRead ?? (() => true);
  const isAgentPath = deps.isAgentPath ?? (async () => false);
  let publicIdP: Promise<string> | null = null;
  const publicId = (): Promise<string> =>
    (publicIdP ??= publicClientId(writer, deps.secret ?? getSigningSecret));
  const identity = async (
    s: VaultWriteSettings,
    tool: string,
    target: string,
    message: string | undefined,
    ownerMessage: string | undefined
  ): Promise<Identity> =>
    identityFor(
      s,
      writer,
      s.commitAuthor === "owner" ? "" : await publicId(),
      tool,
      target,
      message,
      ownerMessage
    );

  async function readCurrent(path: string): Promise<VaultFile | null> {
    try {
      return await inner.read(path);
    } catch (err) {
      if (err instanceof VaultNotFoundError) return null;
      throw err;
    }
  }

  async function refusal(
    op: "write" | "delete" | "move",
    path: string,
    reason: ConflictReason,
    known?: VaultFile | null,
    /** Lot B: false once a batch's refusals already show enough text (not counted as read). */
    show = true
  ): Promise<VaultWriteConflictError> {
    // Security review: nothing of a note outside the caller's read folders.
    if (!canRead(path)) {
      return new VaultWriteConflictError({
        path,
        reason,
        current_sha: null,
        last_change: null,
        content: null,
        content_truncated: false,
        counted_as_read: false,
        conduct: UNREADABLE_CONDUCT,
      });
    }
    const kv = kvOf();
    const current = known !== undefined ? known : await readCurrent(path).catch(() => null);
    if (current && !show) {
      return new VaultWriteConflictError({
        path,
        reason,
        current_sha: current.sha,
        last_change: null,
        content: null,
        content_truncated: false,
        counted_as_read: false,
        conduct: BATCH_UNSHOWN_CONDUCT,
      });
    }
    let lastChange: WriteConflictDetails["last_change"] = null;
    if (current) {
      const lw = await lastWriterOf(kv, path).catch(() => null);
      if (lw && lw.version === current.sha) lastChange = { by: lw.label, at: lw.date };
    }
    const whole = current
      ? Buffer.byteLength(current.content, "utf8") <= CONFLICT_CONTENT_MAX_BYTES
      : true;
    if (current && whole) await quietly(() => rememberRead(kv, writer, path, current.sha));
    const shown = current
      ? frameNoteIfUntrusted(
          path,
          whole ? current.content : current.content.slice(0, EXCERPT_CHARS),
          current.content,
          await isAgentPath(path).catch(() => true)
        )
      : null;
    return new VaultWriteConflictError({
      path,
      reason,
      current_sha: current?.sha ?? null,
      last_change: lastChange,
      content: shown,
      content_truncated: Boolean(current) && !whole,
      counted_as_read: Boolean(current) && whole,
      conduct: current
        ? conductFor(op, reason, whole)
        : "The note no longer exists. Check with vault_list or vault_search before writing it again.",
    });
  }

  /**
   * Case 2 let through (overwrite: true, or protection off): what the answer
   * says was replaced, and — once the write succeeded (`commit`) — the
   * audit event and, on KV, the version kept.
   */
  async function overwriting(
    op: "write" | "delete" | "move",
    path: string,
    current: VaultFile,
    tool: string,
    forced: boolean
  ): Promise<{ info: OverwroteInfo; commit: () => Promise<void> }> {
    const kv = kvOf();
    const readable = canRead(path);
    const lw = readable ? await lastWriterOf(kv, path).catch(() => null) : null;
    const known = lw && lw.version === current.sha ? lw : null;
    const info: OverwroteInfo = {
      by: known?.label ?? null,
      at: known?.date ?? null,
      previous_sha: readable ? current.sha : null,
      recover: readable
        ? recoverText(inner.kind, path, current.sha)
        : "The note is outside this client's read folders: the owner can recover the replaced version.",
    };
    const commit = async (): Promise<void> => {
      if (inner.kind === "kv") {
        await quietly(() =>
          keepPreviousVersion(kv, {
            path,
            sha: current.sha,
            content: current.content,
            at: new Date().toISOString(),
            by: writer.label,
          })
        );
      }
      recordAuditEvent({
        deviceId: writer.id,
        kind: "tool_call",
        tool,
        effect: "memory",
        outcome: op === "delete" ? "deleted_unread" : "overwrote_unread",
        target: path,
        reason: forced ? "overwrite" : "protection_off",
      });
    };
    return { info, commit };
  }

  async function afterWrite(path: string, version: string, seen: boolean): Promise<void> {
    const kv = kvOf();
    await quietly(async () => {
      await recordLastWriter(kv, writer, path, version);
      if (seen) await rememberRead(kv, writer, path, version);
    });
  }

  return {
    async write(path, opts = {}, perform) {
      const tool = opts.tool || "vault_write";
      const s = await settings();
      const id = await identity(s, tool, path, opts.message, opts.ownerMessage);
      const base: WriteOptions = {
        ...(id.message !== undefined ? { message: id.message } : {}),
        ...(id.author ? { author: id.author } : {}),
      };
      const kv = kvOf();

      // Case 1: the caller names the version it read.
      if (opts.expectedVersion) {
        const before =
          tool === "vault_append" ? await seenVersion(kv, writer, path).catch(() => null) : null;
        let result: WriteResult;
        try {
          result = await perform({ ...base, expectedVersion: opts.expectedVersion });
        } catch (err) {
          // vault_append re-reads and retries itself (WRT-03).
          if (err instanceof VaultConflictError && tool !== "vault_append") {
            throw await refusal("write", path, "changed");
          }
          throw err;
        }
        // An append does not show the note: it stays "read" only if it was.
        const seen = tool === "vault_append" ? before === opts.expectedVersion : true;
        await afterWrite(result.path, result.sha, seen);
        return result;
      }

      // Case 5: a new note — never replace one created meanwhile.
      const current = opts.createOnly ? null : await readCurrent(path);
      if (!current) {
        let result: WriteResult;
        try {
          result = await perform({ ...base, createOnly: true });
        } catch (err) {
          if (err instanceof VaultConflictError && !opts.createOnly) {
            throw await refusal("write", path, "unread");
          }
          throw err;
        }
        await afterWrite(result.path, result.sha, true);
        return result;
      }

      // Cases 2, 3, 4.
      const seen = await seenVersion(kv, writer, path);
      let overwrote: Awaited<ReturnType<typeof overwriting>> | undefined;
      if (seen !== current.sha) {
        if (!opts.overwrite && s.protectUnread)
          throw await refusal("write", path, "unread", current);
        overwrote = await overwriting("write", path, current, tool, Boolean(opts.overwrite));
      }
      let result: WriteResult;
      try {
        result = await perform({ ...base, expectedVersion: current.sha });
      } catch (err) {
        if (err instanceof VaultConflictError) throw await refusal("write", path, "changed");
        throw err;
      }
      await overwrote?.commit();
      await afterWrite(result.path, result.sha, true);
      return overwrote ? { ...result, overwrote: overwrote.info } : result;
    },

    async delete(path, opts = {}, perform) {
      const tool = opts.tool || "vault_delete";
      const s = await settings();
      const id = await identity(s, tool, path, opts.message, opts.ownerMessage);
      const base: WriteOptions = {
        ...(id.message !== undefined ? { message: id.message } : {}),
        ...(id.author ? { author: id.author } : {}),
      };
      const kv = kvOf();
      let expected = opts.expectedVersion;
      let overwrote: Awaited<ReturnType<typeof overwriting>> | undefined;
      if (!expected) {
        const current = await readCurrent(path);
        if (!current) throw new VaultNotFoundError(path);
        const seen = await seenVersion(kv, writer, path);
        if (seen !== current.sha) {
          if (!opts.overwrite && s.protectUnread) {
            throw await refusal("delete", path, "unread", current);
          }
          overwrote = await overwriting("delete", path, current, tool, Boolean(opts.overwrite));
        }
        expected = current.sha;
      }
      let result: { path: string };
      try {
        result = await perform({ ...base, expectedVersion: expected });
      } catch (err) {
        if (err instanceof VaultConflictError) throw await refusal("delete", path, "changed");
        throw err;
      }
      await quietly(async () => {
        await kv.delete(seenKey(writer, path));
        await kv.delete(lastWriterKey(path));
      });
      // After the storage purged the kept versions: the deleted one is kept.
      await overwrote?.commit();
      return overwrote ? { ...result, overwrote: overwrote.info } : result;
    },

    async move(from, to, opts = {}, perform) {
      const tool = "vault_move";
      const s = await settings();
      const id = await identity(s, tool, `${from} → ${to}`, opts.message, opts.ownerMessage);
      const kv = kvOf();
      // The moved note keeps its version: what this client knew of it follows it.
      const source = await readCurrent(from);
      if (!source) throw new VaultNotFoundError(from);
      let overwrote: Awaited<ReturnType<typeof overwriting>> | undefined;
      let expectedDest: string | undefined;
      if (opts.overwrite) {
        const dest = await readCurrent(to);
        if (dest) {
          const seen = await seenVersion(kv, writer, to);
          if (seen !== dest.sha) {
            if (s.protectUnread) throw await refusal("move", to, "unread_destination", dest);
            overwrote = await overwriting("move", to, dest, tool, false);
          }
          // Each storage replaces exactly the version checked here.
          expectedDest = dest.sha;
        }
      }
      let result: MoveResult;
      try {
        result = await perform({
          ...(opts.overwrite !== undefined ? { overwrite: opts.overwrite } : {}),
          ...(expectedDest !== undefined ? { expectedDestVersion: expectedDest } : {}),
          ...(id.message !== undefined ? { message: id.message } : {}),
          ...(id.author ? { author: id.author } : {}),
        });
      } catch (err) {
        if (err instanceof VaultConflictError && expectedDest !== undefined) {
          throw await refusal("move", to, "unread_destination");
        }
        throw err;
      }
      await overwrote?.commit();
      await quietly(async () => {
        const knew = (await seenVersion(kv, writer, from)) === source.sha;
        await recordLastWriter(kv, writer, to, source.sha);
        if (knew) await rememberRead(kv, writer, to, source.sha);
        else await kv.delete(seenKey(writer, to));
        if (result.deleteError === undefined) {
          await kv.delete(seenKey(writer, from));
          await kv.delete(lastWriterKey(from));
        }
      });
      return overwrote ? { ...result, overwrote: overwrote.info } : result;
    },

    batch,
    recent: (notes) => attachRecentAuthors(notes, inner.kind, kvOf, settings),
    publicId,
  };

  // ── Lot B: a batch ──────────────────────────────────────────────────

  interface Planned {
    index: number;
    op: VaultBatchOp;
    /** What the storage applies; null: found already applied (replay). */
    change: VaultBatchOp | null;
    /** The version this client had read before (bookkeeping). */
    seenBefore: string | null;
    /** The note before the operation (a move: its source). */
    before: VaultFile | null;
    overwrote?: Awaited<ReturnType<typeof overwriting>>;
    /** Replay: the version found. */
    alreadySha?: string;
  }

  interface Refused {
    index: number;
    op: VaultBatchOp["op"];
    kind: "write" | "delete" | "move";
    path: string;
    reason: ConflictReason;
    current: VaultFile | null;
  }

  /** This client wrote the note's current version (replay detection). */
  async function wroteLast(path: string, version: string): Promise<boolean> {
    const lw = await lastWriterOf(kvOf(), path).catch(() => null);
    return lw !== null && lw.client === writer.id && lw.version === version;
  }

  async function planBatch(
    ops: readonly VaultBatchOp[],
    s: VaultWriteSettings,
    replay: boolean
  ): Promise<Planned[]> {
    const kv = kvOf();
    const planned: Planned[] = [];
    const refused: Refused[] = [];
    // Every note the batch touches, read a few at a time (a batch of 50 moves
    // reads 100 notes: one after the other, it would take most of a call).
    const paths = [...new Set(ops.flatMap((op) => batchOpPaths(op)))];
    const found = new Map<string, Promise<VaultFile | null>>();
    for (let k = 0; k < paths.length; k += BATCH_READ_CONCURRENCY) {
      const chunk = paths.slice(k, k + BATCH_READ_CONCURRENCY);
      const reads = chunk.map((p) => readCurrent(p));
      // Settled per chunk; a failed read is rethrown where the plan needs it.
      await Promise.allSettled(reads);
      chunk.forEach((p, n) => found.set(p, reads[n]!));
    }
    const readPlanned = (p: string): Promise<VaultFile | null> => found.get(p) ?? readCurrent(p);
    for (const [index, op] of ops.entries()) {
      const fail = (err: unknown): never => {
        throw new VaultBatchOpError(index, op.op, err);
      };
      // A folder, a link or a submodule where the operation names a note: this operation is refused.
      const read = (p: string) =>
        readPlanned(p).catch((err: unknown) =>
          err instanceof VaultPathKindError ? fail(err) : Promise.reject(err)
        );
      if (op.op === "write") {
        const current = await read(op.path);
        const seenBefore = await seenVersion(kv, writer, op.path);
        const item: Planned = { index, op, change: null, seenBefore, before: current };
        if (op.createOnly) {
          // Lot D (security review): a creation only — never a replacement,
          // whatever the version (a create-only / append-only rule forced it).
          if (!current) {
            item.change = { op: "write", path: op.path, content: op.content, createOnly: true };
          } else if (
            replay &&
            bodyText(current.content) === bodyText(op.content) &&
            (await wroteLast(op.path, current.sha))
          ) {
            item.alreadySha = current.sha;
          } else {
            fail(new VaultConflictError(op.path));
          }
        } else if (op.expectedVersion) {
          // Case 1: the version the caller names.
          if (current?.sha === op.expectedVersion) {
            item.change = {
              op: "write",
              path: op.path,
              content: op.content,
              expectedVersion: op.expectedVersion,
            };
          } else if (
            replay &&
            current &&
            bodyText(current.content) === bodyText(op.content) &&
            (await wroteLast(op.path, current.sha))
          ) {
            item.alreadySha = current.sha;
          } else {
            refused.push({
              index,
              op: op.op,
              kind: "write",
              path: op.path,
              reason: "changed",
              current,
            });
          }
        } else if (!current) {
          // Case 5: created, never replacing a note created meanwhile.
          item.change = { op: "write", path: op.path, content: op.content, createOnly: true };
        } else {
          // Cases 2, 3, 4.
          if (seenBefore !== current.sha) {
            if (!op.overwrite && s.protectUnread) {
              refused.push({
                index,
                op: op.op,
                kind: "write",
                path: op.path,
                reason: "unread",
                current,
              });
            } else {
              item.overwrote = await overwriting(
                "write",
                op.path,
                current,
                BATCH_TOOL,
                Boolean(op.overwrite)
              );
            }
          }
          item.change = {
            op: "write",
            path: op.path,
            content: op.content,
            expectedVersion: current.sha,
          };
        }
        planned.push(item);
      } else if (op.op === "append") {
        // WRT-03: an append never needs a read; it is applied at the version found.
        const current = await read(op.path);
        const seenBefore = await seenVersion(kv, writer, op.path);
        const item: Planned = { index, op, change: null, seenBefore, before: current };
        const sep = op.separator ?? APPEND_SEPARATOR;
        if (!current) {
          if (!op.createIfMissing) fail(new VaultNotFoundError(op.path));
          item.change = {
            op: "write",
            path: op.path,
            content: appendedNote(null, op.content, sep),
            createOnly: true,
          };
        } else if (
          replay &&
          current.content.trimEnd().endsWith(op.content.trimEnd()) &&
          (await wroteLast(op.path, current.sha))
        ) {
          item.alreadySha = current.sha;
        } else {
          item.change = {
            op: "write",
            path: op.path,
            content: appendedNote(current.content, op.content, sep),
            expectedVersion: current.sha,
          };
        }
        planned.push(item);
      } else if (op.op === "move") {
        const source = await read(op.from);
        const seenBefore = await seenVersion(kv, writer, op.from);
        const item: Planned = { index, op, change: null, seenBefore, before: source };
        if (!source) {
          const dest = replay ? await read(op.to) : null;
          if (dest && (await wroteLast(op.to, dest.sha))) item.alreadySha = dest.sha;
          else fail(new VaultNotFoundError(op.from));
          planned.push(item);
          continue;
        }
        let expectedDest: string | undefined;
        const dest = await read(op.to);
        if (dest) {
          if (!op.overwrite) fail(destinationExistsError(op.to));
          const seen = await seenVersion(kv, writer, op.to);
          if (seen !== dest.sha) {
            if (s.protectUnread) {
              refused.push({
                index,
                op: op.op,
                kind: "move",
                path: op.to,
                reason: "unread_destination",
                current: dest,
              });
            } else {
              item.overwrote = await overwriting("move", op.to, dest, BATCH_TOOL, false);
            }
          }
          // Each storage replaces exactly the version checked here.
          expectedDest = dest.sha;
        }
        item.change = {
          op: "move",
          from: op.from,
          to: op.to,
          expectedVersion: source.sha,
          ...(op.overwrite ? { overwrite: true } : {}),
          ...(expectedDest !== undefined ? { expectedDestVersion: expectedDest } : {}),
        };
        planned.push(item);
      } else {
        const current = await read(op.path);
        const item: Planned = { index, op, change: null, seenBefore: null, before: current };
        if (!current) {
          // Replay: deleting a note already gone does nothing.
          if (!replay) fail(new VaultNotFoundError(op.path));
          planned.push(item);
          continue;
        }
        if (op.expectedVersion) {
          if (current.sha !== op.expectedVersion) {
            refused.push({
              index,
              op: op.op,
              kind: "delete",
              path: op.path,
              reason: "changed",
              current,
            });
          }
        } else if ((await seenVersion(kv, writer, op.path)) !== current.sha) {
          if (!op.overwrite && s.protectUnread) {
            refused.push({
              index,
              op: op.op,
              kind: "delete",
              path: op.path,
              reason: "unread",
              current,
            });
          } else {
            item.overwrote = await overwriting(
              "delete",
              op.path,
              current,
              BATCH_TOOL,
              Boolean(op.overwrite)
            );
          }
        }
        item.change = { op: "delete", path: op.path, expectedVersion: current.sha };
        planned.push(item);
      }
    }
    if (refused.length) throw await batchRefusal(refused);
    return planned;
  }

  /** The refusals of a batch: whole contents up to 100 KB in all, the rest to read. */
  async function batchRefusal(refused: Refused[]): Promise<VaultBatchWriteConflictError> {
    let shown = 0;
    const conflicts: VaultBatchWriteConflictError["conflicts"] = [];
    for (const r of refused) {
      const size = r.current ? Buffer.byteLength(r.current.content, "utf8") : 0;
      const show =
        shown + Math.min(size, CONFLICT_CONTENT_MAX_BYTES) <= BATCH_CONFLICT_CONTENT_MAX_BYTES;
      if (show) shown += Math.min(size, CONFLICT_CONTENT_MAX_BYTES);
      conflicts.push({
        index: r.index,
        op: r.op,
        error: await refusal(r.kind, r.path, r.reason, r.current, show),
      });
    }
    return new VaultBatchWriteConflictError(conflicts);
  }

  async function batch(
    ops: VaultBatchOp[],
    opts: BatchOptions = {},
    perform: (ops: VaultBatchOp[], opts: BatchOptions) => Promise<VaultBatchOutcome>,
    mode: { atomic: boolean }
  ): Promise<VaultBatchOutcome> {
    const s = await settings();
    const id = await identity(
      s,
      BATCH_TOOL,
      batchCommitTarget(ops),
      opts.message,
      opts.ownerMessage
    );
    const base: BatchOptions = {
      ...(id.message !== undefined ? { message: id.message } : {}),
      ...(id.author ? { author: id.author } : {}),
    };
    const kv = kvOf();
    const appended = new Set(ops.filter((o) => o.op === "append").map((o) => batchOpTarget(o)));
    // Drive: a replay only when this very batch stopped partway before (marker, 1 hour);
    // otherwise a missing note is not_found and an append always applies.
    const retryKey = mode.atomic ? null : batchRetryKey(writer, ops);
    const replay = retryKey !== null && (await kv.get(retryKey).catch(() => null)) !== null;
    let planned: Planned[];
    let outcome: VaultBatchOutcome;
    for (let attempt = 0; ; attempt++) {
      planned = await planBatch(ops, s, replay);
      const sent = planned.flatMap((p) => (p.change ? [p.change] : []));
      if (sent.length === 0) {
        outcome = { atomic: mode.atomic, results: [] };
        break;
      }
      try {
        outcome = await perform(sent, base);
        break;
      } catch (err) {
        // The storage refused one operation's path (GitHub: a folder there): name it in the batch.
        if (err instanceof VaultPathKindError && err.index !== null) {
          const p = planned.filter((x) => x.change)[err.index];
          if (p) throw new VaultBatchOpError(p.index, p.op.op, err);
        }
        if (!(err instanceof VaultBatchConflictError)) throw err;
        // WRT-03: appends lost a race — plan again on the notes as they are now.
        if (attempt < BATCH_APPEND_BACKOFF_MS.length && err.paths.every((p) => appended.has(p))) {
          const wait = BATCH_APPEND_BACKOFF_MS[attempt]!;
          await batchSleep(wait + Math.floor(Math.random() * wait));
          continue;
        }
        // Another note changed between the checks and the write: refused with its content.
        const refused: Refused[] = [];
        for (const p of planned) {
          const paths = batchOpPaths(p.op);
          const hit = paths.find((x) => err.paths.includes(x));
          if (hit === undefined) continue;
          refused.push({
            index: p.index,
            op: p.op.op,
            kind: p.op.op === "delete" ? "delete" : p.op.op === "move" ? "move" : "write",
            path: hit,
            reason: p.op.op === "move" && hit === p.op.to ? "unread_destination" : "changed",
            current: await readCurrent(hit).catch(() => null),
          });
        }
        if (refused.length === 0) throw err;
        throw await batchRefusal(refused);
      }
    }

    // Bookkeeping, per operation applied (best effort, never fails the batch).
    const results: VaultBatchOpResult[] = [];
    let k = 0;
    for (const p of planned) {
      const op = p.op;
      const target = batchOpTarget(op);
      if (!p.change) {
        results.push({
          op: op.op,
          path: target,
          ...(op.op === "move" ? { from: op.from } : {}),
          status: "applied",
          already: true,
          ...(p.alreadySha ? { sha: p.alreadySha } : {}),
        });
        continue;
      }
      const r = outcome.results[k++] ?? {
        op: op.op,
        path: target,
        status: "not_attempted" as const,
      };
      const out: VaultBatchOpResult = { ...r, op: op.op };
      if (r.status === "applied") {
        if (op.op === "write" || op.op === "append") {
          const seen =
            op.op === "write" ||
            !p.before ||
            (p.seenBefore !== null && p.seenBefore === p.before.sha);
          if (r.sha) await afterWrite(target, r.sha, seen);
        } else if (op.op === "move") {
          await quietly(async () => {
            const knew = p.before !== null && p.seenBefore === p.before.sha;
            const sha = r.sha ?? p.before?.sha;
            if (sha) await recordLastWriter(kv, writer, op.to, sha);
            if (knew && sha) await rememberRead(kv, writer, op.to, sha);
            else await kv.delete(seenKey(writer, op.to));
            await kv.delete(seenKey(writer, op.from));
            await kv.delete(lastWriterKey(op.from));
          });
        } else {
          await quietly(async () => {
            await kv.delete(seenKey(writer, op.path));
            await kv.delete(lastWriterKey(op.path));
          });
        }
        await p.overwrote?.commit();
        if (p.overwrote) out.overwrote = p.overwrote.info;
        // Activity: one event per operation (content-free: the paths).
        recordAuditEvent({
          deviceId: writer.id,
          kind: "tool_call",
          tool: BATCH_TOOL,
          effect: op.op === "delete" ? "open" : "memory",
          outcome: "batch_op",
          target: op.op === "move" ? `${op.from} → ${op.to}` : op.path,
          reason: op.op,
        });
      }
      results.push(out);
    }
    if (retryKey !== null && results.some((r) => r.status !== "applied")) {
      await quietly(() => kv.set(retryKey, "1", BATCH_RETRY_TTL_SECONDS));
    } else if (retryKey !== null && replay) {
      await quietly(() => kv.delete(retryKey));
    }
    return { ...outcome, atomic: mode.atomic, results };
  }
}

/**
 * WRT-07: on KV and Drive, `vault_recent` names the client that wrote a
 * note last (when its recorded version is still the note's), as GitHub
 * does through the commit author. The internal `version` is dropped.
 */
export async function attachRecentAuthors(
  notes: RecentNote[],
  kind: VaultBackendKind,
  kvOf: () => KVStore = () => getContextKVStore(),
  settings: () => Promise<VaultWriteSettings> = () => readVaultWriteSettings(kvOf())
): Promise<RecentNote[]> {
  const strip = (n: RecentNote): RecentNote => {
    const { version: _v, ...rest } = n;
    return rest;
  };
  if (kind === "github" || notes.every((n) => !n.version)) return notes.map(strip);
  let writers: Array<LastWriter | null>;
  try {
    if ((await settings()).commitAuthor === "owner") return notes.map(strip);
    const kv = kvOf();
    const keys = notes.map((n) => lastWriterKey(n.path));
    const raws = kv.mget ? await kv.mget(keys) : await Promise.all(keys.map((k) => kv.get(k)));
    writers = raws.map(parseLastWriter);
  } catch {
    // silent-swallow-ok: the listing keeps the storage's own author.
    return notes.map(strip);
  }
  return notes.map((n, i) => {
    const w = writers[i];
    const out = strip(n);
    if (w && n.version && w.version === n.version) {
      out.author = `${w.label} via ${BRAND.displayName}`;
    }
    return out;
  });
}

/**
 * WRT-01: what `vault_read`, `vault_batch_read` and the `vault://`
 * resources call after a read — the current MCP client has now read this
 * version. Best effort, never fails the read.
 */
export async function rememberCallerRead(
  file: Pick<VaultFile, "path" | "sha">,
  kv?: KVStore
): Promise<void> {
  const writer = vaultWriterOf(getCallerMeta());
  if (!writer) return;
  await quietly(() => rememberRead(kv ?? getContextKVStore(), writer, file.path, file.sha));
}
