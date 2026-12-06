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
 */
import { getCurrentTenantId } from "./request-context";
import { listBrainProfiles, type BrainProfile } from "./brain-profiles";
import { normalizeZoneFolder } from "./vault-zones";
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
