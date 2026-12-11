/**
 * /api/v1/knowledge/status-callback —— KS → Panel 状态回调（S2S，无 user-key）。
 *
 * KS ingest/sync 完成后回调。设计 §0.6：
 *   - status=ready + summary → 原子写内核明细（/v3/knowledge/publish）；
 *     这是 Proxy 注入的唯一闸门。
 *   - asset 登记仅由已授权用户路径完成，绝不stash owner key代用户操作。
 *   - status=failed → 同publication fence提交终态并移除旧可注入明细。
 *
 * 独立 callback Bearer（配置按 service 绑定）先认证，再验证 body.service_id，
 * 从注册表解析实例并用 KS API Bearer 回查资源的 team/version/status。
 * 只发布回查明细，不使用 payload summary/owner。缺少认证配置返回 503。
 * 不挂 validatePanelMetaHeaders（S2S，无浏览器 session header）。
 * 本地SQLite receipt跨重启/同卷多接收者去重，Core发布事务原子写generation fence+收据+明细。
 */
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { CallbackReceipts } from './callback-receipts.js';
import type { Hono } from 'hono';
import { loadKnowledgeCallbackAuthConfig, verifyKnowledgeCallbackToken, type KnowledgeCallbackAuthConfig } from '../../../config/knowledge-callback-auth.js';
import type { PanelDeps } from '../../../panel-deps.js';
import type { KernelCredentials } from '../../../kernel/types.js';

interface CallbackBody {
  knowledge_id?: string;
  service_id?: string;
  version?: string;
  type?: 'wiki' | 'code-graph';
  status?: 'ready' | 'failed';
  summary?: string | null;
  sync_error?: string | null;
  timestamp?: string;
  /** 细粒度 ingest 进度（与终态 status 回调共用 endpoint） */
  event?: 'ingest_progress';
  wiki_id?: string;
  team_id?: string;
  /** 单次 ingest 代际；与 progress / 终态共用，防 clear 后迟到包 */
  run_id?: string;
  progress?: {
    phase?: string;
    total?: number;
    completed?: number;
    failed?: number;
    skipped?: number;
    percent?: number;
  };
}

function isProgressPhase(p: unknown): p is 'extracting' | 'merging' | 'indexing' {
  return p === 'extracting' || p === 'merging' || p === 'indexing';
}

/** Durable receiver receipts; callback run_id is never trusted as an auth epoch. */
export function registerKnowledgeCallbackRoutes(
  api: Hono, deps: PanelDeps,
  auth: KnowledgeCallbackAuthConfig = loadKnowledgeCallbackAuthConfig(),
): void {
  // Lazy open after authentication; invalid requests never touch the receipt DB.
  let receipts: CallbackReceipts | undefined;
  const receiptStore = () => receipts ??= new CallbackReceipts(process.env.PANEL_KNOWLEDGE_CALLBACK_RECEIPT_PATH ||
    join(dirname(deps.config.auth.identityStorePath), 'knowledge-callback-receipts.sqlite'));
  const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id);

  api.post('/knowledge/status-callback', async (c) => {
    const reply = (status: 200 | 400 | 401 | 403 | 404 | 409 | 413 | 503, message: string) =>
      c.json({ code: status === 200 ? 0 : status, message, request_id: '', data: null }, status);
    if (!Object.keys(auth.tokensByService).length) return reply(503, 'CALLBACK_AUTH_NOT_CONFIGURED');
    // Authentication before parsing or resource lookup. Compare against every configured
    // tenant token; never let an unauthenticated body select a credential or instance.
    const authenticatedServices = Object.entries(auth.tokensByService)
      .filter(([, token]) => verifyKnowledgeCallbackToken(c.req.header('authorization'), token))
      .map(([id]) => id);
    if (!authenticatedServices.length) return reply(401, 'CALLBACK_UNAUTHORIZED');
    let raw: string;
    try {
      // Read a bounded body (including chunked requests) before JSON parsing.
      const reader = c.req.raw.body?.getReader();
      const chunks: Uint8Array[] = []; let size = 0;
      if (reader) for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 32768) { await reader.cancel(); return reply(413, 'CALLBACK_BODY_TOO_LARGE'); }
        chunks.push(value);
      }
      raw = Buffer.concat(chunks).toString('utf8');
    } catch { return reply(400, 'INVALID_CALLBACK_BODY'); }
    let body: CallbackBody;
    try { body = JSON.parse(raw); } catch { return reply(400, 'INVALID_CALLBACK_BODY'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, 'INVALID_CALLBACK_BODY');
    if (!validId(body.service_id) || !authenticatedServices.includes(body.service_id)) return reply(403, 'CALLBACK_SERVICE_SCOPE_MISMATCH');
    const progress = body.event === 'ingest_progress';
    const allowedFields = progress
      ? ['service_id', 'team_id', 'version', 'event', 'wiki_id', 'knowledge_id', 'type', 'run_id', 'progress']
      : ['knowledge_id', 'service_id', 'team_id', 'version', 'type', 'status', 'summary', 'sync_error', 'timestamp', 'run_id'];
    if (Object.keys(body).some((key) => !allowedFields.includes(key)) ||
        [body.summary, body.sync_error].some((value) => value !== undefined && value !== null && typeof value !== 'string') ||
        [body.timestamp, body.run_id].some((value) => value !== undefined && typeof value !== 'string')) return reply(400, 'INVALID_CALLBACK_FIELDS');
    const id = progress ? body.wiki_id : body.knowledge_id;
    const type = progress ? 'wiki' : body.type;
    if (!validId(id) || !validId(body.team_id) || (type !== 'wiki' && type !== 'code-graph') ||
      (body.event !== undefined && !progress) || (!progress && body.status !== 'ready' && body.status !== 'failed') ||
      (progress && body.knowledge_id !== undefined && body.knowledge_id !== id) ||
      (progress && body.type !== undefined && body.type !== 'wiki')) return reply(400, 'INVALID_CALLBACK_FIELDS');
    if (typeof body.version !== 'string' || !/^(0|[1-9]\d{0,14})$/.test(body.version)) return reply(409, 'CALLBACK_GENERATION_REQUIRED');
    const eventId = c.req.header('x-knowledge-callback-id');
    const digest = createHash('sha256').update(raw).digest('hex');
    if (!eventId || !/^[a-f0-9]{64}$/.test(eventId) || eventId !== digest) return reply(400, 'CALLBACK_EVENT_ID_MISMATCH');
    const p = body.progress;
    if (progress && (!p || !isProgressPhase(p.phase) ||
      ![p.total, p.completed, p.failed, p.skipped].every((n) => Number.isSafeInteger(n) && n! >= 0) ||
      typeof p.percent !== 'number' || !Number.isFinite(p.percent) || p.percent < 0 || p.percent > 100 ||
      p.completed! + p.failed! + p.skipped! > p.total!)) return reply(400, 'INVALID_CALLBACK_PROGRESS');

    let lease: { key: string; token: string } | undefined;
    try {
      const serviceId = body.service_id;
      let entry;
      try { entry = deps.instanceRegistry.resolve(serviceId); }
      catch { return reply(404, 'CALLBACK_INSTANCE_NOT_FOUND'); }
      if (entry.instance_id !== serviceId) return reply(403, 'CALLBACK_INSTANCE_SCOPE_MISMATCH');
      let detail: (import('../../../kernel/ports/knowledge-client-port.js').WikiDetail | import('../../../kernel/ports/knowledge-client-port.js').CodeGraphDetail) & { grant_id?: string };
      try {
        const response = await fetch(`${deps.config.knowledge.baseUrl.replace(/\/$/, '')}/v3/internal/resource/verify`, {
          method: 'POST', headers: { 'Content-Type': 'application/json',
            Authorization: `Bearer ${deps.config.knowledge.authToken}`, 'x-tdai-service-id': serviceId },
          body: JSON.stringify({ type, knowledge_id: id, team_id: body.team_id, version: body.version, event_id: eventId }),
          redirect: 'error', signal: AbortSignal.timeout(Math.min(deps.config.knowledge.timeoutMs, 5000)),
        });
        const env = await response.json() as { code: number; data?: typeof detail };
        if (!response.ok || env.code !== 0 || !env.data) {
          const error = new Error('CALLBACK_VERIFY_UNAVAILABLE') as Error & { httpStatus: number };
          error.httpStatus = response.status; throw error;
        }
        detail = env.data;
      }
      catch (err) {
        const status = (err as { httpStatus?: number }).httpStatus;
        // Preserve authenticated stale vs genuine missing; authorization denial
        // must never be relabeled as stale progress or acknowledged success.
        return reply(status === 401 ? 401 : status === 403 ? 403 : status === 404 ? 404 : status === 409 ? 409 : 503,
          status === 401 || status === 403 ? 'CALLBACK_AUTHORITY_FORBIDDEN' : status === 404 ? 'CALLBACK_RESOURCE_NOT_FOUND' : status === 409 ? 'CALLBACK_STALE_GENERATION' : 'CALLBACK_RESOURCE_LOOKUP_UNAVAILABLE');
      }
      // Knowledge client attaches service-id plus Knowledge API Bearer. The lookup,
      // not body.team_id/run_id, establishes the resource's actual tenant/team/version.
      const actualId = detail && ('wiki_id' in detail ? detail.wiki_id : detail.code_graph_id);
      if (!detail || actualId !== id || detail.team_id !== body.team_id) return reply(403, 'CALLBACK_RESOURCE_SCOPE_MISMATCH');
      if (String(detail.version) !== body.version) return reply(409, 'CALLBACK_STALE_GENERATION');
      const key = JSON.stringify([serviceId, type, id]);
      const version = Number(body.version);
      const rank = progress ? { extracting: 0, merging: 1, indexing: 2 }[p!.phase as 'extracting' | 'merging' | 'indexing'] : 3;
      const percent = progress ? p!.percent! : 100;
      const claim = receiptStore().claim(key, eventId, version, !progress, rank, percent);
      const duplicate = claim.kind === 'duplicate';
      if (duplicate && progress) return reply(200, 'duplicate');
      if (claim.kind === 'stale') return reply(409, 'CALLBACK_STALE_GENERATION_OR_PROGRESS');
      if (claim.kind !== 'claimed' && !duplicate) return reply(503, 'CALLBACK_RESOURCE_BUSY');
      if (claim.kind === 'claimed') lease = { key, token: claim.token };
      // A durable receiver receipt is not an authorization cache. Terminal
      // redelivery must still pass Core's current grant/member/epoch fence,
      // including after a lost ACK; Core's own event receipt prevents rewrites.
      if (progress) {
        if (detail.status !== 'processing') return reply(409, 'CALLBACK_GENERATION_NOT_ACTIVE');
        if (!p || !isProgressPhase(p.phase)) return reply(400, 'INVALID_CALLBACK_PROGRESS');
        const phase = p.phase;
        // Use verified numeric version, not the sender's unverifiable random run_id.
        deps.ingestProgressStore.update(id, {
          phase, total: p.total!, completed: p.completed!, failed: p.failed!, skipped: p.skipped!, percent: p.percent!,
        }, body.version);
      } else {
        if (detail.status !== body.status) return reply(409, 'CALLBACK_STATUS_MISMATCH');
        if (body.status === 'ready' && !detail.service_url) return reply(409, 'CALLBACK_RESOURCE_NOT_PUBLISHABLE');
        const cred: KernelCredentials = { endpoint: entry.gateway_endpoint, apiKey: entry.api_key, instanceId: entry.instance_id, timeoutMs: deps.config.metadataRemoteTimeoutMs };
        const publication = { knowledge_id: id, type, service_url: detail.service_url || 'http://127.0.0.1/unpublished',
          name: 'name' in detail ? detail.name : detail.repo_name || detail.repo_url,
          summary: detail.summary ?? '', team_id: detail.team_id,
          ...(detail.owner_user_id ? { user_id: detail.owner_user_id } : {}),
          source_service_id: serviceId, source_version: body.version,
          callback_event_id: eventId, publication_status: body.status, grant_id: detail.grant_id };
        const env = await deps.kernelHttp.postEnvelope('/v3/knowledge/publish', {
          ...publication, ...('repo_url' in detail ? { repo_url: detail.repo_url, branch: detail.branch } : {}),
        }, cred);
        if (!env || env.code !== 0) return reply(env?.code === 409 ? 409 : env?.code === 403 ? 403 : 503, env?.message === 'PUBLICATION_WAITING_APPROVAL' ? 'CALLBACK_WAITING_APPROVAL' : env?.code === 409 ? 'CALLBACK_STALE_PUBLICATION' : env?.code === 403 ? 'CALLBACK_PUBLICATION_FORBIDDEN' : 'CALLBACK_SYNC_UNAVAILABLE');
        // Do not clear progress until ownership/version/status and upstream sync succeed.
        if (type === 'wiki') deps.ingestProgressStore.clear(id, body.version);
      }
      if (lease && !receiptStore().finish(key, eventId, lease.token, version, !progress, rank, percent)) return reply(503, 'CALLBACK_LEASE_LOST');
      return reply(200, duplicate ? 'duplicate' : 'ok');
    } catch {
      // No payload, URL, headers or upstream exception text in auth/callback logs.
      deps.logger.error('[knowledge-callback] verified callback processing failed');
      return reply(503, 'CALLBACK_PROCESSING_UNAVAILABLE');
    } finally { if (lease) receiptStore().release(lease.key, lease.token); }
  });
}
