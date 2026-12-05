/**
 * Vault spec lot A (WRT-06): what Memory → Storage → Writes and Health show
 * about the writes of AI clients — the two switches, and whether the GitHub
 * repository in use is public (each commit then publishes the name of the
 * AI client that wrote it).
 */
import { readVaultWriteSettings, type VaultWriteSettings } from "@/core/vault-write-settings";
import type { VaultBackendKind } from "./backend";
import { getVaultBackend, resolveVaultBackendKind } from "./select";

export const PUBLIC_REPO_WARNING =
  "This GitHub repository is public: each commit names the AI client that wrote it " +
  '(for example "Claude via Doggybrain"), so the names of your AI clients are public. ' +
  "To keep them out of the history, set Memory → Storage → Writes → Commit author to “The token owner”.";

/** The warning to show, or null (private repository, unknown, or authors off). */
export function publicRepoWarning(
  settings: Pick<VaultWriteSettings, "commitAuthor">,
  isPublic: boolean | null
): string | null {
  return isPublic === true && settings.commitAuthor === "client" ? PUBLIC_REPO_WARNING : null;
}

/** Whether the GitHub repository in use is public (null: not GitHub, or unknown). */
export async function vaultRepoIsPublic(kind: VaultBackendKind): Promise<boolean | null> {
  if (kind !== "github") return null;
  try {
    const h = await getVaultBackend().health();
    if (!h.ok) return null;
    return h.details?.public === true ? true : false;
  } catch {
    // silent-swallow-ok: visibility unknown — no warning rather than a wrong one.
    return null;
  }
}

export interface VaultWritesStatus {
  settings: VaultWriteSettings;
  storage: VaultBackendKind;
  /** GitHub only: the repository is public (null: not GitHub, or unknown). */
  public: boolean | null;
  warning: string | null;
}

export async function vaultWritesStatus(): Promise<VaultWritesStatus> {
  const settings = await readVaultWriteSettings();
  const storage = resolveVaultBackendKind().kind;
  const isPublic = await vaultRepoIsPublic(storage);
  return { settings, storage, public: isPublic, warning: publicRepoWarning(settings, isPublic) };
}
