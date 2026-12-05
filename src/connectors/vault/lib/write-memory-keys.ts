/**
 * Vault spec lot A — the keys of the server memory of safe writes (tenant
 * KV, agent state: never exported nor restored). Kept apart from
 * `./concurrency.ts` so the storages (the KV backend purges the kept
 * versions of a deleted note) can name them without importing the guard.
 */
import { createHash } from "node:crypto";
import { normalizeZonePath } from "@/core/vault-zones";

export const SEEN_KEY_PREFIX = "vault:seen:";
export const LAST_WRITER_KEY_PREFIX = "vault:lastwriter:";
export const PREVIOUS_KEY_PREFIX = "vault:prev:";
/** Lot B (Drive): a batch that stopped partway, so that sending it again is a replay. */
export const BATCH_RETRY_KEY_PREFIX = "vault:batchretry:";

/** Stable hash of a vault path (compared after normalisation). */
export function pathHash(path: string): string {
  let p: string;
  try {
    p = normalizeZonePath(path);
  } catch {
    // silent-swallow-ok: hashed as given (the storage refuses a bad path).
    p = path.replace(/^(\.\/|\/)+/, "");
  }
  return createHash("sha256").update(p, "utf8").digest("hex").slice(0, 32);
}

/** The versions of a note replaced or deleted without having been read (KV storage). */
export function previousKey(path: string): string {
  return `${PREVIOUS_KEY_PREFIX}${pathHash(path)}`;
}
