import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { KnowledgeModelAttemptLedger } from "./model-attempt-ledger.js";
import { validAutoSyncExecutionLimits, type AutoSyncExecutionLimits } from "../store/auto-sync-plans.js";

export interface KnowledgeTaskScope {
  taskId: string;
  instanceId: string;
  teamId: string;
  assetId: string;
  sourceVersion: string;
}
export interface KnowledgeTrustedRuntimeOptions {
  /** Persistent Knowledge data root, never an implicit host-global directory. */
  dataDir: string;
  ledgerPath?: string;
  coreUrl?: string;
  /** Core service credential, NOT Knowledge's own inbound service key. */
  serviceBearer?: string;
  /** Dependency injection for an external transport; never changes global fetch. */
  fetch?: typeof globalThis.fetch;
}
export class KnowledgeTaskIsolationError extends Error {
  readonly isolated = true;
  readonly retryable = false;
  constructor(readonly code: string, readonly status = 403) {
    super(code);
    this.name = "KnowledgeTaskIsolationError";
  }
}
interface GrantContext {
  grantId: string; actorId: string; instanceId: string; teamId: string; assetId: string;
  operationId: string; sourceVersion: string; source: "knowledge";
  epoch: number; authEpoch: number; actions: string[];
  planId?: string; schedulerAction?: string;
  expectedAssetVersion?: number; executionLimits?: AutoSyncExecutionLimits;
}
type SchedulerModelCall = { action: "claim"; attempt_id: string; model: string; input_tokens: number; max_output_tokens: number; request_sha256: string }
  | { action: "complete"; attempt_id: string; claim_id: string; outcome: "received" | "failed" | "unknown" };
interface SchedulerCallReceipt { claim_id: string; attempt_id: string; state: "UNKNOWN" | "RECEIVED" | "FAILED"; dispatch_allowed: boolean }
interface TaskGuard { assertCurrent(): Promise<void>; signal: AbortSignal }
const generationGuards = new Map<string, TaskGuard>();
/** Installed by the real refresh producer before enqueue; removed only after worker drains. */
export function registerKnowledgeRefreshGuard(scope: Omit<KnowledgeTaskScope, "taskId">, guard: TaskGuard): () => void {
  const key = JSON.stringify([scope.instanceId, scope.assetId, scope.sourceVersion]);
  if (generationGuards.has(key)) throw new KnowledgeTaskIsolationError("KNOWLEDGE_REFRESH_GENERATION_BUSY", 409);
  generationGuards.set(key, guard); return () => { if (generationGuards.get(key) === guard) generationGuards.delete(key); };
}
interface Runtime {
  coreUrl: string;
  serviceBearer: string;
  fetch: typeof globalThis.fetch;
  ledger: KnowledgeModelAttemptLedger;
  active: number;
  closing: boolean;
  drained: Array<() => void>;
}
interface Task {
  runtime: Runtime;
  scope: Readonly<KnowledgeTaskScope>;
  grantId: string;
  scopeKey: string;
  grant?: GrantContext;
  isolation?: KnowledgeTaskIsolationError;
  closed: boolean;
}
const tasks = new AsyncLocalStorage<Task>();
let configured: Runtime | undefined;

export function configureKnowledgeTrustedRuntime(options: KnowledgeTrustedRuntimeOptions): void {
  if (configured?.active || configured?.closing) throw new KnowledgeTaskIsolationError("KNOWLEDGE_RUNTIME_BUSY", 409);
  const coreUrl = options.coreUrl ?? process.env.KNOWLEDGE_CORE_ACL_URL ?? "";
  const serviceBearer = options.serviceBearer ?? process.env.KNOWLEDGE_CORE_SERVICE_TOKEN ?? "";
  let url: URL;
  try { url = new URL(coreUrl); } catch { throw new KnowledgeTaskIsolationError("KNOWLEDGE_CORE_NOT_CONFIGURED", 503); }
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new KnowledgeTaskIsolationError("KNOWLEDGE_CORE_ENDPOINT_INVALID", 503);
  }
  if (!/^[\x21-\x7e]{16,512}$/.test(serviceBearer)) throw new KnowledgeTaskIsolationError("KNOWLEDGE_CORE_SERVICE_AUTH_REQUIRED", 503);
  const ledger = new KnowledgeModelAttemptLedger(options.dataDir, options.ledgerPath);
  configured?.ledger.close();
  configured = { coreUrl: coreUrl.replace(/\/$/, ""), serviceBearer,
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis), ledger,
    active: 0, closing: false, drained: [] };
}

/** Stop accepting work, drain existing closures, then close the durable ledger. */
export async function closeKnowledgeTrustedRuntime(): Promise<void> {
  const runtime = configured;
  if (!runtime) return;
  runtime.closing = true;
  if (runtime.active) await new Promise<void>(resolve => runtime.drained.push(resolve));
  // Multiple shutdown callers may be waiting on the same drain.
  if (configured === runtime) {
    configured = undefined;
    runtime.ledger.close();
  }
}

function isolate(task: Task, code: string, status = 403): KnowledgeTaskIsolationError {
  task.isolation ??= new KnowledgeTaskIsolationError(code, status);
  return task.isolation;
}
function currentTask(): Task {
  const task = tasks.getStore();
  if (!task) throw new KnowledgeTaskIsolationError("KNOWLEDGE_TRUSTED_TASK_REQUIRED", 503);
  if (task.isolation) throw task.isolation;
  if (task.closed) throw isolate(task, "KNOWLEDGE_TASK_ALREADY_CLOSED", 409);
  if (task.runtime.closing) throw isolate(task, "KNOWLEDGE_RUNTIME_CLOSING", 503);
  return task;
}
async function verify(task: Task, stage: "start" | "model_request" | "model_response" | "commit", modelCall?: SchedulerModelCall): Promise<SchedulerCallReceipt | undefined> {
  if (task.isolation) throw task.isolation;
  if (task.runtime.closing) throw isolate(task, "KNOWLEDGE_RUNTIME_CLOSING", 503);
  const { scope, runtime } = task;
  try {
    const localGuard = generationGuards.get(JSON.stringify([scope.instanceId, scope.assetId, scope.sourceVersion]));
    localGuard?.signal.throwIfAborted(); await localGuard?.assertCurrent();
    const response = await runtime.fetch(`${runtime.coreUrl}/v3/worker/grant/verify`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", Authorization: `Bearer ${runtime.serviceBearer}`,
        "x-tdai-service-id": scope.instanceId },
      body: JSON.stringify({ grant_id: task.grantId, team_id: scope.teamId, asset_id: scope.assetId,
        source_version: scope.sourceVersion, ...(task.grant ? { operation_id: task.grant.operationId } : {}), ...(modelCall ? { model_call: modelCall } : {}) }),
    });
    if (!response.ok) throw isolate(task, "KNOWLEDGE_GRANT_REJECTED", response.status === 401 ? 401 : response.status === 409 ? 409 : response.status === 403 ? 403 : 503);
    const result = await response.json() as { code?: number; data?: { valid?: boolean; grant_id?: string; context?: GrantContext; model_call?: SchedulerCallReceipt } };
    const grant = result.data?.context;
    if (result.code !== 0 || result.data?.valid !== true || result.data.grant_id !== task.grantId ||
        !grant || grant.grantId !== task.grantId || grant.source !== "knowledge" ||
        grant.schedulerAction === "raw_refresh" || (grant.planId !== undefined && !["code_sync", "refresh_ingest"].includes(grant.schedulerAction ?? "")) ||
        (grant.schedulerAction === "refresh_ingest" && (!grant.planId || !Number.isSafeInteger(grant.expectedAssetVersion) ||
          grant.expectedAssetVersion! < 1 || !validAutoSyncExecutionLimits(grant.executionLimits))) ||
        grant.instanceId !== scope.instanceId || grant.teamId !== scope.teamId || grant.assetId !== scope.assetId ||
        grant.sourceVersion !== scope.sourceVersion || !grant.actorId || !/^[A-Za-z0-9._:-]{8,200}$/.test(grant.operationId) ||
        !Number.isSafeInteger(grant.authEpoch) || grant.authEpoch < 1 || grant.epoch !== grant.authEpoch ||
        !Array.isArray(grant.actions) || !grant.actions.includes("write")) {
      throw isolate(task, "KNOWLEDGE_GRANT_SCOPE_MISMATCH");
    }
    if (task.grant && (grant.actorId !== task.grant.actorId || grant.authEpoch !== task.grant.authEpoch ||
        grant.operationId !== task.grant.operationId || grant.schedulerAction !== task.grant.schedulerAction ||
        grant.expectedAssetVersion !== task.grant.expectedAssetVersion || JSON.stringify(grant.executionLimits) !== JSON.stringify(task.grant.executionLimits)))
      throw isolate(task, "KNOWLEDGE_GRANT_CHANGED");
    if (grant.schedulerAction === "refresh_ingest" && !localGuard) throw isolate(task, "KNOWLEDGE_REFRESH_PRODUCER_GUARD_REQUIRED", 503);
    task.grant ??= Object.freeze({ ...grant });
    // Another concurrent extraction may have poisoned/closed the same ALS task
    // while this request was awaiting Core. Never dispatch on that stale success.
    if (task.isolation) throw task.isolation;
    if (task.closed) throw isolate(task, "KNOWLEDGE_TASK_ALREADY_CLOSED", 409);
    if (runtime.closing) throw isolate(task, "KNOWLEDGE_RUNTIME_CLOSING", 503);
    try { runtime.ledger.checked(task.scopeKey, stage); }
    catch { throw isolate(task, "KNOWLEDGE_MODEL_LEDGER_UNAVAILABLE", 503); }
    localGuard?.signal.throwIfAborted(); await localGuard?.assertCurrent();
    return result.data?.model_call;
  } catch (error) {
    if (error instanceof KnowledgeTaskIsolationError) throw error;
    throw isolate(task, "KNOWLEDGE_GRANT_AUTHORITY_UNAVAILABLE", 503);
  }
}

/** Called inside the dequeued closure, never around enqueue alone. Scope is captured by the producer. */
export async function runKnowledgeTrustedTask<T>(grantId: string, taskScope: KnowledgeTaskScope, fn: () => Promise<T>): Promise<T> {
  if (tasks.getStore()) throw new KnowledgeTaskIsolationError("KNOWLEDGE_NESTED_TASK_FORBIDDEN", 409);
  if (!configured) throw new KnowledgeTaskIsolationError("KNOWLEDGE_RUNTIME_NOT_CONFIGURED", 503);
  if (configured.closing) throw new KnowledgeTaskIsolationError("KNOWLEDGE_RUNTIME_CLOSING", 503);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(grantId) ||
      !taskScope || ![taskScope.taskId, taskScope.instanceId, taskScope.teamId, taskScope.assetId].every(x => typeof x === "string" && x.length > 0 && x.length <= 300) ||
      !/^(0|[1-9]\d{0,14})$/.test(taskScope.sourceVersion)) throw new KnowledgeTaskIsolationError("KNOWLEDGE_TASK_SCOPE_REQUIRED", 400);
  // Copy only producer selectors. No body actor/epoch/credential is trusted or persisted.
  const scope = Object.freeze({ taskId: taskScope.taskId, instanceId: taskScope.instanceId,
    teamId: taskScope.teamId, assetId: taskScope.assetId, sourceVersion: taskScope.sourceVersion });
  // Generation identity does not change with a new task ID or a reissued grant.
  const scopeKey = createHash("sha256").update(JSON.stringify([scope.instanceId, scope.assetId, scope.sourceVersion])).digest("hex");
  const task: Task = { runtime: configured, scope, grantId, scopeKey, closed: false };
  task.runtime.active++;
  try { return await tasks.run(task, async () => {
    await verify(task, "start");
    try {
      const begun = task.runtime.ledger.begin(scopeKey, scope.taskId, JSON.stringify({ ...scope, grantId }), task.grant!.operationId);
      if (!begun) throw isolate(task, task.runtime.ledger.hasUnknown(scopeKey) ? "KNOWLEDGE_MODEL_OUTCOME_UNKNOWN" : "KNOWLEDGE_TASK_REPLAY_FORBIDDEN", 409);
    } catch (error) {
      if (error instanceof KnowledgeTaskIsolationError) throw error;
      throw isolate(task, "KNOWLEDGE_MODEL_LEDGER_UNAVAILABLE", 503);
    }
    try {
      const value = await fn();
      // Sticky isolation survives best-effort business catches; no ordinary success.
      await assertKnowledgeTaskCommit();
      try { task.runtime.ledger.finish(scopeKey, "COMPLETE"); }
      catch { throw isolate(task, "KNOWLEDGE_MODEL_LEDGER_UNAVAILABLE", 503); }
      return value;
    } catch (error) {
      try { task.runtime.ledger.finish(scopeKey, "ISOLATED", task.isolation?.code ?? "KNOWLEDGE_TASK_FAILED"); }
      catch { throw isolate(task, "KNOWLEDGE_MODEL_LEDGER_UNAVAILABLE", 503); }
      throw task.isolation ?? error;
    } finally { task.closed = true; }
  }); } finally {
    task.closed = true;
    task.runtime.active--;
    if (task.runtime.active === 0) for (const resolve of task.runtime.drained.splice(0)) resolve();
  }
}

/** C must await at the actual terminal/store publication boundary, not merely after it. */
export async function assertKnowledgeTaskCommit(): Promise<void> {
  const task = currentTask();
  await verify(task, "commit");
  try {
    if (task.runtime.ledger.hasUnknown(task.scopeKey)) throw isolate(task, "KNOWLEDGE_MODEL_OUTCOME_UNKNOWN", 409);
  } catch (error) {
    if (error instanceof KnowledgeTaskIsolationError) throw error;
    throw isolate(task, "KNOWLEDGE_MODEL_LEDGER_UNAVAILABLE", 503);
  }
}

export interface KnowledgeCitationAuthority {
  readonly instanceId: string; readonly teamId: string; readonly assetId: string;
  readonly actorId: string; readonly authEpoch: number; readonly sourceVersion: string;
}
/** Metadata-only authority from the CURRENT verified worker closure; never body/project-path identity.
 * Owner/version must be resolved separately from the scoped authoritative WikiService row. */
export async function getKnowledgeCitationAuthority(): Promise<Readonly<KnowledgeCitationAuthority>> {
  await assertKnowledgeTaskCommit();
  const task = currentTask(), grant = task.grant;
  if (!grant || !grant.actorId || !Number.isSafeInteger(grant.authEpoch) || grant.authEpoch < 1 ||
      grant.instanceId !== task.scope.instanceId || grant.teamId !== task.scope.teamId || grant.assetId !== task.scope.assetId ||
      grant.sourceVersion !== task.scope.sourceVersion) throw isolate(task, "KNOWLEDGE_CITATION_AUTHORITY_UNAVAILABLE", 403);
  return Object.freeze({ instanceId: task.scope.instanceId, teamId: task.scope.teamId, assetId: task.scope.assetId,
    actorId: grant.actorId, authEpoch: grant.authEpoch, sourceVersion: task.scope.sourceVersion });
}

/** Exact SDK text-request bounds. input_tokens is deliberately a conservative full UTF8
 * request-byte upper bound, NOT an exact tokenizer estimate. Multiple output fields use MAX. */
function schedulerRequest(task: Task, request: Request, text: string): { sha256: string; model: string; inputBytesUpperBound: number; maxOutputTokens: number } {
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(text) as Record<string, unknown>; } catch { throw isolate(task, "KNOWLEDGE_MODEL_JSON_REQUIRED", 400); }
  if (!payload || Array.isArray(payload) || request.method !== "POST" || typeof payload.model !== "string" ||
      (!Array.isArray(payload.messages) && typeof payload.input !== "string" && !Array.isArray(payload.input)))
    throw isolate(task, "KNOWLEDGE_MODEL_TEXT_REQUEST_REQUIRED", 400);
  const output = [payload.max_output_tokens, payload.max_completion_tokens, payload.max_tokens].filter(x => x !== undefined);
  if (!output.length || output.some(x => !Number.isSafeInteger(x) || Number(x) < 1))
    throw isolate(task, "KNOWLEDGE_MODEL_OUTPUT_BOUND_REQUIRED", 400);
  const textOnly = (value: unknown): boolean => typeof value === "string" || value === null ||
    (Array.isArray(value) && value.every(part => part && typeof part === "object" &&
      ["text", "input_text", "output_text"].includes(String((part as Record<string, unknown>).type)) &&
      typeof (part as Record<string, unknown>).text === "string"));
  for (const list of [payload.messages, payload.input]) if (Array.isArray(list) && list.some(item => !item || typeof item !== "object" || !textOnly((item as Record<string, unknown>).content)))
    throw isolate(task, "KNOWLEDGE_MODEL_OPAQUE_OR_MULTIMODAL_REJECTED", 400);
  const bound = { sha256: createHash("sha256").update(JSON.stringify({ url: request.url, method: request.method, body: text })).digest("hex"),
    model: payload.model, inputBytesUpperBound: Math.max(1, Buffer.byteLength(text)), maxOutputTokens: Math.max(...output.map(Number)) };
  const limits = task.grant?.executionLimits;
  if (!limits || !limits.allowed_models.includes(bound.model) || bound.inputBytesUpperBound > limits.max_input_tokens_per_call ||
      bound.maxOutputTokens > limits.max_output_tokens_per_call) throw isolate(task, "KNOWLEDGE_MODEL_EXECUTION_BOUND_EXCEEDED", 403);
  return bound;
}
async function schedulerModelFetch(task: Task, input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], transport: typeof fetch): Promise<Response> {
  const request = new Request(input, init), text = await request.clone().text();
  if (Buffer.byteLength(text) > 1000000) throw isolate(task, "KNOWLEDGE_MODEL_REQUEST_LIMIT", 413);
  const bound = schedulerRequest(task, request, text);
  let attempt: { attemptNo: number; attemptId: string };
  try { attempt = task.runtime.ledger.reserveSchedulerCall(task.scopeKey, bound); }
  catch { throw isolate(task, "KNOWLEDGE_MODEL_REQUEST_REPLAY_OR_UNKNOWN", 409); }
  try {
    const claim = await verify(task, "model_request", { action: "claim", attempt_id: attempt.attemptId, model: bound.model,
      input_tokens: bound.inputBytesUpperBound, max_output_tokens: bound.maxOutputTokens, request_sha256: bound.sha256 });
    if (!claim || claim.attempt_id !== attempt.attemptId || !/^[0-9a-f-]{36}$/i.test(claim.claim_id) ||
        claim.state !== "UNKNOWN" || claim.dispatch_allowed !== true) throw isolate(task, "KNOWLEDGE_MODEL_DISPATCH_ALREADY_CLAIMED", 409);
    task.runtime.ledger.schedulerClaimed(task.scopeKey, attempt.attemptNo, claim.claim_id);
    // Core credential exists only in verify(); never add it to the model SDK request.
    const local = generationGuards.get(JSON.stringify([task.scope.instanceId, task.scope.assetId, task.scope.sourceVersion]));
    const signal = local ? AbortSignal.any([request.signal, local.signal]) : request.signal;
    const response = await transport(request, { redirect: "error", signal });
    const bytes = await response.arrayBuffer();
    const receipt = await verify(task, "model_response", { action: "complete", attempt_id: attempt.attemptId,
      claim_id: claim.claim_id, outcome: response.ok ? "received" : "failed" });
    const expected = response.ok ? "RECEIVED" : "FAILED";
    if (!receipt || receipt.claim_id !== claim.claim_id || receipt.attempt_id !== attempt.attemptId || receipt.state !== expected)
      throw isolate(task, "KNOWLEDGE_MODEL_COMPLETION_ACK_INVALID", 409);
    task.runtime.ledger.schedulerCompleted(task.scopeKey, attempt.attemptNo, expected);
    if (!response.ok) throw isolate(task, "KNOWLEDGE_MODEL_RESPONSE_FAILED", 502);
    return new Response([204, 205, 304].includes(response.status) ? null : bytes,
      { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch (error) {
    if (error instanceof KnowledgeTaskIsolationError) throw error;
    // Local and authoritative UNKNOWN remain charged on lost claim/completion ACK or transport ambiguity.
    throw isolate(task, "KNOWLEDGE_MODEL_OUTCOME_UNKNOWN", 409);
  }
}

/** Provider-local transport: one durable UNKNOWN before EACH actual SDK HTTP request. */
export function createKnowledgeGuardedModelFetch(transport: typeof globalThis.fetch = globalThis.fetch.bind(globalThis)): typeof globalThis.fetch {
  return async (input, init) => {
    const task = currentTask();
    await verify(task, "model_request");
    if (task.grant?.schedulerAction === "refresh_ingest") return schedulerModelFetch(task, input, init, transport);
    let attempt: number;
    try { attempt = task.runtime.ledger.reserve(task.scopeKey); }
    catch { throw isolate(task, "KNOWLEDGE_MODEL_LEDGER_UNAVAILABLE", 503); }
    try {
      // Dispatch is irreversible. Redirects are forbidden rather than issuing unguarded HTTP.
      const response = await transport(input, { ...init, redirect: "error" });
      await verify(task, "model_response");
      // Buffer the full response, including SSE, before releasing model bytes to the SDK.
      // Wiki chat already waits for the entire stream; this also gates late revocation.
      const bytes = await response.arrayBuffer();
      await verify(task, "model_response");
      task.runtime.ledger.received(task.scopeKey, attempt);
      return new Response(response.status === 204 || response.status === 205 || response.status === 304 ? null : bytes,
        { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      if (error instanceof KnowledgeTaskIsolationError) throw error;
      // Never silently retry an ambiguously sent request, including ordinary network errors.
      throw isolate(task, "KNOWLEDGE_MODEL_OUTCOME_UNKNOWN", 409);
    }
  };
}

/** Poison best-effort callers too: a model/SDK failure cannot become ordinary success. */
export function isolateKnowledgeModelFailure(): KnowledgeTaskIsolationError {
  return isolate(currentTask(), "KNOWLEDGE_MODEL_RESPONSE_FAILED", 502);
}

/** Gate chat completion even when the SDK consumes a stream after fetch resolves. */
export async function assertKnowledgeModelResponse(): Promise<void> {
  await verify(currentTask(), "model_response");
}
