/**
 * The newest deep health sample of this namespace (`health:sample:<ts>`,
 * written by `GET /api/health?deep=1`): one ok / reason code per
 * connector, never a raw message. Read by the Connectors and Health tabs
 * (GET /api/admin/connector-status) and by `kebab_status` (lot M4, PAR-05).
 */
import { getContextKVStore } from "./request-context";
import { kvScanAll } from "./kv-store";
import type { HealthReason } from "./connector-status";

export interface StoredHealthSample {
  ts: number;
  connectors: Record<string, { ok: boolean; reason?: HealthReason }>;
}

/** The newest deep health sample of this tenant, or null. */
export async function latestHealthSample(): Promise<StoredHealthSample | null> {
  const kv = getContextKVStore();
  const keys = await kvScanAll(kv, "health:sample:*");
  let best: { key: string; ts: number } | null = null;
  for (const key of keys) {
    const ts = Number(key.slice("health:sample:".length));
    if (Number.isFinite(ts) && (!best || ts > best.ts)) best = { key, ts };
  }
  if (!best) return null;
  try {
    const raw = await kv.get(best.key);
    const parsed = raw ? (JSON.parse(raw) as StoredHealthSample) : null;
    return parsed && typeof parsed.ts === "number" && parsed.connectors ? parsed : null;
  } catch {
    // silent-swallow-ok: an unreadable sample means "no check yet".
    return null;
  }
}
