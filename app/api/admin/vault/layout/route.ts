/**
 * /api/admin/vault/layout — vault spec lot C (LAY-05, LAY-07): Memory →
 * Storage → Folders.
 *
 * GET  → the vault layout in use, whether it was chosen (`settings:vaultLayout`)
 *        or is the classic one, the `KEBAB_VAULT_SYSTEM_DIR` override, the
 *        storage in use, the reorganisation in progress (or last plan), and
 *        the last finished one (undo for 30 days).
 * POST → `{ action, … }`:
 *   save    { layout }                        saves a layout that moves nothing (the daily
 *                                             and articles folders): refused when the
 *                                             memory or agents folder or the profile note
 *                                             would change (use plan)
 *   plan    { layout, moveDaily?, moveArticles? }  dry run: what would move, conflicts,
 *                                             zones, skills — nothing is written
 *   start                                     starts moving (then about 40 s of work)
 *   step                                      continues (about 40 s)
 *   cancel                                    forgets the plan, or moves back what moved
 *   start   { confirmExposures? }              refused while a client or profile folder would
 *                                             contain a reserved folder of the new layout
 *   skip-failed                               leaves the notes that could not be moved
 *   keep-other                                the other layout found in the storage: ordinary notes
 *   undo-plan                                 plans the last reorganisation the other way
 *   close                                     forgets a finished job
 *
 * Admin only; every POST is a browser-session write (no app key).
 */
import {
  composeRequestPipeline,
  rehydrateStep,
  authStep,
  browserSessionStep,
  hydrateCredentialsStep,
  type PipelineContext,
} from "@/core/pipeline";
import { errorResponse } from "@/core/error-response";
import { getContextKVStore } from "@/core/request-context";
import { getConfig } from "@/core/config-facade";
import { systemDirFromEnv } from "@/core/vault-layout-env";
import { getVaultLayout, getVaultLayoutState, saveVaultLayout } from "@/core/vault-layout-store";
import {
  BRAIN_SYSTEM_DIR,
  deriveLayout,
  layoutMappings,
  normalizeLayoutFolder,
  VAULT_LAYOUT_KV_KEY,
  validateLayout,
  withSystemDir,
  type VaultLayout,
} from "@/core/vault-layout";
import { resolveVaultBackendKind } from "@/connectors/vault/lib/select";
import {
  ensureLayoutMatchesStorage,
  LAYOUT_NOTICE_KEY,
  layoutMoveDeps,
  releaseOtherLayout,
} from "@/connectors/vault/lib/layout-admin";
import {
  cancelLayoutMove,
  clearFinishedLayoutMove,
  skipFailedLayoutMoves,
  LayoutMoveError,
  planLayoutMove,
  planLayoutRollback,
  readLastLayoutMove,
  readLayoutMoveJob,
  startLayoutMove,
  stepLayoutMove,
} from "@/connectors/vault/lib/layout-move";
import { MoveSetConflictError } from "@/connectors/vault/lib/github-moveset";

export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };
/** Leaves room for the response within maxDuration. */
const STEP_BUDGET_MS = 40_000;

function bad(error: string, message: string, status = 400, extra: Record<string, unknown> = {}) {
  return Response.json({ ok: false, error, message, ...extra }, { status, headers: NO_STORE });
}

function ok(body: Record<string, unknown>): Response {
  return Response.json({ ok: true, ...body }, { headers: NO_STORE });
}

const FIELDS = [
  "systemDir",
  "memoryDir",
  "agentsDir",
  "contextPath",
  "dailyDir",
  "articlesDir",
] as const;

/**
 * The layout asked for: the current one with the fields sent. A new system
 * folder also takes along the derived folders the screen does not show
 * (the files folder), unless they were set apart from the derivation.
 */
function requested(current: VaultLayout, raw: unknown): VaultLayout {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: VaultLayout = { ...current };
  for (const f of FIELDS) {
    const v = body[f];
    if (typeof v === "string") out[f] = v.slice(0, 300);
  }
  let systemDir: string | null = null;
  try {
    systemDir = normalizeLayoutFolder(out.systemDir.trim() === "/" ? "" : out.systemDir);
  } catch {
    // silent-swallow-ok: validateLayout reports the invalid folder
  }
  if (systemDir !== null && systemDir !== current.systemDir) {
    const before = deriveLayout(current.systemDir);
    const after = deriveLayout(systemDir);
    if (current.attachmentsDir === before.attachmentsDir) out.attachmentsDir = after.attachmentsDir;
  }
  return out;
}

async function statusBody() {
  const kv = getContextKVStore();
  const layout = await getVaultLayout();
  const envSystemDir = systemDirFromEnv();
  const last = await readLastLayoutMove(kv);
  return {
    layout,
    chosen: (await kv.get(VAULT_LAYOUT_KV_KEY)) !== null,
    envSystemDir,
    envVariable: envSystemDir !== null ? "KEBAB_VAULT_SYSTEM_DIR" : null,
    envContextPath: Boolean(getConfig("KEBAB_CONTEXT_PATH")),
    /** Decision 1: what the screen proposes to an instance without a system folder. */
    suggestion: layout.systemDir === "" ? withSystemDir(layout, BRAIN_SYSTEM_DIR) : null,
    storage: resolveVaultBackendKind().kind,
    job: await readLayoutMoveJob(kv),
    undo: last ? { from: last.from, to: last.to, finishedAt: last.finishedAt } : null,
    /** The storage holds another layout's folders, protected until the owner chooses. */
    also: (await getVaultLayoutState()).also ?? null,
    notice: await kv.get(LAYOUT_NOTICE_KEY),
  };
}

async function getHandler(): Promise<Response> {
  try {
    // A storage connected since: the layout follows it (once per storage).
    await ensureLayoutMatchesStorage();
    return ok(await statusBody());
  } catch (err) {
    return errorResponse(err, { status: 502, route: "admin/vault/layout" });
  }
}

async function postHandler(ctx: PipelineContext): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await ctx.request.json()) as Record<string, unknown>;
  } catch {
    return bad("invalid_json", "Invalid JSON body.");
  }
  const deps = layoutMoveDeps();
  try {
    switch (body.action) {
      case "save": {
        const current = await getVaultLayout();
        const next = requested(current, body.layout);
        const env = systemDirFromEnv();
        if (env !== null && next.systemDir !== env) {
          return bad(
            "env_override",
            "Your host's KEBAB_VAULT_SYSTEM_DIR variable decides the system folder: change it there."
          );
        }
        const v = validateLayout(next);
        if (!v.ok)
          return bad("invalid_layout", v.issues.map((i) => i.message).join(" "), 400, {
            issues: v.issues,
          });
        if (layoutMappings(current, v.layout).length > 0) {
          return bad(
            "needs_reorganize",
            "This change moves the memory, the agents' folders or the profile note: check the plan with Reorganize.",
            409
          );
        }
        const job = await readLayoutMoveJob(getContextKVStore());
        if (job && (job.phase === "move" || job.phase === "switch")) {
          return bad("busy", "A reorganization is in progress: wait for it to finish.", 409);
        }
        // A plan made before this change would revert it at its switch: it is dropped.
        if (job && job.phase === "ready") await cancelLayoutMove(deps);
        // LAY-04: the daily notes folder changes alone, nothing moves (new notes go there).
        await saveVaultLayout(v.layout);
        return ok({ saved: true, ...(await statusBody()) });
      }
      case "plan": {
        const current = await getVaultLayout();
        const next = requested(current, body.layout);
        const env = systemDirFromEnv();
        if (env !== null && next.systemDir !== env) {
          return bad(
            "env_override",
            "Your host's KEBAB_VAULT_SYSTEM_DIR variable decides the system folder: change it there."
          );
        }
        const job = await planLayoutMove(
          deps,
          {
            to: next,
            moveDaily: body.moveDaily === true,
            moveArticles: body.moveArticles === true,
          },
          { budgetMs: STEP_BUDGET_MS }
        );
        return ok({ job });
      }
      case "undo-plan": {
        const env = systemDirFromEnv();
        const last = await readLastLayoutMove(getContextKVStore());
        if (env !== null && last && last.from.systemDir !== env) {
          return bad(
            "env_override",
            "Your host's KEBAB_VAULT_SYSTEM_DIR variable decides the system folder: change it there."
          );
        }
        return ok({ job: await planLayoutRollback(deps, { budgetMs: STEP_BUDGET_MS }) });
      }
      case "start":
        return ok({
          job: await startLayoutMove(deps, {
            budgetMs: STEP_BUDGET_MS,
            confirmExposures: body.confirmExposures === true,
          }),
        });
      case "skip-failed":
        return ok({ job: await skipFailedLayoutMoves(deps) });
      case "keep-other":
        // The other layout's folders found in the storage become ordinary notes.
        await releaseOtherLayout();
        return ok(await statusBody());
      case "step":
        return ok({ job: await stepLayoutMove(deps, { budgetMs: STEP_BUDGET_MS }) });
      case "cancel":
        return ok({ job: await cancelLayoutMove(deps) });
      case "close":
        await clearFinishedLayoutMove(deps);
        return ok(await statusBody());
      default:
        return bad("invalid_action", "Unknown action.");
    }
  } catch (err) {
    if (err instanceof LayoutMoveError) {
      return bad(err.code, err.message, err.code === "busy" ? 409 : 400, {
        ...(err.issues.length ? { issues: err.issues } : {}),
      });
    }
    if (err instanceof MoveSetConflictError) {
      return bad("conflict", err.message, 409, {
        paths: err.paths.slice(0, 50),
        job: await readLayoutMoveJob(getContextKVStore()),
      });
    }
    return errorResponse(err, { status: 502, route: "admin/vault/layout" });
  }
}

export const GET = composeRequestPipeline(
  [rehydrateStep, authStep("admin"), hydrateCredentialsStep],
  getHandler
);
export const POST = composeRequestPipeline(
  [rehydrateStep, browserSessionStep, authStep("admin"), hydrateCredentialsStep],
  postHandler
);
