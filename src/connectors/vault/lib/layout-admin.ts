/**
 * Vault spec lot C (LAY-05, LAY-07) — what Memory → Storage → Folders needs
 * on the server: the dependencies of the reorganisation (`layout-move.ts`)
 * bound to this request — the storage in use, LAY-09 on GitHub, the search
 * index, the zones of profiles and clients, the installed skills.
 */
import { getContextKVStore, getCurrentTenantId } from "@/core/request-context";
import { saveInstanceConfig } from "@/core/config";
import { toMsg } from "@/core/error-utils";
import { getVaultLayout, saveVaultLayout } from "@/core/vault-layout-store";
import { mapZoneFolder, type LayoutMapping } from "@/core/vault-layout";
import { commitMoveSet } from "./github-moveset";
import type { GithubVaultBackend } from "./github-backend";
import type { LayoutMoveDeps, ZoneRewrite } from "./layout-move";
import {
  getVaultBackend,
  getVaultSearchEngine,
  getVaultSemantic,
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
    skillsCiting: skillsCitingFolders,
  };
}
