/**
 * /v3/knowledge/* HTTP handlers — Knowledge entity CRUD.
 *
 * Pattern mirrors team/agent entity handlers in v2-router.ts:
 *   Zod safeParse → getEntityStore → store.method → successEnvelope/errorEnvelope
 *
 * 5 endpoints:
 *   POST /v3/knowledge/create — upsert knowledge metadata (idempotent)
 *   POST /v3/knowledge/get    — get single knowledge by id
 *   POST /v3/knowledge/update — partial update (name, summary, etc.)
 *   POST /v3/knowledge/delete — batch delete
 *   POST /v3/knowledge/list   — list by team_id (with optional type filter)
 *
 * No binding endpoints — binding is TODO (see design doc 04-kernel-knowledge-api.md §5).
 *
 * Registered as extraRouteTable (same as /v3/skill/*), bypasses V3
 * strict-isolation triad check since knowledge is management-plane.
 */

import { z, ZodError } from "zod";
import { assertSchedulerPlanGrantCurrent, assertSchedulerPublicationReady, SchedulerPlanError } from "../core/state/scheduler-plan-store.js";

import { errorEnvelope, successEnvelope } from "./v2-router.js";
import {
  knowledgeCreateRequestSchema,
  knowledgeGetRequestSchema,
  knowledgeUpdateRequestSchema,
  knowledgeBatchDeleteRequestSchema,
  knowledgeListRequestSchema,
} from "./knowledge-schemas.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";
import type { KnowledgeEntity, KnowledgePublicationInput, KnowledgePublicationResult, KnowledgeListResult, BatchDeleteResult } from "../core/store/types.js";

function formatZodErr(err: ZodError): string {
  return err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

// ── EntityStore access (same pattern as v2-router.ts) ──

type EntityStore = {
  publishKnowledge?(input: KnowledgePublicationInput): KnowledgePublicationResult | Promise<KnowledgePublicationResult>;
  createKnowledge?(input: Omit<KnowledgeEntity, "created_at" | "updated_at">): KnowledgeEntity | Promise<KnowledgeEntity>;
  getKnowledge?(knowledgeId: string): KnowledgeEntity | null | Promise<KnowledgeEntity | null>;
  updateKnowledge?(knowledgeId: string, patch: Partial<Pick<KnowledgeEntity, "name" | "summary" | "service_url" | "repo_url" | "branch">>): KnowledgeEntity | null | Promise<KnowledgeEntity | null>;
  deleteKnowledge?(knowledgeIds: string[], teamId?: string): BatchDeleteResult | Promise<BatchDeleteResult>;
  listKnowledge?(input: { team_id: string; type?: "wiki" | "code-graph"; knowledge_ids?: string[]; limit?: number; offset?: number }): KnowledgeListResult | Promise<KnowledgeListResult>;
};

function getEntityStore(deps: unknown): EntityStore | undefined {
  const d = deps as { getStore?: () => unknown };
  return d?.getStore?.() as EntityStore | undefined;
}

function missingEntityStore(requestId: string): ApiResponseEnvelope {
  return errorEnvelope(503, "Entity metadata store not available", requestId);
}

// ── Handlers ──

async function handleKnowledgeCreate(
  body: unknown, _auth: V2AuthContext, requestId: string, deps: unknown,
): Promise<ApiResponseEnvelope> {
  const parsed = knowledgeCreateRequestSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  const store = getEntityStore(deps);
  if (!store?.createKnowledge) return missingEntityStore(requestId);
  try { return successEnvelope<KnowledgeEntity>(await store.createKnowledge({ ...parsed.data, summary: parsed.data.summary ?? null, user_id: parsed.data.user_id ?? null }), requestId); }
  catch (err) { if (err instanceof Error && err.message === 'PUBLICATION_FENCED_WRITE_REQUIRED') return errorEnvelope(409, err.message, requestId); throw err; }
}

const publicationSchema = knowledgeCreateRequestSchema.extend({
  source_service_id: z.string().min(1).max(128),
  source_version: z.string().regex(/^(0|[1-9]\d{0,14})$/),
  callback_event_id: z.string().regex(/^[a-f0-9]{64}$/),
  publication_status: z.enum(['ready', 'failed']),
  grant_id: z.string().uuid(),
});
async function handleKnowledgePublish(body: unknown, auth: V2AuthContext, requestId: string, deps: unknown): Promise<ApiResponseEnvelope> {
  // Only the HTTP gateway may establish this flag after its mandatory configured
  // service-token check. A durable user grant is not service authentication.
  if ((deps as { requestTrustedService?: boolean } | undefined)?.requestTrustedService !== true) {
    return errorEnvelope(403, 'PUBLICATION_TRUSTED_SERVICE_REQUIRED', requestId);
  }
  const parsed = publicationSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  if (parsed.data.source_service_id !== auth.serviceId) return errorEnvelope(403, 'PUBLICATION_SERVICE_SCOPE_MISMATCH', requestId);
  const store = getEntityStore(deps);
  // Unsupported backends fail closed; never degrade to non-atomic create.
  if (!store?.publishKnowledge) return errorEnvelope(503, 'ATOMIC_PUBLICATION_UNAVAILABLE', requestId);
  const { source_service_id, source_version, callback_event_id, publication_status, grant_id, ...entity } = parsed.data;
  const metadata = deps as { getMetadataService?: (instanceId: string) => Promise<import('../metadata/service/metadata-service.js').MetadataService> };
  if (!metadata.getMetadataService) return errorEnvelope(503, 'PUBLICATION_AUTHORITY_UNAVAILABLE', requestId);
  try {
    const meta = await metadata.getMetadataService(auth.serviceId);
    const authority = meta.getWorkerFenceAuthority();
    const db = authority.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const receipt = db.prepare('SELECT response_json FROM f2_operation_receipts WHERE operation_id=?').get(`knowledge-worker-grant:${grant_id}`) as { response_json: string } | undefined;
      if (!receipt) { db.exec('ROLLBACK'); return errorEnvelope(403, 'PUBLICATION_GRANT_NOT_FOUND', requestId); }
      const grant = JSON.parse(receipt.response_json) as import('./worker-grant-handlers.js').KnowledgeWorkerGrant;
      if (grant.version !== 1 || grant.grantId !== grant_id || grant.instanceId !== auth.serviceId || grant.teamId !== entity.team_id ||
        grant.assetId !== entity.knowledge_id || grant.sourceVersion !== source_version || grant.source !== 'knowledge' || !grant.actorId ||
        !grant.operationId || grant.authEpoch !== grant.epoch || !Array.isArray(grant.actions) || grant.actions.length !== 1 || grant.actions[0] !== 'write') {
        db.exec('ROLLBACK'); return errorEnvelope(403, 'PUBLICATION_GRANT_SCOPE_MISMATCH', requestId);
      }
      assertSchedulerPlanGrantCurrent(meta,grant);
      if ((grant as {schedulerAction?:string}).schedulerAction === 'raw_refresh') {
        db.exec('ROLLBACK'); return errorEnvelope(403,'PUBLICATION_GRANT_PURPOSE_MISMATCH',requestId);
      }
      if(publication_status==='ready') assertSchedulerPublicationReady(meta,grant);
      authority.assertCurrent({ actorId: grant.actorId, teamId: grant.teamId, assetIds: [grant.assetId],
        actions: ['write'], authEpoch: grant.authEpoch, operationId: grant.operationId, requireCapture: false });
      const asset = db.prepare('SELECT team_id,asset_type,owner_user_id,status,version FROM meta_assets WHERE asset_id=?').get(grant.assetId) as
        { team_id: string; asset_type: string; owner_user_id: string; status: string; version: number } | undefined;
      if (!asset || asset.team_id !== entity.team_id || asset.asset_type !== (entity.type === 'wiki' ? 'llm_wiki' : 'code_graph')) {
        db.exec('ROLLBACK'); return errorEnvelope(403, 'PUBLICATION_ASSET_SCOPE_MISMATCH', requestId);
      }
      // This service-only entity selector denotes the target asset owner, not
      // the end-user subject. The grant actor may be another authorized writer;
      // its current membership/epoch/write ACL was independently checked above.
      if (!asset.owner_user_id || entity.user_id !== asset.owner_user_id) {
        db.exec('ROLLBACK'); return errorEnvelope(403, 'PUBLICATION_OWNER_SCOPE_MISMATCH', requestId);
      }
      if (!['draft', 'candidate', 'approved', 'active', 'rejected', 'deprecated', 'archived', 'failed'].includes(asset.status)) {
        db.exec('ROLLBACK'); return errorEnvelope(403, 'PUBLICATION_ASSET_STATUS_INVALID', requestId);
      }
      // Metadata version tracks governance/descriptive edits, not Knowledge content
      // generation. Original grant.sourceVersion is the exact content fence; current
      // status/ACL/member/epoch are re-evaluated under this metadata write lock.
      if (publication_status === 'ready' && !['active', 'approved'].includes(asset.status)) {
        db.exec('ROLLBACK'); return errorEnvelope(['draft', 'candidate'].includes(asset.status) ? 503 : 403,
          ['draft', 'candidate'].includes(asset.status) ? 'PUBLICATION_WAITING_APPROVAL' : 'PUBLICATION_ASSET_OFFLINE', requestId);
      }
      // No await while metadata holds its write fence. Core's separate SQLite
      // transaction journals event+generation+actual knowledge bytes atomically.
      // Crash after Core commit is recovered by its event receipt on redelivery.
      const result = store.publishKnowledge({ entity: { ...entity, summary: entity.summary ?? null, user_id: entity.user_id ?? null },
        source_service_id, source_version, callback_event_id, publication_status });
      if (result instanceof Promise) throw new Error('SYNCHRONOUS_PUBLICATION_REQUIRED');
      if (result.outcome === 'applied' || result.outcome === 'duplicate') {
        // Same metadata fence as actor/owner checks. Retry after a Core commit
        // with a lost ACK can repair this audit without duplicating publication.
        const audited = db.prepare("SELECT 1 FROM meta_audit_events WHERE event='knowledge.publish' AND asset_id=? AND json_extract(detail_json,'$.callback_event_id')=?")
          .get(grant.assetId, callback_event_id);
        if (!audited) db.prepare('INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES (?,?,?,?,?,?)')
          .run('knowledge.publish', grant.actorId, grant.teamId, grant.assetId, JSON.stringify({
            actor_id: grant.actorId, owner_user_id: asset.owner_user_id, grant_id,
            callback_event_id, source_service_id, source_version, publication_status,
          }), new Date().toISOString());
      }
      db.exec('COMMIT');
      if (result.outcome === 'stale' || result.outcome === 'conflict') return errorEnvelope(409, `PUBLICATION_${result.outcome.toUpperCase()}`, requestId);
      return successEnvelope({ ...result, asset_version: asset.version }, requestId);
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  } catch (err) {
    if(err instanceof SchedulerPlanError)return errorEnvelope(err.status,err.reason,requestId);
    const code = (err as { code?: string }).code;
    return errorEnvelope(code === 'AUTH_EPOCH_STALE' ? 403 : code === 'permission_denied' ? 403 : 503,
      code === 'AUTH_EPOCH_STALE' ? 'PUBLICATION_AUTH_EPOCH_STALE' : code === 'permission_denied' ? 'PUBLICATION_FORBIDDEN' : 'PUBLICATION_AUTHORITY_UNAVAILABLE', requestId);
  }
}

async function handleKnowledgeGet(
  body: unknown, _auth: V2AuthContext, requestId: string, deps: unknown,
): Promise<ApiResponseEnvelope> {
  const parsed = knowledgeGetRequestSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  const store = getEntityStore(deps);
  if (!store?.getKnowledge) return missingEntityStore(requestId);
  const data = await store.getKnowledge(parsed.data.knowledge_id);
  if (!data) return errorEnvelope(404, "Knowledge not found", requestId);
  if (parsed.data.team_id && data.team_id !== parsed.data.team_id) {
    return errorEnvelope(403, "Knowledge team_id mismatch", requestId);
  }
  return successEnvelope<KnowledgeEntity>(data, requestId);
}

async function handleKnowledgeUpdate(
  body: unknown, _auth: V2AuthContext, requestId: string, deps: unknown,
): Promise<ApiResponseEnvelope> {
  const parsed = knowledgeUpdateRequestSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  const { knowledge_id, team_id, ...patch } = parsed.data;
  const store = getEntityStore(deps);
  if (!store?.updateKnowledge) return missingEntityStore(requestId);

  // team_id ownership check
  if (team_id) {
    const current = store.getKnowledge ? await store.getKnowledge(knowledge_id) : null;
    if (!current) return errorEnvelope(404, "Knowledge not found", requestId);
    if (current.team_id !== team_id) return errorEnvelope(403, "Knowledge team_id mismatch", requestId);
  }

  let data;
  try { data = await store.updateKnowledge(knowledge_id, patch); }
  catch (err) { if (err instanceof Error && err.message === 'PUBLICATION_FENCED_WRITE_REQUIRED') return errorEnvelope(409, err.message, requestId); throw err; }
  return data
    ? successEnvelope<KnowledgeEntity>(data, requestId)
    : errorEnvelope(404, "Knowledge not found", requestId);
}

async function handleKnowledgeDelete(
  body: unknown, _auth: V2AuthContext, requestId: string, deps: unknown,
): Promise<ApiResponseEnvelope> {
  const parsed = knowledgeBatchDeleteRequestSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  const store = getEntityStore(deps);
  if (!store?.deleteKnowledge) return missingEntityStore(requestId);
  return successEnvelope<BatchDeleteResult>(
    await store.deleteKnowledge(parsed.data.knowledge_ids, parsed.data.team_id),
    requestId,
  );
}

async function handleKnowledgeList(
  body: unknown, _auth: V2AuthContext, requestId: string, deps: unknown,
): Promise<ApiResponseEnvelope> {
  const parsed = knowledgeListRequestSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  const store = getEntityStore(deps);
  if (!store?.listKnowledge) return missingEntityStore(requestId);
  const result = await store.listKnowledge({
    team_id: parsed.data.team_id,
    type: parsed.data.type,
    knowledge_ids: parsed.data.knowledge_ids,
    limit: parsed.data.pagination?.limit,
    offset: parsed.data.pagination?.offset,
  });
  return successEnvelope<KnowledgeListResult>(result, requestId);
}

// ── Route table factory (same pattern as makeSkillRouteTable) ──

type RouteHandler = (
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: unknown,
) => Promise<ApiResponseEnvelope>;

export function makeKnowledgeRouteTable(): Record<string, RouteHandler> {
  // Mirrors makeSkillRouteTable: /v3/* only, no /v2 dual-registration.
  // Knowledge entity CRUD is team-scoped management-plane; callers are
  // TMC (kernel-sync) + proxy prewarm, all migrated to /v3 together.
  return {
    "/v3/knowledge/create": handleKnowledgeCreate,
    "/v3/knowledge/publish": handleKnowledgePublish,
    "/v3/knowledge/get": handleKnowledgeGet,
    "/v3/knowledge/update": handleKnowledgeUpdate,
    "/v3/knowledge/delete": handleKnowledgeDelete,
    "/v3/knowledge/list": handleKnowledgeList,
  };
}
