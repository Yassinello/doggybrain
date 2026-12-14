/**
 * TRU-04 — POST /api/approvals/<id>: record the user's decision on a pending
 * outgoing action (approve = unlock it once, reject = delete it).
 *
 * Admin auth + Origin CSRF check. Audit 2026-11 (A2): only the dashboard
 * cookie session of a same-origin browser request is accepted — never an
 * Authorization header — so an AI client holding the admin key cannot
 * approve its own sends (browserSessionStep). The body must also carry the
 * link signature: the decision is bound to the exact preview id and tenant
 * the server signed, so a guessed or swapped id is refused even for an
 * authenticated admin.
 *
 * AGT-05: a session whose key belongs to an `assist` device (a degraded
 * setup: the admin key was given to an unattended agent) cannot decide
 * anything — the agent would be approving its own actions.
 *
 * MCP-01 (docs/specs/mcp-first-cdc.md §3.2, path 2): a confirmation request
 * id (`cfm_…`) takes the same pipeline — browser session, admin, link
 * signature, never an Asks first key — and applies exactly the checked
 * items whose digest the page showed.
 *
 * Settings changes proposed by `kebab_config` are applied right here on
 * approve (the stored change, re-validated now, once); see
 * src/core/config-proposals.ts. Lot M4 (PAR-02): approving a new AI client
 * answers its key in `client.token`, to this browser session only, once
 * (`Cache-Control: no-store`); it is stored nowhere else. Every other tool's preview is only
 * unlocked, as before, and executed by the tool's next call.
 */
import { NextResponse } from "next/server";
import {
  authStep,
  browserSessionStep,
  composeRequestPipeline,
  rehydrateStep,
  type PipelineContext,
} from "@/core/pipeline";
import { decide, isApprovalId, verifyApprovalSignature } from "@/core/approvals";
import { runWithTenant } from "@/core/request-context";
import { decideConfigProposal, isConfigProposal } from "@/core/config-proposals";
import { assistSessionRefusal } from "@/core/admin-token-use";
import {
  decideConfirmation,
  isConfirmationId,
  verifyConfirmationSignature,
} from "@/core/confirmations";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * MCP-01 path 2: the owner's decision on a confirmation request (cfm_…).
 * Body: { decision: "confirm" | "decline", sig, tenant, digest, selected:
 * [item indexes] }. The digest is the one the page showed; a request that
 * changed since is refused (nothing applied).
 */
async function confirmationHandler(ctx: PipelineContext, id: string): Promise<Response> {
  let body: {
    decision?: unknown;
    sig?: unknown;
    tenant?: unknown;
    digest?: unknown;
    selected?: unknown;
  };
  try {
    body = (await ctx.request.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }
  const decision = body.decision;
  if (decision !== "confirm" && decision !== "decline") {
    return NextResponse.json({ ok: false, error: "invalid_decision" }, { status: 400 });
  }
  const tenant = typeof body.tenant === "string" && body.tenant ? body.tenant : null;
  const sig = typeof body.sig === "string" ? body.sig : null;
  if (!(await verifyConfirmationSignature(id, tenant, sig))) {
    return NextResponse.json({ ok: false, error: "bad_signature" }, { status: 403 });
  }
  const selected = Array.isArray(body.selected)
    ? body.selected.filter((i): i is number => typeof i === "number" && Number.isInteger(i))
    : [];
  const digest = typeof body.digest === "string" ? body.digest : "";
  const run = async (): Promise<Response> => {
    const r = await decideConfirmation(id, { decision, selected, digest, via: "link" });
    if (!r.ok) {
      return NextResponse.json(
        { ok: false, error: r.error, message: r.message },
        { status: r.error === "not_found" ? 404 : 409 }
      );
    }
    return NextResponse.json({
      ok: true,
      status: r.request.status,
      results: (r.request.results ?? []).map((x) => ({
        item: x.index + 1,
        title: x.title,
        outcome: x.outcome,
        message: x.message,
      })),
    });
  };
  return tenant ? runWithTenant(tenant, run) : run();
}

async function postHandler(ctx: PipelineContext): Promise<Response> {
  const { id } = await (ctx.routeParams as RouteContext).params;
  if (isConfirmationId(id)) {
    // AGT-05: never from a session whose key belongs to an Asks first device.
    const refusal = await assistSessionRefusal(ctx.request);
    if (refusal) return refusal;
    return confirmationHandler(ctx, id);
  }
  if (!isApprovalId(id)) {
    return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
  }
  const refusal = await assistSessionRefusal(ctx.request);
  if (refusal) return refusal;

  let body: { decision?: unknown; sig?: unknown; tenant?: unknown };
  try {
    body = (await ctx.request.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }
  const decision = body.decision;
  if (decision !== "approve" && decision !== "reject") {
    return NextResponse.json({ ok: false, error: "invalid_decision" }, { status: 400 });
  }
  const tenant = typeof body.tenant === "string" && body.tenant ? body.tenant : null;
  const sig = typeof body.sig === "string" ? body.sig : null;
  if (!(await verifyApprovalSignature(id, tenant, sig))) {
    return NextResponse.json({ ok: false, error: "bad_signature" }, { status: 403 });
  }

  const run = async (): Promise<Response> => {
    if (await isConfigProposal(id)) {
      const r = await decideConfigProposal(id, decision);
      if (r.ok && r.created) {
        // PAR-02 (CLT-02): the new client's key, to this browser session
        // only, once: it is stored nowhere (the client entry keeps its hash)
        // and never reaches the AI client, the outcome or the Activity.
        return NextResponse.json(
          {
            ok: true,
            status: r.status,
            message: r.message,
            client: {
              token: r.created.token,
              client_id: r.created.tokenId,
              label: r.created.label,
              profile_id: r.created.profileId,
            },
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }
      if (r.ok) return NextResponse.json({ ok: true, status: r.status, message: r.message });
      const status = r.error === "not_found" ? 404 : r.error === "apply_failed" ? 422 : 409;
      return NextResponse.json(
        { ok: false, error: r.error, ...(r.message ? { message: r.message } : {}) },
        { status }
      );
    }
    const result = await decide(id, decision);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.reason },
        { status: result.reason === "not_found" ? 404 : 409 }
      );
    }
    return NextResponse.json({
      ok: true,
      status: decision === "approve" ? "approved" : "rejected",
    });
  };
  return tenant ? runWithTenant(tenant, run) : run();
}

export const POST = composeRequestPipeline(
  [rehydrateStep, browserSessionStep, authStep("admin")],
  postHandler
);
