/**
 * /api/admin/vault/writes — vault spec lot A (WRT-01, WRT-06): Memory →
 * Storage → Writes.
 *
 * GET  → the two switches (`commitAuthor`: "client" | "owner",
 *        `protectUnread`), the storage in use, whether its GitHub repository
 *        is public, and the warning to show next to the switch.
 * POST → `{ commitAuthor?, protectUnread? }`: saves, answers as GET.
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
import { writeVaultWriteSettings, type CommitAuthorMode } from "@/core/vault-write-settings";
import { vaultWritesStatus } from "@/connectors/vault/lib/write-settings-admin";

const NO_STORE = { "Cache-Control": "no-store" };

async function getHandler(): Promise<Response> {
  try {
    return Response.json({ ok: true, ...(await vaultWritesStatus()) }, { headers: NO_STORE });
  } catch (err) {
    return errorResponse(err, { status: 500, route: "admin/vault/writes" });
  }
}

async function postHandler(ctx: PipelineContext): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await ctx.request.json()) as Record<string, unknown>;
  } catch {
    return Response.json(
      { ok: false, error: "invalid_json", message: "The request body is not JSON." },
      { status: 400, headers: NO_STORE }
    );
  }
  const next: { commitAuthor?: CommitAuthorMode; protectUnread?: boolean } = {};
  if (body.commitAuthor !== undefined) {
    if (body.commitAuthor !== "client" && body.commitAuthor !== "owner") {
      return Response.json(
        { ok: false, error: "invalid", message: 'commitAuthor is "client" or "owner".' },
        { status: 400, headers: NO_STORE }
      );
    }
    next.commitAuthor = body.commitAuthor;
  }
  if (body.protectUnread !== undefined) {
    if (typeof body.protectUnread !== "boolean") {
      return Response.json(
        { ok: false, error: "invalid", message: "protectUnread is true or false." },
        { status: 400, headers: NO_STORE }
      );
    }
    next.protectUnread = body.protectUnread;
  }
  try {
    await writeVaultWriteSettings(next);
    return Response.json({ ok: true, ...(await vaultWritesStatus()) }, { headers: NO_STORE });
  } catch (err) {
    return errorResponse(err, { status: 500, route: "admin/vault/writes" });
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
