/**
 * Vault spec, lot C (LAY-01, LAY-05) — the vault layout of the calling
 * tenant, and whether a reorganisation is running.
 *
 *   - `getVaultLayout()` reads the tenant's configuration
 *     (`getInstanceConfigAsync(tenantId)`: `settings:vaultLayout`,
 *     `KEBAB_VAULT_SYSTEM_DIR`, the profile path setting). Every check that
 *     guards a write (zones, reservations) reads it this way, fresh.
 *   - `currentVaultLayout()` is the same value for the synchronous callers
 *     that only shape TEXT or LISTINGS (server instructions, skill bodies,
 *     the rule-8 listing filter): a per-tenant snapshot that the MCP
 *     transport refreshes for each request (`refreshVaultLayout`, when the
 *     config revision moved or after a minute) and that `getVaultLayout()`
 *     updates. Without a refresh (tests, CLI) it
 *     is the layout of the environment (an existing instance's folders).
 *   - `getVaultLayoutState()` adds the reorganisation in progress (spec
 *     §3.3): while it runs, the old AND the new reserved folders are
 *     protected (`zoneLayoutsOf`) and a write under a folder being moved is
 *     refused with "reorganization in progress" (`assertNotReorganizing`).
 */
import { getInstanceConfigAsync } from "./config";
import { systemDirFromEnv } from "./vault-layout-env";
import { getContextKVStore, getCurrentTenantId } from "./request-context";
import { getTenantKVStore, type KVStore } from "./kv-store";
import { bumpConfigRevision } from "./config-revision";
import {
  mapPath,
  NEW_INSTANCE_LAYOUT,
  setCurrentLayoutSource,
  VAULT_LAYOUT_KV_KEY,
  resolveLayout,
  storedFormOf,
  type LayoutMapping,
  type VaultLayout,
} from "./vault-layout";

/** The reorganisation job (agent state: never exported nor restored). */
export const LAYOUT_JOB_KEY = "vlayout:job";
/** The last finished reorganisation, for "Undo" (30 days; agent state). */
export const LAST_LAYOUT_MOVE_KEY = "vlayout:last";
/**
 * A second layout whose folders stay reserved and hidden too: set when the
 * storage now in use holds the folders of another layout as well as this
 * one's (`layout-admin.ts` `ensureLayoutMatchesStorage`), until the owner
 * chooses on the Folders screen.
 */
export const ALSO_RESERVED_KEY = "vlayout:also";

/** What the rest of the server needs to know of a running reorganisation. */
export interface ReorganizingState {
  from: VaultLayout;
  to: VaultLayout;
  mappings: LayoutMapping[];
}

export interface VaultLayoutState {
  layout: VaultLayout;
  /** Set while notes are being moved (phases `move` and `switch`). */
  reorganizing: ReorganizingState | null;
  /** Another layout found in the storage, protected too until the owner chooses. */
  also?: VaultLayout | null;
}

/** Job phases during which the layout is changing (spec §3.3 "migrating"). */
export const REORGANIZING_PHASES: readonly string[] = ["move", "switch"];

/** The tenant's KV (the request's own store for the calling tenant). */
function kvFor(tenantId: string | null): KVStore {
  return tenantId === getCurrentTenantId() ? getContextKVStore() : getTenantKVStore(tenantId);
}

// ── Per-tenant snapshot (text and listings only) ─────────────────────

const ROOT = "__root__";
const MAX_AGE_MS = 60_000;

interface Snapshot {
  rev: string | null;
  at: number;
  state: VaultLayoutState;
}

const snapshots = new Map<string, Snapshot>();

function tenantKey(tenantId: string | null = getCurrentTenantId()): string {
  return tenantId ?? ROOT;
}

function envLayout(): VaultLayout {
  return resolveLayout(null, { systemDir: systemDirFromEnv() });
}

/** The layout as last loaded for this tenant (the environment's before any load). */
export function currentVaultLayout(): VaultLayout {
  return snapshots.get(tenantKey())?.state.layout ?? envLayout();
}

/**
 * The layouts whose reserved and agents folders apply now: the layout, and
 * during a reorganisation both ends of it (a cancel moves from the new
 * folders back to the old ones: both stay protected), and a layout found
 * in the storage that the owner did not resolve yet.
 */
export function zoneLayoutsOf(state: VaultLayoutState): VaultLayout[] {
  const out = [state.layout];
  if (state.reorganizing) out.push(state.reorganizing.from, state.reorganizing.to);
  if (state.also) out.push(state.also);
  return out.filter(
    (l, i) =>
      out.findIndex(
        (x) =>
          x.memoryDir === l.memoryDir &&
          x.agentsDir === l.agentsDir &&
          x.contextPath === l.contextPath
      ) === i
  );
}

/** `zoneLayoutsOf` of the snapshot (rule 8 listings). */
export function currentZoneLayouts(): VaultLayout[] {
  const s = snapshots.get(tenantKey())?.state;
  return s ? zoneLayoutsOf(s) : [envLayout()];
}

function parseReorganizing(raw: string | null): ReorganizingState | null {
  if (!raw) return null;
  try {
    const job = JSON.parse(raw) as {
      phase?: string;
      from?: VaultLayout;
      to?: VaultLayout;
      mappings?: LayoutMapping[];
    };
    if (!job.phase || !REORGANIZING_PHASES.includes(job.phase)) return null;
    if (!job.from || !job.to) return null;
    return { from: job.from, to: job.to, mappings: job.mappings ?? [] };
  } catch {
    return null;
  }
}

function parseAlso(raw: string | null): VaultLayout | null {
  if (!raw) return null;
  try {
    const l = JSON.parse(raw) as VaultLayout;
    return typeof l.memoryDir === "string" && typeof l.agentsDir === "string" ? l : null;
  } catch {
    return null;
  }
}

// ── Reads ─────────────────────────────────────────────────────────────

/** LAY-01 — the tenant's vault layout, read from its configuration (fresh). */
export async function getVaultLayout(
  tenantId: string | null = getCurrentTenantId()
): Promise<VaultLayout> {
  return (await getVaultLayoutState(tenantId)).layout;
}

/** The layout and the reorganisation in progress, if any (fresh). */
export async function getVaultLayoutState(
  tenantId: string | null = getCurrentTenantId()
): Promise<VaultLayoutState> {
  const cfg = await getInstanceConfigAsync(tenantId);
  const layout =
    cfg.vaultLayout ??
    resolveLayout(null, { systemDir: systemDirFromEnv(), contextPath: cfg.contextPath || null });
  let reorganizing: ReorganizingState | null = null;
  let also: VaultLayout | null = null;
  try {
    const kv = kvFor(tenantId);
    const [job, alsoRaw] = await Promise.all([kv.get(LAYOUT_JOB_KEY), kv.get(ALSO_RESERVED_KEY)]);
    reorganizing = parseReorganizing(job);
    also = parseAlso(alsoRaw);
  } catch {
    // silent-swallow-ok: no KV, no reorganisation (it runs from KV)
  }
  const state: VaultLayoutState = { layout, reorganizing, ...(also ? { also } : {}) };
  const key = tenantKey(tenantId);
  const prev = snapshots.get(key);
  snapshots.set(key, { rev: prev?.rev ?? null, at: Date.now(), state });
  return state;
}

/**
 * The transport's refresh: reload when the config revision moved or after a
 * minute. True when it reloaded (the caller then checks the storage).
 */
export async function refreshVaultLayout(rev: string | null = null): Promise<boolean> {
  const key = tenantKey();
  const cur = snapshots.get(key);
  if (cur && cur.rev === rev && Date.now() - cur.at < MAX_AGE_MS) return false;
  try {
    const state = await getVaultLayoutState();
    snapshots.set(key, { rev, at: Date.now(), state });
    return true;
  } catch {
    // silent-swallow-ok: the previous snapshot (or the environment) keeps serving
    return false;
  }
}

// ── Writes ────────────────────────────────────────────────────────────

/** Store `layout` for the tenant (its folders; the profile path stays its own setting). */
export async function saveVaultLayout(
  layout: VaultLayout,
  tenantId: string | null = getCurrentTenantId()
): Promise<void> {
  const kv = kvFor(tenantId);
  await kv.set(VAULT_LAYOUT_KV_KEY, JSON.stringify(storedFormOf(layout)));
  snapshots.delete(tenantKey(tenantId));
  await bumpConfigRevision();
}

/**
 * Decisions 1 and 9: a new instance (first key minted) or a new cloud
 * tenant starts from `_brain/`. Never replaces a layout already stored.
 * Returns true when it wrote one.
 */
export async function seedNewVaultLayout(
  tenantId: string | null = getCurrentTenantId()
): Promise<boolean> {
  const kv = kvFor(tenantId);
  const value = JSON.stringify(NEW_INSTANCE_LAYOUT);
  if (typeof kv.setIfNotExists === "function") {
    const r = await kv.setIfNotExists(VAULT_LAYOUT_KV_KEY, value);
    snapshots.delete(tenantKey(tenantId));
    return r.ok;
  }
  if ((await kv.get(VAULT_LAYOUT_KV_KEY)) !== null) return false;
  await kv.set(VAULT_LAYOUT_KV_KEY, value);
  snapshots.delete(tenantKey(tenantId));
  return true;
}

// ── During a reorganisation ──────────────────────────────────────────

/** A write refused because the vault is being reorganised (spec §3.3). */
export class VaultReorganizingError extends Error {
  constructor(what = "Your vault is being reorganized") {
    super(
      `${what}: reorganization in progress, try again in a minute. (The owner started it in Doggybrain → Memory → Storage → Folders.)`
    );
    this.name = "VaultReorganizingError";
  }
}

/** The mapping a (normalised) path falls under, while reorganising — its source OR its destination. */
export function movingMappingOf(path: string, r: ReorganizingState): LayoutMapping | null {
  const p = path.toLowerCase();
  for (const m of r.mappings) {
    const from = m.from.toLowerCase();
    const to = m.to.toLowerCase();
    if (m.kind === "file") {
      const bare = (s: string) => s.replace(/\.md$/, "");
      if (bare(p) === bare(from) || bare(p) === bare(to)) return m;
    } else {
      // A folder, and the folder's own path ("Old", no slash): a note there takes its place.
      const bare = (s: string) => s.replace(/\/+$/, "");
      if (p.startsWith(from) || p.startsWith(to) || p === bare(from) || p === bare(to)) return m;
    }
  }
  return null;
}

/**
 * Refuse a client write under a folder being moved (source or destination):
 * no orphan note in the old folder, nothing written where notes land.
 */
export async function assertNotReorganizing(path: string): Promise<void> {
  const { reorganizing } = await getVaultLayoutState();
  if (reorganizing && movingMappingOf(path, reorganizing)) throw new VaultReorganizingError();
}

/** True while a reorganisation runs (memory_remember, my_context_update answer "try again"). */
export async function isReorganizing(): Promise<boolean> {
  return (await getVaultLayoutState()).reorganizing !== null;
}

/**
 * A path recorded before the last reorganisation (a pending fact or profile
 * proposal), where it is now: under the folder it moved to. Unchanged when
 * no reorganisation moved it. Refused while one is running.
 */
export async function pathAfterReorganize(path: string): Promise<string> {
  const state = await getVaultLayoutState();
  if (state.reorganizing) throw new VaultReorganizingError();
  if (!path) return path;
  let raw: string | null = null;
  try {
    raw = await getContextKVStore().get(LAST_LAYOUT_MOVE_KEY);
  } catch {
    // silent-swallow-ok: no record, the path is used as recorded
  }
  if (!raw) return path;
  try {
    const last = JSON.parse(raw) as { mappings?: LayoutMapping[] };
    return mapPath(path, last.mappings ?? []) ?? path;
  } catch {
    return path;
  }
}

// The synchronous texts of client-safe modules read this snapshot.
setCurrentLayoutSource({ layout: currentVaultLayout, zones: currentZoneLayouts });

/** Test-only. */
export function __resetVaultLayoutSnapshotForTests(): void {
  snapshots.clear();
}
