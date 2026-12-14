/**
 * /api/admin/rules — lot M2 (docs/specs/mcp-first-cdc.md §5, PRM-06):
 * About you → Permanent rules.
 *
 * GET    → `{ ok, rules, profiles: [{ id, name }], limits }`.
 * POST   → `{ text, scope }`: adds a rule written by the owner
 *          (`confirmedVia: "dashboard"`); answers as GET.
 *          `{ repair: true }`: keeps the rules that still validate when
 *          the stored value is damaged (GET says so with `warning`).
 * PATCH  → `{ id, text?, active?, scope? }`: rewords, turns on or off,
 *          changes who it applies to; answers as GET.
 * DELETE → `?id=rul_…`: removes it; answers as GET.
 *
 * Admin only; every write is a browser-session request (no app key). The
 * same checks as the MCP tools: one line, ≤ 200 characters, no link,
 * markup or invisible character, 10 active rules and 1 200 characters per
 * effective scope (a refusal names what to remove). Per tenant.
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
import {
  DAMAGED_WARNING,
  DASHBOARD_AUTHOR,
  MAX_ACTIVE_RULES_PER_SCOPE,
  MAX_RULE_CHARS,
  RULES_BLOCK_MAX_CHARS,
  RuleError,
  addRule,
  readPermanentRules,
  removeRule,
  repairPermanentRules,
  updateRule,
  validateRuleScope,
} from "@/core/permanent-rules";

const NO_STORE = { "Cache-Control": "no-store" };

function refused(err: RuleError): Response {
  return Response.json(
    { ok: false, error: err.code, message: err.message },
    {
      status: err.code === "not_found" ? 404 : err.code === "conflict" ? 409 : 400,
      headers: NO_STORE,
    }
  );
}

async function profileList(): Promise<{ id: string; name: string }[]> {
  const { listBrainProfiles } = await import("@/core/brain-profiles");
  return (await listBrainProfiles()).map((p) => ({ id: p.id, name: p.name }));
}

async function state(): Promise<Response> {
  const [{ rules, damaged }, profiles] = await Promise.all([readPermanentRules(), profileList()]);
  return Response.json(
    {
      ok: true,
      rules,
      profiles,
      // Lot M2 review (finding 7): writes are refused until the owner repairs.
      ...(damaged ? { warning: DAMAGED_WARNING, damaged: true } : {}),
      limits: {
        maxChars: MAX_RULE_CHARS,
        maxActive: MAX_ACTIVE_RULES_PER_SCOPE,
        blockChars: RULES_BLOCK_MAX_CHARS,
      },
    },
    { headers: NO_STORE }
  );
}

async function body(ctx: PipelineContext): Promise<Record<string, unknown> | null> {
  try {
    const v = (await ctx.request.json()) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const badBody = () =>
  Response.json(
    { ok: false, error: "invalid_json", message: "The request body is a JSON object." },
    { status: 400, headers: NO_STORE }
  );

/** A scope naming profiles must name existing ones. */
async function checkScope(raw: unknown): Promise<void> {
  const scope = validateRuleScope(raw);
  if (scope === "all") return;
  const known = new Set((await profileList()).map((p) => p.id));
  const unknown = scope.profiles.filter((p) => !known.has(p));
  if (unknown.length)
    throw new RuleError(`Unknown profile: ${unknown.join(", ")}.`, "invalid_scope");
}

async function run(fn: () => Promise<unknown>): Promise<Response> {
  try {
    await fn();
    return await state();
  } catch (err) {
    if (err instanceof RuleError) return refused(err);
    return errorResponse(err, { status: 500, route: "admin/rules" });
  }
}

async function getHandler(): Promise<Response> {
  try {
    return await state();
  } catch (err) {
    return errorResponse(err, { status: 500, route: "admin/rules" });
  }
}

async function postHandler(ctx: PipelineContext): Promise<Response> {
  const b = await body(ctx);
  if (!b) return badBody();
  // The owner's explicit repair of a damaged store: keep the valid rules.
  if (b.repair === true) return run(() => repairPermanentRules());
  return run(async () => {
    await checkScope(b.scope ?? "all");
    await addRule(
      { text: b.text, scope: b.scope ?? "all" },
      { author: DASHBOARD_AUTHOR, confirmedVia: "dashboard" }
    );
  });
}

async function patchHandler(ctx: PipelineContext): Promise<Response> {
  const b = await body(ctx);
  if (!b || typeof b.id !== "string") return badBody();
  const id = b.id;
  return run(async () => {
    if (b.scope !== undefined) await checkScope(b.scope);
    await updateRule(
      id,
      {
        ...(b.text !== undefined ? { text: b.text } : {}),
        ...(b.active !== undefined ? { active: b.active } : {}),
        ...(b.scope !== undefined ? { scope: b.scope } : {}),
      },
      { author: DASHBOARD_AUTHOR, confirmedVia: "dashboard" }
    );
  });
}

async function deleteHandler(ctx: PipelineContext): Promise<Response> {
  const id = new URL(ctx.request.url).searchParams.get("id");
  if (!id) return badBody();
  return run(() => removeRule(id));
}

export const GET = composeRequestPipeline(
  [rehydrateStep, authStep("admin"), hydrateCredentialsStep],
  getHandler
);
const WRITE_STEPS = [rehydrateStep, browserSessionStep, authStep("admin"), hydrateCredentialsStep];
export const POST = composeRequestPipeline(WRITE_STEPS, postHandler);
export const PATCH = composeRequestPipeline(WRITE_STEPS, patchHandler);
export const DELETE = composeRequestPipeline(WRITE_STEPS, deleteHandler);
