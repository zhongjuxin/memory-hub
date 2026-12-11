import { createHash } from "node:crypto";
import type { ZodError } from "zod";
import { errorEnvelope, successEnvelope } from "./v2-router.js";
import type { V2RouterDeps } from "./v2-router.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";
import type { IMemoryStore } from "../core/store/types.js";
import type { StorageAdapter } from "../core/storage/adapter.js";
import { scopeProfileStorageView } from "../core/storage/adapter.js";
import { MemoryGenerationLogStore } from "../core/memory-generation-log/store.js";
import type { MemoryGenerationLog, MemoryGenerationRef, MemoryGenerationLogListItem } from "../core/memory-generation-log/types.js";
import { buildProfileIsolationScope } from "../core/profile/profile-scope.js";
import { listLocalProfiles } from "../core/profile/profile-sync.js";
import { buildChatMemoryAssetId } from "../metadata/utils/chat-memory-asset.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { memoryGenerationLogGetSchema, memoryGenerationLogListSchema } from "./memory-generation-log-schemas.js";

type GenerationLogDeps = Pick<V2RouterDeps, "getStore" | "getStorage" | "getMetadataService" | "requestTrustedActor" | "requestIsolation">;
interface ReadContext {
  deps: GenerationLogDeps; store: IMemoryStore; storage: StorageAdapter; meta: MetadataService;
  actor: NonNullable<V2RouterDeps["requestTrustedActor"]>; teamId: string; agentId?: string; serviceId: string;
}
class LogReadError extends Error { constructor(readonly status: number, code: string) { super(code); } }
function formatZodErr(error: ZodError): string { return error.issues.map(issue => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; "); }
async function context(raw: unknown, auth: V2AuthContext, selectors: { team_id?: string; agent_id?: string }): Promise<ReadContext> {
  const deps = raw as GenerationLogDeps;
  const actor = deps.requestTrustedActor;
  if (!actor) throw new LogReadError(401, "GENERATION_LOG_TRUSTED_ACTOR_REQUIRED");
  if (!deps.getMetadataService) throw new LogReadError(503, "GENERATION_LOG_AUTHORITY_UNAVAILABLE");
  await actor.revalidate();
  const teamId = selectors.team_id ?? deps.requestIsolation?.teamId;
  const agentId = selectors.agent_id ?? deps.requestIsolation?.agentId;
  if (!teamId) throw new LogReadError(422, "GENERATION_LOG_TEAM_REQUIRED");
  if ((selectors.team_id && deps.requestIsolation?.teamId && selectors.team_id !== deps.requestIsolation.teamId) || (selectors.agent_id && deps.requestIsolation?.agentId && selectors.agent_id !== deps.requestIsolation.agentId)) throw new LogReadError(403, "GENERATION_LOG_SCOPE_MISMATCH");
  const meta = await deps.getMetadataService(auth.serviceId);
  const [user, team, member] = await Promise.all([meta.getUserById(actor.userId), meta.getTeamById(teamId), meta.getTeamMember(teamId, actor.userId)]);
  if (!user || user.status !== "active" || user.auth_epoch !== actor.authEpoch) throw new LogReadError(409, "AUTH_EPOCH_STALE");
  if (team?.status !== "active" || member?.status !== "active") throw new LogReadError(403, "GENERATION_LOG_TEAM_DENIED");
  const store = deps.getStore?.(); const storage = deps.getStorage?.();
  if (!store || !storage) throw new LogReadError(503, "GENERATION_LOG_STORE_UNAVAILABLE");
  return { deps, actor, teamId, agentId: agentId || undefined, store, storage, meta, serviceId: auth.serviceId };
}
async function agentReadable(ctx: ReadContext, agentId: string): Promise<boolean> {
  const [user, team, member, agent, asset] = await Promise.all([
    ctx.meta.getUserById(ctx.actor.userId), ctx.meta.getTeamById(ctx.teamId), ctx.meta.getTeamMember(ctx.teamId, ctx.actor.userId),
    ctx.meta.getAgentById(agentId), ctx.meta.getAssetById(buildChatMemoryAssetId(ctx.teamId, agentId)),
  ]);
  if (!user || user.status !== "active" || user.auth_epoch !== ctx.actor.authEpoch || team?.status !== "active" || member?.status !== "active") return false;
  if (!agent || agent.status !== "active" || agent.team_id !== ctx.teamId || (agent.visibility === "private" && agent.owner_user_id !== ctx.actor.userId)) return false;
  if (!asset || asset.team_id !== ctx.teamId || !["active", "approved"].includes(asset.status) || (asset.visibility === "private" && asset.owner_user_id !== ctx.actor.userId)) return false;
  if (asset.expires_at && (!Number.isFinite(Date.parse(asset.expires_at)) || Date.parse(asset.expires_at) <= Date.now())) return false;
  return (await ctx.meta.checkAssetPermission({ user_id: ctx.actor.userId, asset_id: asset.asset_id, agent_id: agentId, action: "read" })).allowed;
}
async function refReadable(ctx: ReadContext, ref: MemoryGenerationRef, agentId: string): Promise<boolean> {
  if (!ref || typeof ref.record_id !== "string" || !ref.record_id) return false;
  if (ref.layer === "l1") {
    const rows = await ctx.store.queryL1Records({ recordIds: [ref.record_id], teamId: ctx.teamId, agentId, userId: ctx.actor.userId });
    return rows.some(row => row.record_id === ref.record_id && row.team_id === ctx.teamId && row.agent_id === agentId && row.user_id === ctx.actor.userId);
  }
  if (ref.layer === "l0") {
    if (!ctx.store.queryL0Paginated) throw new LogReadError(503, "GENERATION_LOG_SOURCE_QUERY_UNAVAILABLE");
    let offset = 0;
    while (true) {
      const page = await ctx.store.queryL0Paginated({ teamId: ctx.teamId, agentId, userId: ctx.actor.userId, limit: 200, offset });
      if (page.rows.some(row => row.record_id === ref.record_id && row.team_id === ctx.teamId && row.agent_id === agentId && row.user_id === ctx.actor.userId)) return true;
      offset += page.rows.length;
      if (!page.rows.length || offset >= page.total) return false;
      if (offset >= 100000) throw new LogReadError(503, "GENERATION_LOG_SOURCE_QUERY_LIMIT");
    }
  }
  if (ref.layer !== "l2" && ref.layer !== "l3") return false;
  if (ctx.store.queryProfiles) {
    const rows = await ctx.store.queryProfiles({ teamId: ctx.teamId, agentId, type: ref.layer });
    return rows.some(row => row.teamId === ctx.teamId && row.agentId === agentId && row.type === ref.layer && (row.id === ref.record_id || row.filename === ref.record_id));
  }
  // SQLite profiles are real files. Resolve the same scoped view and stable IDs as the factory.
  const isolation = { teamId: ctx.teamId, agentId }; const scope = buildProfileIsolationScope(isolation);
  const storage = scopeProfileStorageView(ctx.storage, `profiles/${encodeURIComponent(scope)}/`, isolation);
  const profiles = await listLocalProfiles("", storage, { scope, isolation });
  return profiles.some(row => row.type === ref.layer && (row.id === ref.record_id || row.filename === ref.record_id));
}
async function logReadable(ctx: ReadContext, log: MemoryGenerationLog): Promise<boolean> {
  if (!log || log.schema_version !== 1 || log.instance_id !== ctx.serviceId || log.team_id !== ctx.teamId || log.user_id !== ctx.actor.userId || !log.agent_id || (ctx.agentId && log.agent_id !== ctx.agentId) || !Array.isArray(log.input_refs) || !Array.isArray(log.output_refs)) return false;
  if (!await agentReadable(ctx, log.agent_id)) return false;
  // A log is indivisible: one hidden/offline input also hides its prompt, strategy and outputs.
  if (log.input_refs.length + log.output_refs.length === 0) return log.user_id === ctx.actor.userId;
  for (const ref of [...log.input_refs, ...log.output_refs]) if (!await refReadable(ctx, ref, log.agent_id)) return false;
  return true;
}
async function finalFence(ctx: ReadContext, logs: MemoryGenerationLog[]): Promise<void> {
  await ctx.actor.revalidate();
  for (const log of logs) if (!await logReadable(ctx, log)) throw new LogReadError(404, "MEMORY_GENERATION_LOG_NOT_FOUND");
  await ctx.actor.revalidate();
}
function responseError(error: unknown, requestId: string): ApiResponseEnvelope {
  if (error instanceof LogReadError) return errorEnvelope(error.status, error.message, requestId);
  const code = error instanceof Error ? error.message : "";
  if (code === "AUTH_EPOCH_STALE") return errorEnvelope(409, code, requestId);
  if (["TEAM_AUTH_REVOKED", "AGENT_AUTH_REVOKED", "ASSET_AUTH_REVOKED"].includes(code)) return errorEnvelope(403, code, requestId);
  return errorEnvelope(503, "GENERATION_LOG_READ_UNAVAILABLE", requestId);
}
async function handleList(body: unknown, auth: V2AuthContext, requestId: string, deps: unknown): Promise<ApiResponseEnvelope> {
  const parsed = memoryGenerationLogListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  try {
    const ctx = await context(deps, auth, parsed.data); const now = Date.now();
    const startTimeMs = parsed.data.start_time ? Date.parse(parsed.data.start_time) : now - 7 * 86400000;
    const endTimeMs = parsed.data.end_time ? Date.parse(parsed.data.end_time) : now;
    const binding = createHash("sha256").update(JSON.stringify([ctx.serviceId, ctx.actor.userId, ctx.actor.authEpoch, ctx.teamId, ctx.agentId, parsed.data.layer, parsed.data.status, parsed.data.start_time, parsed.data.end_time])).digest("hex");
    let cursor: string | undefined;
    if (parsed.data.cursor) {
      try {
        const decoded: unknown = JSON.parse(Buffer.from(parsed.data.cursor, "base64url").toString("utf8"));
        if (!decoded || typeof decoded !== "object" || !("scope" in decoded) || decoded.scope !== binding || !("cursor" in decoded) || typeof decoded.cursor !== "string") throw new Error("cursor");
        cursor = decoded.cursor;
        // A client cannot manufacture a continuation anchored at a hidden log.
        const inner = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { beforeMs: number; afterLogId: string };
        const anchor = await new MemoryGenerationLogStore(ctx.storage, auth.serviceId).getByLogId(inner.afterLogId);
        if (!anchor || anchor.finished_at_ms !== inner.beforeMs || !await logReadable(ctx, anchor)) throw new Error("cursor");
      } catch { throw new LogReadError(400, "INVALID_GENERATION_LOG_CURSOR"); }
    }
    const logStore = new MemoryGenerationLogStore(ctx.storage, auth.serviceId);
    const visible: Array<{ item: MemoryGenerationLogListItem; log: MemoryGenerationLog }> = [];
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const page = await logStore.list({ layer: parsed.data.layer, status: parsed.data.status, startTimeMs, endTimeMs, limit: 100, cursor });
      for (const item of page.items) {
        const log = await logStore.getByKey(item.key);
        if (log && await logReadable(ctx, log)) visible.push({ item, log });
        if (visible.length > parsed.data.limit) break;
      }
      if (visible.length > parsed.data.limit || !page.next_cursor) break;
      if (pageNumber === 99) throw new LogReadError(503, "GENERATION_LOG_SCAN_LIMIT");
      cursor = page.next_cursor;
    }
    const chosen = visible.slice(0, parsed.data.limit);
    await finalFence(ctx, chosen.map(row => row.log));
    const last = chosen.at(-1)?.item;
    const next = visible.length > parsed.data.limit && last ? Buffer.from(JSON.stringify({ scope: binding, cursor: Buffer.from(JSON.stringify({ beforeMs: last.finished_at_ms, afterLogId: last.log_id })).toString("base64url") })).toString("base64url") : undefined;
    return successEnvelope({ items: chosen.map(row => row.item), ...(next ? { next_cursor: next } : {}) }, requestId);
  } catch (error) { return responseError(error, requestId); }
}
async function handleGet(body: unknown, auth: V2AuthContext, requestId: string, deps: unknown): Promise<ApiResponseEnvelope> {
  const parsed = memoryGenerationLogGetSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  try {
    const ctx = await context(deps, auth, parsed.data); const logStore = new MemoryGenerationLogStore(ctx.storage, auth.serviceId);
    let log: MemoryGenerationLog | null;
    if (parsed.data.log_id) log = await logStore.getByLogId(parsed.data.log_id);
    else {
      if (!ctx.agentId) throw new LogReadError(422, "GENERATION_LOG_AGENT_REQUIRED_FOR_MEMORY_REF");
      if (!await agentReadable(ctx, ctx.agentId) || !await refReadable(ctx, { layer: parsed.data.layer!, record_id: parsed.data.memory_id! }, ctx.agentId)) throw new LogReadError(404, "MEMORY_GENERATION_LOG_NOT_FOUND");
      if (!ctx.store.getMemoryGenerationRef) throw new LogReadError(503, "GENERATION_LOG_REFERENCE_STORE_UNAVAILABLE");
      const provenance = await ctx.store.getMemoryGenerationRef(parsed.data.layer!, parsed.data.memory_id!);
      if (!provenance) throw new LogReadError(404, "MEMORY_GENERATION_LOG_NOT_FOUND");
      log = await logStore.getByKey(provenance.generation_log_key);
      if (!log || log.generation_id !== provenance.generation_id || log.log_id !== provenance.generation_log_id || !log.output_refs.some(ref => ref.layer === parsed.data.layer && ref.record_id === parsed.data.memory_id)) throw new LogReadError(404, "MEMORY_GENERATION_LOG_NOT_FOUND");
    }
    if (!log || !await logReadable(ctx, log)) throw new LogReadError(404, "MEMORY_GENERATION_LOG_NOT_FOUND");
    await finalFence(ctx, [log]);
    return successEnvelope(log, requestId);
  } catch (error) { return responseError(error, requestId); }
}
type RouteHandler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;
export function makeMemoryGenerationLogRouteTable(): Record<string, RouteHandler> {
  return { "/v3/memory-generation-log/list": handleList, "/v3/memory-generation-log/get": handleGet };
}
