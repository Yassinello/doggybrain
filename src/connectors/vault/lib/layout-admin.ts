/**
 * Vault spec lot C (LAY-05, LAY-07) — what Memory → Storage → Folders needs
 * on the server: the dependencies of the reorganisation (`layout-move.ts`)
 * bound to this request — the storage in use, LAY-09 on GitHub, the search
 * index, the zones of profiles and clients, the installed skills.
 */
import { getContextKVStore, getCurrentTenantId } from "@/core/request-context";
import { saveInstanceConfig } from "@/core/config";
import { toMsg } from "@/core/error-utils";
import {
  ALSO_RESERVED_KEY,
  getVaultLayout,
  getVaultLayoutState,
  saveVaultLayout,
} from "@/core/vault-layout-store";
import {
  BRAIN_SYSTEM_DIR,
  deriveLayout,
  mapZoneFolder,
  type LayoutMapping,
  type VaultLayout,
} from "@/core/vault-layout";
import { currentVaultStorageSettings } from "@/core/vault-storage";
import type { TreeFile } from "./backend";
import { commitMoveSet } from "./github-moveset";
import type { GithubVaultBackend } from "./github-backend";
import type { LayoutMoveDeps, ZoneExposure, ZoneRewrite } from "./layout-move";
import {
  getVaultBackend,
  getVaultSearchEngine,
  getVaultSemantic,
  githubStorageTarget,
  resolveVaultBackendKind,
  storageBackend,
} from "./select";

function rewritten(zone: readonly string[] | null | undefined, m: readonly LayoutMapping[]) {
  if (!zone || zone.length === 0) return null;
  const next = zone.map((f) => mapZoneFolder(f, m));
  return next.some((f, i) => f !== zone[i]) ? next : null;
}

/**
 * The profile and client zones that start with a folder that moves, and
 * (`apply`) their rewrite. Profiles first: a client bound to a profile
 * mirrors its zones (`updateBrainProfile`); the other clients after.
 */
export async function layoutZones(
  mappings: readonly LayoutMapping[],
  apply: boolean
): Promise<ZoneRewrite[]> {
  const folderMappings = mappings.filter((m) => m.kind === "folder");
  if (folderMappings.length === 0) return [];
  const [{ listBrainProfiles, updateBrainProfile }, { listDevices, setDeviceVaultZones }] =
    await Promise.all([import("@/core/brain-profiles"), import("@/core/devices")]);
  const out: ZoneRewrite[] = [];
  for (const p of await listBrainProfiles()) {
    const w = rewritten(p.vaultWrite, folderMappings);
    const r = rewritten(p.vaultRead, folderMappings);
    if (w)
      out.push({
        kind: "profile",
        id: p.id,
        name: p.name,
        field: "vaultWrite",
        from: p.vaultWrite!,
        to: w,
      });
    if (r)
      out.push({
        kind: "profile",
        id: p.id,
        name: p.name,
        field: "vaultRead",
        from: p.vaultRead!,
        to: r,
      });
    if (apply && (w || r)) {
      await updateBrainProfile(p.id, {
        ...(w ? { vaultWrite: w } : {}),
        ...(r ? { vaultRead: r } : {}),
      });
    }
  }
  // Read after the profiles: the bound clients now carry their profile's zones.
  for (const d of await listDevices()) {
    const w = rewritten(d.vaultWrite, folderMappings);
    const r = rewritten(d.vaultRead, folderMappings);
    if (w)
      out.push({
        kind: "client",
        id: d.tokenId,
        name: d.label,
        field: "vaultWrite",
        from: d.vaultWrite!,
        to: w,
      });
    if (r)
      out.push({
        kind: "client",
        id: d.tokenId,
        name: d.label,
        field: "vaultRead",
        from: d.vaultRead!,
        to: r,
      });
    if (apply && (w || r)) {
      await setDeviceVaultZones(d.tokenId, {
        ...(w ? { vaultWrite: w } : {}),
        ...(r ? { vaultRead: r } : {}),
      });
    }
  }
  return out;
}

/**
 * LAY-05: the profile and client folders that, once rewritten, would contain
 * a reserved folder of the new layout that the same folder did not contain
 * before (e.g. a read zone `System/` when the system folder becomes
 * `System/`): such a client could read the memory or other agents' notes
 * by path. The start asks the owner to narrow them or to confirm.
 */
export async function layoutZoneExposures(
  mappings: readonly LayoutMapping[],
  from: VaultLayout,
  to: VaultLayout
): Promise<ZoneExposure[]> {
  const [{ listBrainProfiles }, { listDevices }] = await Promise.all([
    import("@/core/brain-profiles"),
    import("@/core/devices"),
  ]);
  const lower = (x: string) => x.toLowerCase();
  const contains = (folder: string, target: string) => lower(target).startsWith(lower(folder));
  const reserved = (l: VaultLayout) => [l.memoryDir, l.agentsDir, l.contextPath];
  const out: ZoneExposure[] = [];
  const check = (
    kind: ZoneExposure["kind"],
    id: string,
    name: string,
    field: ZoneExposure["field"],
    zone: readonly string[] | null | undefined
  ) => {
    for (const before of zone ?? []) {
      const after = mapZoneFolder(before, mappings);
      reserved(to).forEach((target, i) => {
        if (contains(after, target) && !contains(before, reserved(from)[i]!)) {
          out.push({ kind, id, name, field, folder: after, exposes: target });
        }
      });
    }
  };
  for (const p of await listBrainProfiles()) {
    check("profile", p.id, p.name, "vaultWrite", p.vaultWrite);
    check("profile", p.id, p.name, "vaultRead", p.vaultRead);
  }
  for (const d of await listDevices()) {
    check("client", d.tokenId, d.label, "vaultWrite", d.vaultWrite);
    check("client", d.tokenId, d.label, "vaultRead", d.vaultRead);
  }
  return out;
}

/** Installed skills whose instructions still name one of `folders` (to update after the move). */
export async function skillsCitingFolders(
  folders: string[]
): Promise<Array<{ id: string; name: string; cites: string[] }>> {
  const { listSkills } = await import("@/connectors/skills/store");
  const out: Array<{ id: string; name: string; cites: string[] }> = [];
  for (const s of await listSkills()) {
    const text = s.content || (s.source.type === "remote" ? (s.source.cachedContent ?? "") : "");
    const cites = folders.filter((f) => f && text.includes(f));
    if (cites.length) out.push({ id: s.id, name: s.name, cites });
  }
  return out;
}

/** After a GitHub commit: the lexical and vector indexes follow the moved paths. */
async function indexMoved(moves: Array<{ from: string; to: string }>): Promise<void> {
  const engine = getVaultSearchEngine();
  let stale = false;
  for (const m of moves) {
    const r = await engine.move(m.from, m.to);
    if (r === "absent") stale = true;
  }
  // A path the index did not hold: the next search syncs (SHA comparison).
  if (stale) await engine.markStale().catch(() => undefined);
  const semantic = await getVaultSemantic();
  if (semantic.state === "on") {
    for (const m of moves) {
      try {
        await semantic.engine.move(m.from, m.to);
      } catch (err) {
        // The vector index catches up by itself (progressive indexing).
        console.warn(`[Doggybrain] layout move: vector index skipped: ${toMsg(err)}`);
        break;
      }
    }
  }
}

/** The dependencies of the reorganisation, bound to this request. */
export function layoutMoveDeps(): LayoutMoveDeps {
  return {
    kv: getContextKVStore,
    storage: () => resolveVaultBackendKind().kind,
    vault: () => getVaultBackend(),
    commitMoveSet: (items, message) => {
      // The repository of the storage in use (environment, Connectors or Memory → Storage).
      const gh = storageBackend("github") as GithubVaultBackend;
      return gh.run(() => commitMoveSet(items, message));
    },
    indexMoved,
    currentLayout: () => getVaultLayout(),
    saveLayout: (layout) => saveVaultLayout(layout),
    setContextPath: (path) => saveInstanceConfig({ contextPath: path }, getCurrentTenantId()),
    zones: layoutZones,
    exposures: layoutZoneExposures,
    skillsCiting: skillsCitingFolders,
  };
}

// ── The storage and the layout (a classic repository connected later) ──

/** Which storage the vault uses now: kind and place (never a secret). */
export function storageIdentity(): string {
  const setting = currentVaultStorageSettings();
  const kind = resolveVaultBackendKind(setting).kind;
  if (kind === "github") {
    const t = githubStorageTarget(setting);
    return t ? `github:${t.repo}|${t.branch}|${t.root}` : "github:?";
  }
  if (kind === "drive") return `drive:${setting?.drive?.folderId ?? "?"}`;
  return "kv";
}

/** The storage this tenant's layout was last checked against (agent state). */
export const LAYOUT_STORAGE_KEY = "vlayout:storage";
/** What the Folders screen tells the owner about that check. */
export const LAYOUT_NOTICE_KEY = "vlayout:notice";

function holds(tree: TreeFile[], l: VaultLayout): number {
  const mem = l.memoryDir.toLowerCase();
  const agents = l.agentsDir.toLowerCase();
  const ctx = l.contextPath.toLowerCase();
  return tree.filter((f) => {
    const p = f.path.toLowerCase();
    return p.startsWith(mem) || p.startsWith(agents) || p === ctx;
  }).length;
}

/**
 * Vault spec lot C (review): the storage in use changed (a repository
 * connected in Connectors or Memory → Storage after the instance was set
 * up with `_brain/`, or the reverse). When the new storage holds the
 * system folders of the OTHER layout (classic `Memory/`, `Agents/`,
 * `System/context.md`, or `_brain/…`):
 *   - and none of this layout's: the layout follows the storage (the other
 *     one is saved), so its folders keep their reservation, rule 8 and B-01
 *     and memory_recall finds the facts;
 *   - and some of this layout's too: both layouts stay reserved and hidden
 *     (`vlayout:also`) until the owner chooses on the Folders screen.
 * Once per storage (`vlayout:storage`); never throws; does nothing while a
 * reorganisation runs or when `KEBAB_VAULT_SYSTEM_DIR` decides.
 */
export async function ensureLayoutMatchesStorage(): Promise<string | null> {
  try {
    const kv = getContextKVStore();
    const identity = storageIdentity();
    if ((await kv.get(LAYOUT_STORAGE_KEY)) === identity) return null;
    const state = await getVaultLayoutState();
    if (state.reorganizing) return null;
    const { systemDirFromEnv } = await import("@/core/vault-layout-env");
    const layout = state.layout;
    const other: VaultLayout = {
      ...deriveLayout(layout.systemDir === "" ? BRAIN_SYSTEM_DIR : ""),
      dailyDir: layout.dailyDir,
      articlesDir: layout.articlesDir,
      sourcesDir: layout.sourcesDir,
    };
    const tree = await storageBackend(resolveVaultBackendKind().kind).tree();
    const theirs = holds(tree, other);
    const ours = holds(tree, layout);
    let notice: string | null = null;
    if (theirs > 0 && ours === 0 && systemDirFromEnv() === null) {
      await saveVaultLayout(other);
      await kv.delete(ALSO_RESERVED_KEY);
      notice = `The storage now in use keeps Doggybrain's folders in ${other.systemDir || "the classic folders"} (${theirs} file${theirs === 1 ? "" : "s"}): the vault layout follows it. Reorganize here to change it.`;
    } else if (theirs > 0) {
      await kv.set(ALSO_RESERVED_KEY, JSON.stringify(other));
      notice = `The storage now in use holds Doggybrain's folders of two layouts (${layout.systemDir || "classic"} and ${other.systemDir || "classic"}): both stay protected until you choose. Reorganize the other one into ${layout.systemDir || "the classic folders"}, or keep it as ordinary notes.`;
    }
    if (notice) await kv.set(LAYOUT_NOTICE_KEY, notice);
    await kv.set(LAYOUT_STORAGE_KEY, identity);
    return notice;
  } catch (err) {
    console.warn(`[Doggybrain] vault layout check skipped: ${toMsg(err)}`);
    return null;
  }
}

/** The owner keeps the other layout's folders as ordinary notes (Folders screen). */
export async function releaseOtherLayout(): Promise<void> {
  const kv = getContextKVStore();
  await kv.delete(ALSO_RESERVED_KEY);
  await kv.delete(LAYOUT_NOTICE_KEY);
}
