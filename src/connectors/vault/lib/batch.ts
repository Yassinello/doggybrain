/**
 * Vault spec lot B (§5, BAT-01): what every storage shares to apply several
 * changes at once — the limits of a batch, the appends turned into writes
 * at the version read, and the one-by-one fallback (Google Drive, which has
 * no multi-file transaction, and any storage without a `batch` method).
 *
 *   - 1 to 50 operations; a path at most once (a move's source and
 *     destination included): no operation depends on another one;
 *   - 2 MB of content in all (a Vercel request stops at 4.5 MB); each
 *     storage keeps its own limit per note (KV: 256 KB);
 *   - an append = the note's text + separator + the content, tagged
 *     `provenance: assistant` unless it declares one (as `vault_append`).
 */
import { VaultConflictError, VaultNotFoundError } from "@/core/connector-errors";
import { toMsg } from "@/core/error-utils";
import { ensureProvenance } from "./provenance";
import type {
  BatchOptions,
  VaultBackend,
  VaultBatchOp,
  VaultBatchOpResult,
  VaultBatchOutcome,
  VaultFile,
} from "./backend";

/** At most this many operations in one batch. */
export const BATCH_MAX_OPS = 50;
/** At most this much content (UTF-8 bytes) in one batch. */
export const BATCH_MAX_BYTES = 2 * 1024 * 1024;
/** The separator of an append (as `vault_append`). */
export const APPEND_SEPARATOR = "\n\n";

/** A batch that cannot be applied as given (shape): nothing was written. */
export class VaultBatchInvalidError extends Error {
  constructor(
    message: string,
    /** The operation at fault (0-based), when one is. */
    readonly index: number | null = null
  ) {
    super(message);
    this.name = "VaultBatchInvalidError";
  }
}

/** The paths an operation touches (a move: source and destination). */
export function batchOpPaths(op: VaultBatchOp): string[] {
  return op.op === "move" ? [op.from, op.to] : [op.path];
}

/** The note an operation leaves written (a move: its destination). */
export function batchOpTarget(op: VaultBatchOp): string {
  return op.op === "move" ? op.to : op.path;
}

/** Content bytes an operation carries. */
export function batchOpBytes(op: VaultBatchOp): number {
  return op.op === "write" || op.op === "append" ? Buffer.byteLength(op.content, "utf8") : 0;
}

/**
 * BAT-01 limits: 1 to 50 operations, 2 MB of content, a path at most once.
 * `key` turns a path into what "the same path" means (the scoped wrapper
 * compares normalised paths).
 */
export function checkBatchShape(
  ops: readonly VaultBatchOp[],
  key: (path: string) => string = (p) => p
): void {
  if (ops.length === 0) throw new VaultBatchInvalidError("A batch needs at least one operation.");
  if (ops.length > BATCH_MAX_OPS) {
    throw new VaultBatchInvalidError(
      `A batch holds at most ${BATCH_MAX_OPS} operations (${ops.length} given): split it into several calls.`
    );
  }
  let bytes = 0;
  const seen = new Map<string, number>();
  ops.forEach((op, i) => {
    bytes += batchOpBytes(op);
    if (op.op === "move" && key(op.from) === key(op.to)) {
      throw new VaultBatchInvalidError(
        `Operation ${i + 1}: source and destination are the same path (${op.from}).`,
        i
      );
    }
    for (const p of batchOpPaths(op)) {
      const k = key(p);
      const first = seen.get(k);
      if (first !== undefined) {
        throw new VaultBatchInvalidError(
          `Operations ${first + 1} and ${i + 1} both touch "${p}": a path may appear only once in a batch (a move's source and destination included). Split them into two calls.`,
          i
        );
      }
      seen.set(k, i);
    }
  });
  if (bytes > BATCH_MAX_BYTES) {
    throw new VaultBatchInvalidError(
      `A batch carries at most ${BATCH_MAX_BYTES / 1024 / 1024} MB of content (${Math.ceil(bytes / 1024)} KB given): split it into several calls.`
    );
  }
}

/** WRT-03 / BAT-01: the text of a note after an append (as `vault_append` writes it). */
export function appendedNote(current: string | null, content: string, separator: string): string {
  return ensureProvenance(current === null ? content : current + separator + content, "assistant");
}

async function readOrNull(read: (path: string) => Promise<VaultFile>, path: string) {
  try {
    return await read(path);
  } catch (err) {
    if (err instanceof VaultNotFoundError) return null;
    throw err;
  }
}

/**
 * An append as the write it becomes: at the version read (a change made
 * meanwhile is refused by the storage), or create-only when the note is
 * absent and `createIfMissing`.
 */
export async function resolveAppend(
  read: (path: string) => Promise<VaultFile>,
  op: Extract<VaultBatchOp, { op: "append" }>
): Promise<Extract<VaultBatchOp, { op: "write" }>> {
  const sep = op.separator ?? APPEND_SEPARATOR;
  const current = await readOrNull(read, op.path);
  if (!current) {
    if (!op.createIfMissing) throw new VaultNotFoundError(op.path);
    return {
      op: "write",
      path: op.path,
      content: appendedNote(null, op.content, sep),
      createOnly: true,
    };
  }
  return {
    op: "write",
    path: op.path,
    content: appendedNote(current.content, op.content, sep),
    expectedVersion: current.sha,
  };
}

/** Every append of `ops` turned into its write (same order, same length). */
export async function resolveAppends(
  read: (path: string) => Promise<VaultFile>,
  ops: readonly VaultBatchOp[]
): Promise<Array<Exclude<VaultBatchOp, { op: "append" }>>> {
  const out: Array<Exclude<VaultBatchOp, { op: "append" }>> = [];
  for (const op of ops) out.push(op.op === "append" ? await resolveAppend(read, op) : op);
  return out;
}

function resultOf(op: VaultBatchOp): VaultBatchOpResult {
  return {
    op: op.op,
    path: batchOpTarget(op),
    ...(op.op === "move" ? { from: op.from } : {}),
    status: "not_attempted",
  };
}

/**
 * BAT-01 / §5.2 (Google Drive, and a storage without `batch`): the
 * operations one by one, in order, stopping at the first error — what was
 * applied stays applied (`atomic: false`), the failed operation says why,
 * the rest is `not_attempted`. Each operation keeps the checks of its
 * single-note call (versions, create-only, destination free).
 */
export async function sequentialBatch(
  backend: VaultBackend,
  ops: readonly VaultBatchOp[],
  opts: BatchOptions = {}
): Promise<VaultBatchOutcome> {
  const results = ops.map(resultOf);
  const common = {
    message: opts.message,
    ownerMessage: opts.ownerMessage,
    author: opts.author,
  };
  for (const [i, given] of ops.entries()) {
    const r = results[i]!;
    try {
      const op = given.op === "append" ? await resolveAppend((p) => backend.read(p), given) : given;
      if (op.op === "write") {
        const w = await backend.write(op.path, op.content, {
          ...common,
          expectedVersion: op.expectedVersion,
          createOnly: op.createOnly,
        });
        Object.assign(r, { status: "applied", sha: w.sha, created: w.created });
      } else if (op.op === "move") {
        // The storage's move does not check the source's version: read it first.
        const source = await backend.read(op.from);
        if (op.expectedVersion !== undefined && source.sha !== op.expectedVersion) {
          throw new VaultConflictError(op.from);
        }
        const m = await backend.move(op.from, op.to, {
          ...common,
          overwrite: op.overwrite,
          expectedDestVersion: op.expectedDestVersion,
        });
        if (m.deleteError !== undefined) {
          throw new Error(
            `copied to ${op.to} but the original could not be removed: ${m.deleteError}`
          );
        }
        Object.assign(r, { status: "applied", sha: source.sha });
      } else {
        await backend.delete(op.path, { ...common, expectedVersion: op.expectedVersion });
        r.status = "applied";
      }
    } catch (err) {
      r.status = "failed";
      r.error = toMsg(err);
      break;
    }
  }
  return { atomic: false, results };
}
