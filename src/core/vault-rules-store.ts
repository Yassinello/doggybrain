/**
 * Vault spec lot D — where the path rules live, and the rules of one caller.
 *
 *   - Instance rules: `settings:vaultRules` in the TENANT store
 *     (`getContextKVStore()`), `{ rules: VaultRule[], updatedAt }` — read
 *     for a call from the store that owns the vault (`governingVaultKv`:
 *     the root's when a tenant header reaches the root's repository).
 *     Configuration: exported with the other settings (backup, `.dbrain`).
 *     Read fresh on each tool call that needs them (one KV read), no
 *     process cache. An unreadable value applies as "everything
 *     read-only" (fail closed) until the owner saves the rules again.
 *   - Profile rules: `BrainProfile.vaultRules` (src/core/brain-profiles.ts),
 *     carried on the caller's metadata (`CallerMeta.vaultRules`).
 *
 * Also the approval of RUL-02: inside the execution of a call the owner
 * approved, the vault paths that call declared (`vaultTargets`) are held in
 * an AsyncLocalStorage; the scoped wrapper lets a write on an `approval`
 * path through only when it is one of them.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { getContextKVStore, getCurrentTenantId } from "./request-context";
import { getTenantKVStore } from "./kv-store";
import { bumpConfigRevision } from "./config-revision";
import type { KVStore } from "./kv-store";
import type { CallerMeta } from "./token-scope";
import { normalizeZonePath } from "./vault-zones";
import {
  parseStoredVaultRules,
  validateVaultRules,
  type VaultRule,
  type VaultRuleLevel,
} from "./vault-rules";

export const VAULT_RULES_KEY = "settings:vaultRules";

export interface StoredVaultRules {
  rules: VaultRule[];
  updatedAt: string | null;
}

/** Fail closed: an unreadable stored list reads as one rule, everything read-only. */
const UNREADABLE: VaultRule[] = [
  {
    match: "**",
    mode: "read-only",
    note: "The instance's vault rules cannot be read: the owner must save them again in Doggybrain → Memory → Rules.",
  },
];

export function parseVaultRulesSetting(raw: string | null | undefined): StoredVaultRules {
  if (!raw) return { rules: [], updatedAt: null };
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const rules = parseStoredVaultRules(v?.rules);
    return {
      rules: rules ?? UNREADABLE,
      updatedAt: typeof v?.updatedAt === "string" ? v.updatedAt.slice(0, 40) : null,
    };
  } catch {
    // silent-swallow-ok: fail closed (see UNREADABLE).
    return { rules: UNREADABLE, updatedAt: null };
  }
}

/** Whether a stored value (an import) is a list of rules that validates. */
export function isValidVaultRulesValue(raw: string): boolean {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    validateVaultRules(v?.rules);
    return true;
  } catch {
    // silent-swallow-ok: answered as "not valid".
    return false;
  }
}

export async function readInstanceVaultRules(
  kv: KVStore = getContextKVStore()
): Promise<StoredVaultRules> {
  return parseVaultRulesSetting(await kv.get(VAULT_RULES_KEY));
}

/** Validate and save (throws `VaultRulesError`). An empty list removes the key. */
export async function writeInstanceVaultRules(
  input: unknown,
  kv: KVStore = getContextKVStore()
): Promise<StoredVaultRules> {
  const rules = validateVaultRules(input);
  const value: StoredVaultRules = { rules, updatedAt: new Date().toISOString() };
  if (rules.length === 0) await kv.delete(VAULT_RULES_KEY);
  else await kv.set(VAULT_RULES_KEY, JSON.stringify(value));
  await bumpConfigRevision();
  return rules.length === 0 ? { rules: [], updatedAt: value.updatedAt } : value;
}

/** The levels of rules that apply to a caller: the instance's, then its profile's. */
export function ruleLevelsOf(
  instance: readonly VaultRule[],
  meta: Pick<CallerMeta, "vaultRules" | "profileName" | "profileId"> | null | undefined
): VaultRuleLevel[] {
  const levels: VaultRuleLevel[] = [];
  if (instance.length > 0) levels.push({ level: "instance", rules: instance });
  const own = meta?.vaultRules;
  if (own && own.length > 0) {
    levels.push({
      level: "profile",
      profileName: meta?.profileName ?? meta?.profileId ?? "this client's profile",
      rules: own,
    });
  }
  return levels;
}

/**
 * Security review (lot D): whether this request, in a tenant namespace,
 * writes the root's vault — a GitHub repository set in the host's
 * environment is one for every namespace (a KV vault, a Drive folder or a
 * repository saved by the tenant is the tenant's own).
 */
export async function vaultSharedWithRoot(): Promise<boolean> {
  if (getCurrentTenantId() === null) return false;
  const { resolveVaultBackendKind, githubStorageTarget } =
    await import("@/connectors/vault/lib/select");
  return resolveVaultBackendKind().kind === "github" && githubStorageTarget()?.source === "env";
}

/**
 * The store whose instance rules (and profiles, RUL-09) govern the vault
 * of this request: the namespace that owns the vault backend — the root's
 * when a tenant header reaches the root's vault, so the header never
 * escapes the owner's rules.
 */
export async function governingVaultKv(): Promise<KVStore> {
  return (await vaultSharedWithRoot()) ? getTenantKVStore(null) : getContextKVStore();
}

/** The rules of the current MCP caller (instance read from the store that governs the vault). */
export async function callerRuleLevels(
  meta: Pick<CallerMeta, "vaultRules" | "profileName" | "profileId"> | null | undefined
): Promise<VaultRuleLevel[]> {
  const { rules } = await readInstanceVaultRules(await governingVaultKv());
  return ruleLevelsOf(rules, meta);
}

// ── RUL-02: what an approved execution may write ─────────────────────

/** A path, or a folder (trailing slash) meaning "somewhere under it". */
interface ApprovedTargets {
  paths: ReadonlySet<string>;
  folders: readonly string[];
}

const approvedTargetsStore = new AsyncLocalStorage<ApprovedTargets>();

function normalizedTarget(t: string): string | null {
  try {
    const n = normalizeZonePath(t);
    return n === "" ? null : n;
  } catch {
    // silent-swallow-ok: a target that cannot be normalised covers nothing.
    return null;
  }
}

/**
 * Run `fn` (the execution of a call the owner approved) with the vault
 * paths that call declared. Paths ending with "/" are folders.
 */
export function runWithApprovedVaultTargets<T>(targets: readonly string[], fn: () => T): T {
  const paths = new Set<string>();
  const folders: string[] = [];
  for (const t of targets) {
    const n = normalizedTarget(t);
    if (n === null) continue;
    if (n.endsWith("/")) folders.push(n);
    else paths.add(n);
  }
  return approvedTargetsStore.run({ paths, folders }, fn);
}

/** Whether the current execution was approved by the owner for this (normalised) path. */
export function isApprovedVaultTarget(path: string): boolean {
  const cur = approvedTargetsStore.getStore();
  if (!cur) return false;
  if (cur.paths.has(path)) return true;
  return cur.folders.some((f) => path.startsWith(f));
}
