"use client";

/**
 * Vault spec lot C: the vault layout of this instance, for the dashboard
 * (the agents folder, the memory folder, the profile note). Read once per
 * page from /api/admin/vault/layout; until it answers (or when it cannot),
 * the layout of an instance that never chose one.
 */
import { useEffect, useState } from "react";
import { DEFAULT_LAYOUT, type VaultLayout } from "@/core/vault-layout";

let cached: VaultLayout | null = null;

export function useVaultLayout(): VaultLayout {
  const [layout, setLayout] = useState<VaultLayout>(cached ?? DEFAULT_LAYOUT);
  useEffect(() => {
    if (cached) return;
    let alive = true;
    fetch("/api/admin/vault/layout", { credentials: "include" })
      .then(async (r) => (r.ok ? ((await r.json()) as { layout?: VaultLayout }) : null))
      .then((d) => {
        if (!alive || !d?.layout || typeof d.layout.agentsDir !== "string") return;
        cached = d.layout;
        setLayout(d.layout);
      })
      .catch(() => {
        // silent-swallow-ok: the default layout keeps serving the hints
      });
    return () => {
      alive = false;
    };
  }, []);
  return layout;
}

/** After a change on the Folders screen: the next page reads the layout again. */
export function forgetVaultLayout(): void {
  cached = null;
}
