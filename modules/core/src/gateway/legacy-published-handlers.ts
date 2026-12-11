import { makeLegacyModelAttemptRouteTable } from './legacy-model-attempt-handlers.js';
import { makeLegacyIngestRouteTable } from './legacy-ingest-handlers.js';
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { IMemoryStore } from "../core/store/types.js";
import { z } from "zod";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";

export const legacyPublishedSchema = z.object({
  team_id: z.string().min(1).max(200), asset_id: z.string().min(1).max(300),
  layer: z.enum(["L0", "L1"]), query: z.string().max(8000).optional(),
  limit: z.number().int().min(1).max(200).default(20),
  offset: z.number().int().min(0).max(1000000).default(0),
}).strict();
interface Deps {
  requestTrustedService?: boolean;
  /** Original request header, supplied by the server, never a body selector. */
  requestLegacyUserKey?: string;
  getMetadataService?: (instanceId: string) => Promise<MetadataService>;
  getStore: () => IMemoryStore | undefined;
}
class Fault extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason); }
}
type Handler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;

/** Read-only shared publication bridge. Asset approval alone NEVER publishes raw L0/L1.
 * Only independently approved native L1 output qualifies. Raw L0 requires separate publication authority.
 * No old DB, inferred owner identity, personal scope, schema writes or backend fallback.
 */
export function makeLegacyPublishedRouteTable(): Record<string, Handler> {
  return { ...makeLegacyModelAttemptRouteTable(), ...makeLegacyIngestRouteTable(), "/v3/compat/legacy/published/query": async (body, auth, requestId, rawDeps) => {
    let db: DatabaseSync | undefined; let authDb: DatabaseSync | undefined; let attached = false; let transaction = false; let readTransaction = false;
    try {
      const deps = rawDeps as Deps;
      if (deps.requestTrustedService !== true) throw new Fault(401, "TRUSTED_SERVICE_AUTH_REQUIRED");
      if (!deps.requestLegacyUserKey || !deps.getMetadataService) throw new Fault(401, "TRUSTED_USER_AUTH_REQUIRED");
      const input = legacyPublishedSchema.parse(body);
      const meta = await deps.getMetadataService(auth.serviceId);
      const actor = await meta.verifyAuth(deps.requestLegacyUserKey);
      if (!actor || actor.status !== "active") throw new Fault(401, "INVALID_CORE_KEY");
      let authority: ReturnType<MetadataService["getWorkerFenceAuthority"]>;
      try { authority = meta.getWorkerFenceAuthority(); }
      catch { throw new Fault(501, "LEGACY_PUBLISHED_SQLITE_REQUIRED"); }
      const store = deps.getStore();
      const rawDb: unknown = store && "getRawDb" in store && typeof store.getRawDb === "function" ? store.getRawDb() : undefined;
      if (!(rawDb instanceof DatabaseSync) || !authority?.db) throw new Fault(501, "LEGACY_PUBLISHED_SQLITE_REQUIRED");
      db = rawDb;
      authDb = authority.db;
      const source = authority.db.prepare("PRAGMA database_list").all().find(r => r.name === "main");
      if (typeof source?.file !== "string" || !source.file) throw new Fault(501, "LEGACY_PUBLISHED_SQLITE_FILE_REQUIRED");
      // ATTACH is connection-local; every statement against the attached metadata is SELECT.
      // No await occurs between attach/check/read/recheck/detach, preventing interleaving.
      db.prepare("ATTACH DATABASE ? AS legacy_publication_authority").run(source.file); attached = true;
      const check = () => {
        const currentKey = authority.db.prepare("SELECT status,expires_at FROM meta_user_keys WHERE key_value=? AND user_id=?")
          .get(deps.requestLegacyUserKey!, actor.user_id) as { status: string; expires_at: string | null } | undefined;
        if (!currentKey || currentKey.status !== "active" || (currentKey.expires_at && Date.parse(currentKey.expires_at) <= Date.now())) throw new Fault(401, "INVALID_CORE_KEY");
        authority.assertCurrent({ actorId: actor.user_id, teamId: input.team_id, assetIds: [input.asset_id],
          actions: ["read"], authEpoch: actor.auth_epoch, operationId: requestId, requireCapture: false });
        const asset = authority.db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(input.asset_id);
        if (!asset || asset.team_id !== input.team_id || asset.asset_type !== "chat_memory" || asset.visibility !== "team" || asset.status !== "approved" || (typeof asset.expires_at === 'string' && Date.parse(asset.expires_at) <= Date.now())) throw new Fault(403, "TEAM_ACCESS_DENIED");
        const prefix = `chat_memory-${input.team_id}-`;
        if (!input.asset_id.startsWith(prefix)) throw new Fault(403, "TEAM_ACCESS_DENIED");
        const agentId = input.asset_id.slice(prefix.length);
        const agent = authority.db.prepare("SELECT status,team_id,visibility FROM meta_agents WHERE agent_id=?").get(agentId);
        if (!agent || agent.status !== "active" || agent.team_id !== input.team_id || agent.visibility !== "team") throw new Fault(403, "TEAM_ACCESS_DENIED");
        // Include agent-subject deny; a shared asset never overrides an explicit deny.
        authority.assertCurrent({ actorId: actor.user_id, teamId: input.team_id, agentId, assetIds: [input.asset_id],
          actions: ["read"], authEpoch: actor.auth_epoch, operationId: requestId, requireCapture: false });
        return agentId;
      };
      authority.db.exec("BEGIN IMMEDIATE"); transaction = true;
      db.exec("BEGIN"); readTransaction = true;
      const agentId = check();
      // An approved summary does not authorize sharing its raw input transcript.
      // L0 has no authoritative publication state in the native schema yet.
      if (input.layer === "L0") throw new Fault(501, "LEGACY_L0_PUBLICATION_AUTHORITY_REQUIRED");
      const hasCandidates = db.prepare("SELECT 1 FROM legacy_publication_authority.sqlite_master WHERE type='table' AND name='f2_worker_candidates'").get();
      // No approved outputs is a valid empty published set, NOT permission to expose raw rows.
      let items: Array<{ id: string; layer: string; content: string; state: string; created_at: string; version: number; source_refs: Array<{ type: string; id: string }>; lineage: string[] }> = [], total = 0;
      if (hasCandidates) {
        const publication = `WITH published AS (
          SELECT c.id AS candidate_id, c.version AS candidate_version, c.document_json, j.value AS op,
            r.record_id,r.content,r.created_time,r.version,r.metadata_json,r.user_id,r.session_id
          FROM legacy_publication_authority.f2_worker_candidates c,
            json_each(c.document_json,'$.operations') j
          JOIN json_each(json_array(CASE WHEN json_extract(j.value,'$.label')='store.replaceL1Atomic' THEN json_extract(j.value,'$.payload[0].record') ELSE json_extract(j.value,'$.payload[0]') END)) rec
          JOIN l1_records r ON r.record_id=json_extract(rec.value,'$.id')
          WHERE c.team_id=? AND c.agent_id=? AND c.state='approved'
            AND json_extract(c.document_json,'$.context.assetId')=?
            AND json_extract(c.document_json,'$.state')='approved'
            AND json_extract(j.value,'$.label') IN ('store.upsertL1','store.replaceL1Atomic')
            AND r.team_id=c.team_id AND r.agent_id=c.agent_id
            AND json_extract(rec.value,'$.teamId')=c.team_id
            AND json_extract(rec.value,'$.agentId')=c.agent_id
            AND json_extract(c.document_json,'$.context.teamId')=c.team_id
            AND json_extract(c.document_json,'$.context.agentId')=c.agent_id
            AND r.user_id=json_extract(c.document_json,'$.context.actorId')
            AND r.user_id=json_extract(rec.value,'$.userId')
            AND (json_extract(j.value,'$.label')!='store.replaceL1Atomic' OR (
              json_extract(j.value,'$.payload[0].filter.teamId')=c.team_id
              AND json_extract(j.value,'$.payload[0].filter.agentId')=c.agent_id
              AND json_extract(j.value,'$.payload[0].filter.userId')=r.user_id
              AND json_extract(j.value,'$.payload[0].filter.sessionId')=r.session_id))
            AND r.content=json_extract(rec.value,'$.content')
            AND r.session_id=json_extract(rec.value,'$.sessionId')
            AND r.created_time=json_extract(rec.value,'$.createdAt')
            AND r.version=coalesce(json_extract(rec.value,'$.version'),0)
            AND coalesce(json_extract(r.metadata_json,'$.source_message_ids'),'[]')=
              coalesce(json_extract(rec.value,'$.source_message_ids'),'[]')
            AND NOT EXISTS (SELECT 1 FROM legacy_publication_authority.meta_assets a
              WHERE a.asset_id=? AND a.status!='approved')
        ), visible AS (`;
        const visible = `
          SELECT record_id AS id,content,created_time AS created_at,version,
            min(candidate_id) AS candidate_id,metadata_json FROM published GROUP BY record_id
        )`;
        const params: SQLInputValue[] = [input.team_id, agentId, input.asset_id, input.asset_id];
        const query = (input.query || "").trim();
        const where = query ? " WHERE content LIKE ?" : "";
        if (query) params.push(`%${query}%`); // Parameterized SQL LIKE intentionally retains old %/_ semantics.
        const cte = publication + visible;
        total = Number(db.prepare(cte + " SELECT count(*) AS n FROM visible" + where).get(...params)?.n ?? 0);
        // Fail explicitly rather than silently truncating content or claiming full parity.
        const tooLarge = db.prepare(cte + " SELECT 1 FROM visible" + where + (where ? " AND" : " WHERE") + " length(content)>8000 LIMIT 1").get(...params);
        if (tooLarge) throw new Fault(413, "LEGACY_PUBLISHED_CONTENT_BOUND_EXCEEDED");
        items = db.prepare(cte + " SELECT * FROM visible" + where + " ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?")
          .all(...params, input.limit, input.offset).map(r => {
            if (typeof r.id !== "string" || typeof r.content !== "string" || typeof r.created_at !== "string" || typeof r.version !== "number" || typeof r.candidate_id !== "string" || typeof r.metadata_json !== "string") throw new Fault(503,"LEGACY_PUBLISHED_INVALID_ROW");
            const metadata: unknown = JSON.parse(r.metadata_json);
            const refs = metadata && typeof metadata === "object" && "source_message_ids" in metadata ? metadata.source_message_ids : [];
            if (!Array.isArray(refs) || !refs.every((v: unknown): v is string => typeof v === "string")) throw new Fault(503,"LEGACY_PUBLISHED_INVALID_LINEAGE");
            return { id:r.id,layer:input.layer,content:r.content,state:"PUBLISHED",created_at:r.created_at,version:r.version,source_refs:[{type:"reviewed-worker-candidate",id:r.candidate_id}],lineage:refs };
          });
      }
      check(); db.exec("COMMIT"); readTransaction = false;
      authority.db.exec("COMMIT"); transaction = false;
      db.exec("DETACH DATABASE legacy_publication_authority"); attached = false;
      return { code: 0, message: "ok", request_id: requestId, data: { layer: input.layer, items, total,
        limit: input.limit, offset: input.offset, publishedOnly: true, publication_source: "independently-approved-native-worker" } };
    } catch (error) {
      if (readTransaction) { try { db?.exec("ROLLBACK"); } catch { /* retain cause */ } }
      if (transaction) { try { authDb?.exec("ROLLBACK"); } catch { /* retain cause */ } }
      let cleanupFailed = false;
      if (attached) { try { db?.exec("DETACH DATABASE legacy_publication_authority"); } catch { cleanupFailed = true; } }
      if (cleanupFailed) return { code: 503, message: "LEGACY_PUBLISHED_CONNECTION_CLEANUP_FAILED", request_id: requestId, data: null };
      let status = 503, reason = "LEGACY_PUBLISHED_AUTHORITY_UNAVAILABLE";
      if (error instanceof Fault) { status = error.status; reason = error.reason; }
      else if (error instanceof z.ZodError) { status = 400; reason = "INVALID_LEGACY_PUBLISHED_REQUEST"; }
      else if ((error && typeof error === "object" && "code" in error ? error.code : undefined) === "permission_denied") { status = 403; reason = "TEAM_ACCESS_DENIED"; }
      else if ((error && typeof error === "object" && "code" in error ? error.code : undefined) === "AUTH_EPOCH_STALE") { status = 409; reason = "AUTH_EPOCH_STALE"; }
      return { code: status, message: reason, request_id: requestId, data: null };
    }
  } };
}
