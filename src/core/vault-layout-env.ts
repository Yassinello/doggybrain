/**
 * Vault spec lot C (LAY-01): `KEBAB_VAULT_SYSTEM_DIR`, which wins for the
 * vault layout's `systemDir` (the Folders screen says so, like MST-01).
 * Unset → null; "/" → the vault root; an invalid value is ignored.
 */
import { getConfig } from "./config-facade";
import { parseSystemDirEnv } from "./vault-layout";

export function systemDirFromEnv(): string | null {
  return parseSystemDirEnv(getConfig("KEBAB_VAULT_SYSTEM_DIR"));
}
