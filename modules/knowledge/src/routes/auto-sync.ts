/** Explicit opt-in schedule management. Service auth alone never grants user authority. */
import { Hono } from "hono";
import type { AutoSyncScheduler, AutoSyncConfig } from "../store/auto-sync-scheduler.js";
import type { AutoSyncPlanStore, AutoSyncPlan } from "../store/auto-sync-plans.js";
import { wrapOk, wrapError, isValidIdSegment } from "../api-helpers.js";
import { CoreAclClient, CoreAclError } from "../middleware/core-acl.js";

export interface AutoSyncRouteDeps {
  scheduler: AutoSyncScheduler;
  config: AutoSyncConfig;
  plans: AutoSyncPlanStore;
}
export function createAutoSyncRoutes(deps: AutoSyncRouteDeps) {
  const app = new Hono();
  const { scheduler, config, plans } = deps;
  // Global state is operator-only; no unscoped user-triggered full scan.
  app.get("/auto-sync/status", (c) => c.json(wrapOk({ ...scheduler.getStatus(), config })));
  for (const action of ["create", "get", "revoke", "trigger"] as const) {
    app.post(`/auto-sync/${action}`, async (c) => {
      try {
        const serviceId = c.req.header("x-tdai-service-id");
        if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "service selector required"), 400);
        const body = await c.req.json<Record<string, unknown>>();
        if (!body || typeof body !== "object" || Array.isArray(body)) return c.json(wrapError(400, "object required"), 400);
        const allowed = action === "create"
          ? ["team_id", "asset_id", "operation_id", "source", "actions", "consent_scope", "expires_at", "interval_ms", "source_attributes", "purpose", "expected_asset_version", "execution_limits"]
          : ["plan_id", "team_id", "asset_id"];
        if (Object.keys(body).some(k => !allowed.includes(k)) || !isValidIdSegment(body.team_id) || !isValidIdSegment(body.asset_id)) {
          return c.json(wrapError(400, "exact plan scope required"), 400);
        }
        const client = new CoreAclClient(process.env.KNOWLEDGE_CORE_ACL_URL?.trim() ?? "", serviceId, c.req.header("x-tdai-user-key") ?? "");
        const actor = await client.actor();
        await client.team(actor, body.team_id);
        const member = await client.post<{ role: string }>("team-member/get", { team_id: body.team_id, user_id: actor.user_id });
        if (member.role !== "admin") return c.json(wrapError(403, "current team admin required"), 403);
        const remote = await client.post<{ plan: AutoSyncPlan }>(`schedule/${action === "trigger" ? "get" : action}`, body, true);
        const p = remote.plan;
        if (!p || p.instance_id !== serviceId || p.team_id !== body.team_id || p.asset_id !== body.asset_id ||
            (action !== "create" && p.plan_id !== body.plan_id)) return c.json(wrapError(503, "authoritative plan scope mismatch"), 503);
        const after = await client.actor();
        if (after.auth_epoch !== actor.auth_epoch) return c.json(wrapError(403, "AUTH_EPOCH_STALE"), 403);
        if (action === "revoke" || p.revoked_at || Date.parse(p.expires_at) <= Date.now()) plans.disable(p.plan_id);
        else plans.register(p);
        if (action === "trigger" && (p.revoked_at || Date.parse(p.expires_at) <= Date.now())) return c.json(wrapError(403, "active plan required"), 403);
        if (action === "trigger") {
          if (!config.enabled) return c.json(wrapOk({ plan: p, triggered: false, reason: "scheduler disabled" }));
          scheduler.triggerScan({ serviceId, teamId: p.team_id, assetId: p.asset_id });
        }
        return c.json(wrapOk({ plan: p, ...(action === "trigger" ? { triggered: true } : {}) }));
      } catch (error) {
        if (error instanceof CoreAclError) return c.json(wrapError(error.status, error.message), error.status);
        if (error instanceof SyntaxError) return c.json(wrapError(400, "invalid JSON"), 400);
        return c.json(wrapError(503, "schedule authority unavailable"), 503);
      }
    });
  }
  return app;
}
