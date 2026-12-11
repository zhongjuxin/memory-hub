import { createHash, randomUUID } from "node:crypto";
import { assertSchedulerPlanGrantCurrent, schedulerModelCall, SchedulerPlanError, type SchedulerCallReceipt } from "../core/state/scheduler-plan-store.js";
import { z } from "zod";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import type { ProxyTurnTrustedActor } from "./proxy-turn-handlers.js";

/** A separate grant namespace; it never authorizes automatic team-interaction capture. */
export interface KnowledgeWorkerGrant {
  version: 1;
  grantId: string;
  actorId: string;
  instanceId: string;
  teamId: string;
  assetId: string;
  actions: ["write"];
  epoch: number;
  authEpoch: number;
  operationId: string;
  sourceVersion: string;
  source: "knowledge";
}
interface GrantDeps {
  /** Set only by server after real configured service-credential verification. */
  requestTrustedService?: boolean;
  requestTrustedActor?: ProxyTurnTrustedActor;
  getMetadataService?: (instanceId: string) => Promise<MetadataService>;
}
const schema = z.object({
  team_id: z.string().trim().min(1).max(200),
  asset_id: z.string().trim().min(1).max(300),
  operation_id: z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/),
  source: z.literal("knowledge"),
  source_version: z.string().regex(/^(0|[1-9]\d{0,14})$/),
}).strict();
const modelCallSchema=z.discriminatedUnion("action",[
  z.object({action:z.literal("claim"),attempt_id:z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),model:z.string().min(1).max(128),
    input_tokens:z.number().int().positive(),max_output_tokens:z.number().int().positive(),request_sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
  z.object({action:z.literal("complete"),attempt_id:z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),claim_id:z.string().uuid(),outcome:z.enum(["received","failed","unknown"])}).strict(),
]);
const verifySchema = schema.omit({ source: true }).extend({ grant_id: z.string().uuid(), operation_id: schema.shape.operation_id.optional(), model_call:modelCallSchema.optional() }).strict();
class GrantError extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason); }
}
type Handler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;

/** B mounts this extra route behind its original-key trusted actor parser. */
export function makeWorkerGrantRouteTable(): Record<string, Handler> {
  return { "/v3/worker/grant/create": async (body, auth, requestId, rawDeps) => {
    try {
      const deps = rawDeps as GrantDeps;
      const actor = deps.requestTrustedActor;
      if (!actor?.userId || !Number.isSafeInteger(actor.authEpoch) || actor.authEpoch < 1 || typeof actor.revalidate !== "function") {
        throw new GrantError(401, "TRUSTED_USER_AUTH_REQUIRED");
      }
      // Explicitly reject identity/epoch fields rather than ignoring a spoofed selector.
      const input = schema.parse(body);
      if (!deps.getMetadataService) throw new GrantError(503, "WORKER_GRANT_AUTHORITY_UNAVAILABLE");
      const meta = await deps.getMetadataService(auth.serviceId);
      const authority = meta.getWorkerFenceAuthority();
      if (!authority?.db || typeof authority.assertCurrent !== "function") throw new GrantError(503, "WORKER_GRANT_AUTHORITY_UNAVAILABLE");
      const current = await actor.revalidate();
      if (current.userId !== actor.userId) throw new GrantError(403, "SUBJECT_MISMATCH");
      if (current.authEpoch !== actor.authEpoch) throw new GrantError(409, "AUTH_EPOCH_STALE");
      const db = authority.db;
      // This metadata transaction checks the exact target asset, not the proxy's
      // chat_memory closure. No agent/session/capture policy is inferred here.
      db.exec("BEGIN IMMEDIATE");
      let grant: KnowledgeWorkerGrant;
      try {
        authority.assertCurrent({ actorId: actor.userId, teamId: input.team_id,
          assetIds: [input.asset_id], actions: ["write"], authEpoch: actor.authEpoch,
          operationId: input.operation_id, requireCapture: false });
        const asset = db.prepare("SELECT asset_type FROM meta_assets WHERE asset_id=?").get(input.asset_id);
        if (!asset || !["llm_wiki", "code_graph"].includes(String(asset.asset_type))) throw new GrantError(403, "KNOWLEDGE_ASSET_REQUIRED");
        const operationKey = `knowledge-worker-grant-operation:${createHash("sha256").update(JSON.stringify([
          auth.serviceId, actor.userId, input.team_id, input.operation_id,
        ])).digest("hex")}`;
        const existing = db.prepare("SELECT response_json FROM f2_operation_receipts WHERE operation_id=?").get(operationKey) as { response_json: string } | undefined;
        if (existing) {
          grant = JSON.parse(existing.response_json) as KnowledgeWorkerGrant;
          if (grant.assetId !== input.asset_id || grant.sourceVersion !== input.source_version || grant.source !== "knowledge") throw new GrantError(409, "IDEMPOTENCY_CONFLICT");
          if (grant.epoch !== actor.authEpoch) throw new GrantError(409, "AUTH_EPOCH_STALE");
          const saved = db.prepare("SELECT response_json FROM f2_operation_receipts WHERE operation_id=?").get(`knowledge-worker-grant:${grant.grantId}`) as { response_json: string } | undefined;
          if (saved?.response_json !== existing.response_json) throw new GrantError(503, "WORKER_GRANT_NOT_DURABLE");
        } else {
          grant = { version: 1, grantId: randomUUID(), actorId: actor.userId, instanceId: auth.serviceId,
            teamId: input.team_id, assetId: input.asset_id, actions: ["write"], epoch: actor.authEpoch,
            authEpoch: actor.authEpoch, operationId: input.operation_id, sourceVersion: input.source_version, source: "knowledge" };
          const json = JSON.stringify(grant);
          const put = db.prepare("INSERT INTO f2_operation_receipts(operation_id,response_json,created_at) VALUES(?,?,?)");
          const now = new Date().toISOString();
          // Same storage primitive as MetadataService.putOperationReceipt, synchronous
          // because yielding inside the authority transaction would break its fence.
          put.run(`knowledge-worker-grant:${grant.grantId}`, json, now);
          put.run(operationKey, json, now);
        }
        authority.assertCurrent({ actorId: actor.userId, teamId: input.team_id,
          assetIds: [input.asset_id], actions: ["write"], authEpoch: actor.authEpoch,
          operationId: input.operation_id, requireCapture: false });
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      return { code: 0, message: "ok", request_id: requestId, data: { grant_id: grant.grantId, context: grant } };
    } catch (error) {
      let status = 503, reason = "WORKER_GRANT_UNAVAILABLE";
      if (error instanceof GrantError || error instanceof SchedulerPlanError) { status = error.status; reason = error.reason; }
      else if (error instanceof z.ZodError) { status = 400; reason = "INVALID_WORKER_GRANT_REQUEST"; }
      else {
        const code = (error as { code?: string } | null)?.code;
        if (code === "AUTH_EPOCH_STALE" || (error instanceof Error && error.message === "AUTH_EPOCH_STALE")) { status = 409; reason = "AUTH_EPOCH_STALE"; }
        else if (code === "permission_denied" || (error instanceof Error && ["TEAM_AUTH_REVOKED", "AGENT_AUTH_REVOKED", "ASSET_AUTH_REVOKED"].includes(error.message))) { status = 403; reason = "WORKER_GRANT_FORBIDDEN"; }
      }
      return { code: status, message: reason, request_id: requestId, data: { reason } };
    }
  }, "/v3/worker/grant/verify": async (body, auth, requestId, rawDeps) => {
    try {
      const deps = rawDeps as GrantDeps;
      if (deps.requestTrustedService !== true) throw new GrantError(401, "TRUSTED_SERVICE_AUTH_REQUIRED");
      const input = verifySchema.parse(body);
      if (!deps.getMetadataService) throw new GrantError(503, "WORKER_GRANT_AUTHORITY_UNAVAILABLE");
      const meta = await deps.getMetadataService(auth.serviceId);
      const authority = meta.getWorkerFenceAuthority();
      const db = authority.db;
      db.exec("BEGIN IMMEDIATE");
      let grant: KnowledgeWorkerGrant;
      let modelCall: SchedulerCallReceipt | undefined;
      try {
        const saved = db.prepare("SELECT response_json FROM f2_operation_receipts WHERE operation_id=?")
          .get(`knowledge-worker-grant:${input.grant_id}`) as { response_json: string } | undefined;
        if (!saved) throw new GrantError(403, "WORKER_GRANT_NOT_FOUND");
        grant = JSON.parse(saved.response_json) as KnowledgeWorkerGrant;
        if (grant.version !== 1 || grant.grantId !== input.grant_id || grant.instanceId !== auth.serviceId ||
          grant.teamId !== input.team_id || grant.assetId !== input.asset_id || !grant.operationId ||
          (input.operation_id !== undefined && grant.operationId !== input.operation_id) ||
          grant.sourceVersion !== input.source_version || grant.source !== "knowledge" || !grant.actorId ||
          grant.authEpoch !== grant.epoch || !Number.isSafeInteger(grant.epoch) ||
          !Array.isArray(grant.actions) || grant.actions.length !== 1 || grant.actions[0] !== "write") {
          throw new GrantError(403, "WORKER_GRANT_SCOPE_MISMATCH");
        }
        assertSchedulerPlanGrantCurrent(meta,grant);
        authority.assertCurrent({ actorId: grant.actorId, teamId: grant.teamId, assetIds: [grant.assetId],
          actions: ["write"], authEpoch: grant.epoch, operationId: grant.operationId, requireCapture: false });
        if(input.model_call) modelCall=schedulerModelCall(meta,grant,input.model_call);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      return { code: 0, message: "ok", request_id: requestId, data: { valid: true, grant_id: grant.grantId, context: grant, ...(modelCall?{model_call:modelCall}:{}) } };
    } catch (error) {
      let status = 503, reason = "WORKER_GRANT_UNAVAILABLE";
      if (error instanceof GrantError || error instanceof SchedulerPlanError) { status = error.status; reason = error.reason; }
      else if (error instanceof z.ZodError) { status = 400; reason = "INVALID_WORKER_GRANT_REQUEST"; }
      else {
        const code = (error as { code?: string } | null)?.code;
        if (code === "AUTH_EPOCH_STALE") { status = 409; reason = "AUTH_EPOCH_STALE"; }
        else if (code === "permission_denied") { status = 403; reason = "WORKER_GRANT_FORBIDDEN"; }
      }
      return { code: status, message: reason, request_id: requestId, data: { reason } };
    }
  } };
}
