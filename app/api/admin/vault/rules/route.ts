/**
 * /api/admin/vault/rules — vault spec lot D (RUL-01, RUL-05, RUL-06):
 * Memory → Rules.
 *
 * GET  → the instance's rules, the RUL-05 warnings, the modes, the layout.
 * POST → `{ rules }`: validates and saves (an empty list removes them),
 *        answers as GET.
 *        `{ action: "check", rules }`: validates a draft (a profile's or the
 *        instance's) and returns its warnings, saves nothing.
 *        `{ action: "test", path, rules?, profileId?, profileRules? }`: the
 *        tester — the deciding rule and what each change would get.
 *
 * Admin only; every POST is a browser-session request (no app key).
 * Profile rules are saved with the profile (PATCH /api/admin/profiles/:id).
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
import { VaultRulesError } from "@/core/vault-rules";
import { writeInstanceVaultRules } from "@/core/vault-rules-store";
import {
  checkVaultRules,
  RuleTestError,
  testVaultRulePath,
  vaultRulesStatus,
} from "@/connectors/vault/lib/rules-admin";

const NO_STORE = { "Cache-Control": "no-store" };

function invalid(message: string, index?: number | null): Response {
  return Response.json(
    { ok: false, error: "invalid", message, ...(index != null ? { index } : {}) },
    { status: 400, headers: NO_STORE }
  );
}

async function getHandler(): Promise<Response> {
  try {
    return Response.json({ ok: true, ...(await vaultRulesStatus()) }, { headers: NO_STORE });
  } catch (err) {
    return errorResponse(err, { status: 500, route: "admin/vault/rules" });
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
  if (!body || typeof body !== "object") return invalid("The request body is an object.");
  try {
    if (body.action === "test") {
      const result = await testVaultRulePath({
        path: body.path,
        rules: body.rules,
        profileId: body.profileId,
        profileRules: body.profileRules,
      });
      return Response.json({ ok: true, result }, { headers: NO_STORE });
    }
    if (body.action === "check") {
      return Response.json(
        { ok: true, ...(await checkVaultRules(body.rules)) },
        {
          headers: NO_STORE,
        }
      );
    }
    if (body.action !== undefined) return invalid('action is "test", "check" or absent.');
    await writeInstanceVaultRules(body.rules);
    return Response.json({ ok: true, ...(await vaultRulesStatus()) }, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof VaultRulesError) return invalid(err.message, err.index);
    if (err instanceof RuleTestError) return invalid(err.message);
    return errorResponse(err, { status: 500, route: "admin/vault/rules" });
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
