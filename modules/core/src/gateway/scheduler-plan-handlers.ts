import { z } from "zod";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { SchedulerPlanError, SchedulerPlanStore, type SchedulerPlanActor } from "../core/state/scheduler-plan-store.js";

export interface SchedulerPlanRouteDeps {
  /** Captured only after real original user-key verification; never a body/header identity assertion. */
  requestSchedulerPlanActor?: SchedulerPlanActor;
  /** Must be the server's real serviceAuth===true result, never inferred from serviceId. */
  requestTrustedService?: boolean;
  getMetadataService?: (instanceId: string) => Promise<MetadataService>;
}
const teamId = z.string().trim().min(1).max(200);
const assetId = z.string().trim().min(1).max(300);
const operationId = z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/);
const executionLimitsSchema = z.object({
  max_runs:z.number().int().min(1).max(10000),
  max_model_calls_total:z.number().int().min(1).max(100000),
  max_model_calls_per_run:z.number().int().min(1).max(1000),
  max_input_tokens_per_call:z.number().int().min(1).max(1000000),
  max_output_tokens_per_call:z.number().int().min(1).max(100000),
  allowed_models:z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/)).min(1).max(32).refine(a=>new Set(a).size===a.length),
}).strict();
export const schedulerPlanCreateSchema = z.object({
  purpose:z.enum(["raw_refresh","refresh_ingest"]).optional(),
  expected_asset_version:z.number().int().positive().optional(),
  execution_limits:executionLimitsSchema.optional(),
  team_id: teamId, asset_id: assetId, operation_id: operationId,
  source: z.literal("knowledge"), actions: z.tuple([z.literal("write")]),
  consent_scope: z.literal("team_knowledge_autosync"),
  // Future check occurs only on first create; exact retries preserve the original receipt even after expiry.
  expires_at: z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))),
  interval_ms: z.number().int().positive().max(2_592_000_000),
  source_attributes: z.object({ kind: z.enum(["wiki", "code-graph"]), resource_id: assetId }).strict(),
}).strict();
export const schedulerPlanScopeSchema = z.object({ plan_id: z.string().uuid(), team_id: teamId, asset_id: assetId }).strict();
export const schedulerPlanIssueSchema = schedulerPlanScopeSchema.extend({ source: z.literal("knowledge"),
  source_version: z.string().regex(/^(0|[1-9]\d{0,14})$/), operation_id: operationId }).strict();
export const schedulerPlanInspectSchema=schedulerPlanScopeSchema.extend({action:z.literal("inspect"),source:z.literal("knowledge")}).strict();
type Handler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;

/** Four POST hooks. 6f owns server/v2-router registration and trusted closures. */
export function makeSchedulerPlanRouteTable(): Record<string, Handler> {
  return Object.fromEntries((["create", "revoke", "get", "issue"] as const).map(action => [
    `/v3/worker/schedule/${action}`, async (body: unknown, auth: V2AuthContext, requestId: string, rawDeps: unknown): Promise<ApiResponseEnvelope> => {
      try {
        const deps = rawDeps as SchedulerPlanRouteDeps;
        const actor = deps.requestSchedulerPlanActor;
        if (action === "issue") {
          if (deps.requestTrustedService !== true) throw new SchedulerPlanError(401, "TRUSTED_SERVICE_AUTH_REQUIRED");
        } else {
          if (!actor?.userId || !actor.keyId || !Number.isSafeInteger(actor.authEpoch) || actor.authEpoch < 1 || typeof actor.revalidate !== "function") {
            throw new SchedulerPlanError(401, "TRUSTED_USER_KEY_AUTH_REQUIRED");
          }
          const current = await actor.revalidate();
          if (current.userId !== actor.userId) throw new SchedulerPlanError(403, "SUBJECT_MISMATCH");
          if (current.authEpoch !== actor.authEpoch) throw new SchedulerPlanError(409, "AUTH_EPOCH_STALE");
        }
        // Parse before opening storage. Unknown actor/key/epoch/owner/raw-secret properties are always errors.
        const inspection=action==="issue" && body!==null && typeof body==='object' && !Array.isArray(body) && (body as Record<string,unknown>).action==='inspect';
        const input = action === "create" ? schedulerPlanCreateSchema.parse(body)
          : inspection ? schedulerPlanInspectSchema.parse(body)
          : action === "issue" ? schedulerPlanIssueSchema.parse(body) : schedulerPlanScopeSchema.parse(body);
        if (!deps.getMetadataService) throw new SchedulerPlanError(503, "SCHEDULER_PLAN_AUTHORITY_UNAVAILABLE");
        const store = new SchedulerPlanStore(await deps.getMetadataService(auth.serviceId), auth.serviceId);
        let data: unknown;
        if (action === "create") data = { plan: store.create(actor!, schedulerPlanCreateSchema.parse(input)) };
        else if (inspection) {
          const selected=schedulerPlanInspectSchema.parse(input);
          data={inspection:store.inspect({plan_id:selected.plan_id,team_id:selected.team_id,asset_id:selected.asset_id})};
        }
        else if (action === "issue") {
          const grant = store.issue(schedulerPlanIssueSchema.parse(input));
          data = { grant_id: grant.grantId, context: grant };
        } else data = { plan: store[action](actor!, schedulerPlanScopeSchema.parse(input)) };
        return { code: 0, message: "ok", request_id: requestId, data };
      } catch (error) {
        let status = 503, reason = "SCHEDULER_PLAN_UNAVAILABLE";
        if (error instanceof SchedulerPlanError) { status = error.status; reason = error.reason; }
        else if (error instanceof z.ZodError) { status = 400; reason = "INVALID_SCHEDULER_PLAN_REQUEST"; }
        else {
          const code = (error as { code?: string } | null)?.code;
          if (code === "AUTH_EPOCH_STALE") { status = 409; reason = "AUTH_EPOCH_STALE"; }
          else if (code === "permission_denied") { status = 403; reason = "SCHEDULER_PLAN_FORBIDDEN"; }
          else if (code === "governance_backend_unsupported") { status = 501; reason = "SCHEDULER_PLAN_BACKEND_UNSUPPORTED"; }
        }
        return { code: status, message: reason, request_id: requestId, data: { reason } };
      }
    },
  ]));
}
