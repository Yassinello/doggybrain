/**
 * Vault spec, lot A (WRT-01, WRT-06) — how AI clients write the vault, as a
 * tenant setting shown in Memory → Storage → Writes.
 *
 *   - `commitAuthor`: "client" (default of EVERY instance, existing ones
 *     included — owner's decision 2): on GitHub each commit names the AI
 *     client that wrote it ("<client> via Doggybrain"), its message says
 *     which tool changed which note, and trailers carry the client id and
 *     the tool. "owner": the behaviour before lot A (the token owner, the
 *     old messages, no trailers, no client name anywhere in the history).
 *   - `protectUnread`: true (default, owner's decision 3): a client that
 *     rewrites, deletes or replaces a note it has not read at its current
 *     version is refused with the note's current content. false: the write
 *     goes through and its answer says what was overwritten.
 *
 * Stored in `settings:vaultWrites` (tenant KV, configuration: exported with
 * the other settings). Read fresh on every client write (one KV read).
 * Pure parsing is exported for the dashboard route and the tests.
 */
import { getContextKVStore } from "./request-context";
import { bumpConfigRevision } from "./config-revision";
import type { KVStore } from "./kv-store";

export const VAULT_WRITES_KEY = "settings:vaultWrites";

export type CommitAuthorMode = "client" | "owner";

export interface VaultWriteSettings {
  commitAuthor: CommitAuthorMode;
  protectUnread: boolean;
  updatedAt: string | null;
}

/** An instance that never saved the setting (existing ones included). */
export const DEFAULT_VAULT_WRITE_SETTINGS: VaultWriteSettings = {
  commitAuthor: "client",
  protectUnread: true,
  updatedAt: null,
};

export function parseVaultWriteSettings(raw: string | null | undefined): VaultWriteSettings {
  if (!raw) return { ...DEFAULT_VAULT_WRITE_SETTINGS };
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    return {
      commitAuthor: v.commitAuthor === "owner" ? "owner" : "client",
      protectUnread: v.protectUnread !== false,
      updatedAt: typeof v.updatedAt === "string" ? v.updatedAt.slice(0, 40) : null,
    };
  } catch {
    // silent-swallow-ok: an unreadable setting keeps the safe defaults.
    return { ...DEFAULT_VAULT_WRITE_SETTINGS };
  }
}

export async function readVaultWriteSettings(
  kv: KVStore = getContextKVStore()
): Promise<VaultWriteSettings> {
  return parseVaultWriteSettings(await kv.get(VAULT_WRITES_KEY));
}

export async function writeVaultWriteSettings(
  next: Partial<Pick<VaultWriteSettings, "commitAuthor" | "protectUnread">>,
  kv: KVStore = getContextKVStore()
): Promise<VaultWriteSettings> {
  const current = await readVaultWriteSettings(kv);
  const value: VaultWriteSettings = {
    commitAuthor:
      next.commitAuthor === "owner" || next.commitAuthor === "client"
        ? next.commitAuthor
        : current.commitAuthor,
    protectUnread:
      typeof next.protectUnread === "boolean" ? next.protectUnread : current.protectUnread,
    updatedAt: new Date().toISOString(),
  };
  await kv.set(VAULT_WRITES_KEY, JSON.stringify(value));
  await bumpConfigRevision();
  return value;
}
