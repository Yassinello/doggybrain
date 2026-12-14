/**
 * Vault spec lot D, RUL-09 (owner's decision 6) — "Hide its work folder
 * from other clients".
 *
 * An Asks first profile with this option on (`BrainProfile.hideWorkFolder`)
 * has its write folders (`vaultWrite`) treated like the agents folder by
 * rule 8 for EVERY OTHER client, even outside the agents folder
 * (`Captain/`): absent from search (the search index and the vector index
 * included), recent notes, notes to resurface, backlinks, listings and the
 * `vault://` listing; still readable by explicit path, framed as agent
 * content. Clients of that profile see their folder as before. Off by
 * default; the dashboard (the owner) sees everything.
 *
 * Profiles live in the root namespace (src/core/brain-profiles.ts) and so
 * does the vault their clients write: a request in a tenant namespace
 * hides nothing in the tenant's own vault — but everything, as for a root
 * request, when the tenant header reaches the root's vault (a GitHub
 * repository set in the host's environment). Read fresh on each tool call that lists notes (no
 * process cache).
 *
 * Lot M3 (AUD-04, owner's decision 8): the usage audit reports
 * (`<systemDir>audits/`, `auditsDirOf`) describe the owner's habits. They
 * are hidden the same way from EVERY AI client, in every namespace (a
 * tenant's own vault included): gone from search, recent notes, listings
 * and the `vault://` listing; a read by explicit path is framed as agent
 * content. The owner's dashboard is unscoped and sees them; the client
 * that runs an audit gets the previous one from `audit_propose` (server
 * side), never by listing the folder.
 */
import { getCurrentTenantId } from "./request-context";
import { listBrainProfiles, type BrainProfile } from "./brain-profiles";
import { normalizeZoneFolder } from "./vault-zones";
import { auditsDirOf, type VaultLayout } from "./vault-layout";
import { vaultSharedWithRoot } from "./vault-rules-store";

/** The folders a profile hides (normalised), or [] when the option is off. */
export function hiddenFoldersOfProfile(
  p: Pick<BrainProfile, "mode" | "hideWorkFolder" | "vaultWrite">
): string[] {
  if (p.mode !== "assist" || p.hideWorkFolder !== true || !p.vaultWrite) return [];
  const out: string[] = [];
  for (const f of p.vaultWrite) {
    try {
      const n = normalizeZoneFolder(f);
      if (!out.includes(n)) out.push(n);
    } catch {
      // silent-swallow-ok: a folder that cannot be normalised writes nothing either.
    }
  }
  return out;
}

/**
 * The folders hidden from a caller: those of every profile with the option
 * on, except the caller's own profile. Fails closed for the caller: a KV
 * error propagates (the listing is refused rather than shown whole).
 */
export async function hiddenFoldersFor(callerProfileId: string | null | undefined) {
  // A tenant's own vault: the root's profiles hide nothing there. A tenant
  // header reaching the root's vault (security review): they do.
  if (getCurrentTenantId() !== null && !(await vaultSharedWithRoot())) return [];
  const out: string[] = [];
  // Security review: an unreadable profile refuses the listing (fail closed).
  for (const p of await listBrainProfiles({ strict: true })) {
    if (callerProfileId && p.id === callerProfileId) continue;
    for (const f of hiddenFoldersOfProfile(p)) if (!out.includes(f)) out.push(f);
  }
  return out;
}

/** Lot M3 (AUD-04): the audit report folders of these layouts (both ends of a reorganisation). */
export function auditsFoldersOf(layouts: readonly Pick<VaultLayout, "systemDir">[]): string[] {
  const out: string[] = [];
  for (const l of layouts) {
    try {
      const f = normalizeZoneFolder(auditsDirOf(l));
      if (!out.includes(f)) out.push(f);
    } catch {
      // silent-swallow-ok: a layout whose folder cannot be normalised hides nothing more.
    }
  }
  return out;
}

/** Everything hidden from an AI client: other profiles' work folders and the audit reports. */
export async function callerHiddenFolders(
  callerProfileId: string | null | undefined,
  layouts: readonly Pick<VaultLayout, "systemDir">[]
): Promise<string[]> {
  const out = await hiddenFoldersFor(callerProfileId);
  for (const f of auditsFoldersOf(layouts)) if (!out.includes(f)) out.push(f);
  return out;
}
