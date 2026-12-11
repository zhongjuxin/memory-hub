/**
 * Status callback — notify TMC when wiki/code-graph ingest/sync completes.
 *
 * Flow:
 *   1. Async ingest/sync finishes (ready or failed)
 *   2. If ready: auto-generate summary (wiki via LLM, code-graph via template)
 *   3. HTTP POST to TMC_CALLBACK_URL with {knowledge_id, type, status, summary, ...}
 *   4. Persist immutable payload bytes and retry only idempotent HTTP delivery
 *
 * When TMC_CALLBACK_URL is empty, all callbacks are skipped (no-op).
 *
 * Progress and terminal callbacks use the same durable delivery mechanism.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { CallbackOutbox } from './store/types.js';
import type { LlmConfig } from "./config.js";
import type { IngestProgress, ProgressFn } from "./engines/wiki/manager.js";

const TAG = "[callback]";
// Dispatcher retries immutable HTTP payload bytes only. It never calls a worker/model.
const dispatchers = new WeakMap<CallbackOutbox, ReturnType<typeof setInterval>>();
const activeDrains = new WeakSet<CallbackOutbox>();
const drainWaiters = new WeakMap<CallbackOutbox, Array<() => void>>();

export function startCallbackDispatcher(outbox: CallbackOutbox): void {
  if (dispatchers.has(outbox)) return;
  const timer = setInterval(() => { void drainCallbackOutbox(outbox).catch(() => console.warn(`${TAG} durable dispatch unavailable`)); }, 1000);
  timer.unref();
  dispatchers.set(outbox, timer);
  void drainCallbackOutbox(outbox).catch(() => console.warn(`${TAG} durable dispatch unavailable`));
}
export function stopCallbackDispatcher(outbox: CallbackOutbox): void {
  const timer = dispatchers.get(outbox); if (timer) clearInterval(timer); dispatchers.delete(outbox);
}
/** Stop scheduling, then wait for the current HTTP attempt/lease settlement. */
export async function shutdownCallbackDispatcher(outbox: CallbackOutbox): Promise<void> {
  stopCallbackDispatcher(outbox);
  if (activeDrains.has(outbox)) await new Promise<void>(resolve => {
    const waiters = drainWaiters.get(outbox) ?? []; waiters.push(resolve); drainWaiters.set(outbox, waiters);
  });
}
export async function drainCallbackOutbox(outbox: CallbackOutbox): Promise<void> {
  if (activeDrains.has(outbox)) return;
  activeDrains.add(outbox);
  try {
  const lease = randomUUID();
  // Claim one at a time: the lease cannot expire while earlier requests in a batch run.
  for (let count = 0; count < 20; count++) {
    const row = outbox.claimCallbacks(Date.now(), lease, 1)[0];
    if (!row) return;
    try {
      const payload = JSON.parse(row.body) as StatusCallbackPayload | IngestProgressCallback;
      const request = callbackRequest(row.targetUrl, payload);
      if (createHash('sha256').update(row.body).digest('hex') !== row.eventId) throw new Error('OUTBOX_DIGEST_MISMATCH');
      const resp = await fetch(request.url, { method: 'POST', headers: { ...request.headers,
        'x-knowledge-callback-id': row.eventId }, body: row.body, redirect: 'error', signal: AbortSignal.timeout(5000) });
      let waitingApproval = false;
      if (resp.ok) await resp.body?.cancel();
      else {
        try { const reply = await resp.json() as { message?: string }; waitingApproval = reply.message === 'CALLBACK_WAITING_APPROVAL'; } catch { /* non-JSON error remains retryable */ }
      }
      // Retry transient/unavailable/auth configuration failures; keep poison records for audit.
      const rejected = [400, 403, 404, 409, 413].includes(resp.status);
      outbox.settleCallback(row.eventId, lease, resp.ok ? 'delivered' : waitingApproval ? 'waiting_approval' : rejected ? 'rejected' : 'pending',
        resp.ok ? undefined : `HTTP_${resp.status}`);
    } catch {
      outbox.settleCallback(row.eventId, lease, 'pending', 'DELIVERY_UNAVAILABLE');
    }
  }
  } finally { activeDrains.delete(outbox); for (const resolve of drainWaiters.get(outbox) ?? []) resolve(); drainWaiters.delete(outbox); }
}

export interface StatusCallbackPayload {
  knowledge_id: string;
  /** Owning tenant (001 multi-tenancy) = x-tdai-service-id; lets TMC scope the status update. */
  service_id?: string;
  team_id?: string;
  /** Captured task generation, never obtained by re-reading the current row at send time. */
  version?: string;
  type: "wiki" | "code-graph";
  status: "ready" | "failed";
  summary: string | null;
  sync_error: string | null;
  timestamp: string;
  /** 与本次 ingest 进度回调同一代际；Panel 用以拒绝 clear 后的迟到 progress */
  run_id?: string;
}

export interface IngestProgressCallback {
  wiki_id: string;
  service_id: string;
  team_id: string;
  version?: string;
  event: "ingest_progress";
  progress: IngestProgress;
  /** 单次 ingest 代际 id；与终态 callback 的 run_id 一致 */
  run_id?: string;
}

export interface CallbackConfig {
  tmcCallbackUrl: string;
  /** Dedicated callback-only token, never reuse KNOWLEDGE_SERVICE_KEY. */
  callbackToken?: string;
  outbox: CallbackOutbox;
}

function callbackRequest(baseUrl: string, payload: StatusCallbackPayload | IngestProgressCallback, token?: string) {
  const secret = token ?? process.env.KNOWLEDGE_CALLBACK_TOKEN ?? '';
  if (!/^[\x21-\x7e]{32,512}$/.test(secret)) throw new Error('CALLBACK_AUTH_NOT_CONFIGURED');
  const url = new URL(baseUrl);
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('CALLBACK_REQUIRES_HTTPS_OR_LOOPBACK');
  }
  if (!payload.service_id || !payload.team_id || !/^(0|[1-9]\d{0,14})$/.test(payload.version ?? '')) {
    throw new Error('CALLBACK_GENERATION_REQUIRED');
  }
  const body = JSON.stringify(payload);
  // Stable across retries; no token appears in the body, URL, event ID or logs.
  const eventId = createHash('sha256').update(body).digest('hex');
  return {
    url: `${baseUrl.replace(/\/$/, '')}/api/v1/knowledge/status-callback`, body,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}`, 'x-knowledge-callback-id': eventId },
  };
}

/**
 * Persist a status callback and run an idempotent delivery pass.
 * Production terminal events use store.commitBuild so state+event are atomic;
 * this helper is only for already-persisted administrative delivery producers.
 */
export async function callbackTMC(
  payload: StatusCallbackPayload,
  config: CallbackConfig,
): Promise<void> {
  if (!config.tmcCallbackUrl) {
    return; // no-op when unconfigured
  }

  config.outbox.enqueueCallback(config.tmcCallbackUrl, payload);
  startCallbackDispatcher(config.outbox);
  await drainCallbackOutbox(config.outbox);
}

/** Progress also uses durable delivery; it cannot make a terminal generation active. */
export function sendProgressCallback(tmcCallbackUrl: string, payload: IngestProgressCallback, outbox: CallbackOutbox): void {
  if (!tmcCallbackUrl) return;
  outbox.enqueueCallback(tmcCallbackUrl, payload);
  startCallbackDispatcher(outbox);
}

/** Build an onProgress fn that POSTs ingest_progress to TMC/Panel. */
export function buildProgressFn(
  tmcCallbackUrl: string,
  wikiId: string,
  serviceId: string,
  teamId: string,
  runId: string | undefined,
  version: string | undefined,
  outbox: CallbackOutbox,
): ProgressFn {
  return (progress) => {
    sendProgressCallback(tmcCallbackUrl, {
      wiki_id: wikiId,
      service_id: serviceId,
      team_id: teamId,
      version,
      event: "ingest_progress",
      progress,
      ...(runId ? { run_id: runId } : {}),
    }, outbox);
  };
}

// ═══════════════════════════════════════════════════════════════════════
//  Summary generation
// ═══════════════════════════════════════════════════════════════════════

/**
 * Generate wiki summary via LLM.
 * Reads page titles + descriptions, asks LLM for a ≤100 char Chinese summary.
 * 复用 createLlmClient（自动走正确协议 openai/anthropic + Langfuse 追踪 + 超时处理）。
 */
import { createLlmClient } from "./engines/wiki/ingest-v2/llm.js";

export async function generateWikiSummary(
  wikiId: string,
  name: string,
  pages: Array<{ title: string; description?: string }>,
  llm: LlmConfig,
): Promise<string> {
  if (pages.length === 0) {
    console.warn(`${TAG} wiki summary skipped: no pages for ${wikiId}`);
    return "";
  }

  const pageList = pages
    .slice(0, 20) // limit to avoid token overflow
    .map((p) => `- ${p.title}${p.description ? `: ${p.description.slice(0, 80)}` : ""}`)
    .join("\n");

  const prompt = `请为以下知识库生成一个不超过100字的中文摘要，描述它的主要内容和用途。只输出摘要文本，不要输出其他内容。

知识库名称：${name}
包含的页面：
${pageList}`;

  console.info(`${TAG} wiki summary LLM call start for ${wikiId} (model=${llm.model}, protocol=${llm.protocol}, pages=${pages.length})`);
  try {
    const client = createLlmClient(llm);
    const text = await client.chat({
      system: "你是一个知识库摘要生成器。只输出摘要文本，不要输出其他内容。",
      prompt,
      maxOutputTokens: 1024,
      temperature: 0.3,
      label: `wiki-summary`,
    });
    const result = text.slice(0, 256); // enforce ≤256 char limit
    console.info(`${TAG} wiki summary LLM call done for ${wikiId} (len=${result.length}, empty=${result.length === 0})`);
    return result;
  } catch (err) {
    console.error(`${TAG} wiki summary generation failed for ${wikiId}:`, err);
    return "";
  }
}

/**
 * Generate code-graph summary via template (no LLM call).
 * Format: "{repo_name}（{branch}）- {files} 个文件、{nodes} 个符号节点"
 */
export function generateCodeGraphSummary(
  repoName: string,
  branch: string,
  stats: { files: number; nodes: number; edges: number } | null,
): string {
  if (!stats) {
    return `${repoName}（${branch}）`;
  }
  return `${repoName}（${branch}）- ${stats.files} 个文件、${stats.nodes} 个符号节点`.slice(0, 256);
}
