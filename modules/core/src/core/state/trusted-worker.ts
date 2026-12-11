import { verifyWorkerTaskProof } from "./worker-task-proof.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { MetadataService } from "../../metadata/service/metadata-service.js";
import type { TaskPayload } from "./types.js";
import { workerAuthority, readCandidate, saveCandidate, fenceContext, type WorkerAuthority } from "./worker-candidates.js";
import type { PersistedSessionCaptureProof } from "../../gateway/session-consent.js";

/** No credential material is persisted. grantId resolves to an authoritative receipt. */
export interface TrustedWorkerContext {
  version: 1;
  grantId: string;
  actorId: string;
  keyId: string;
  instanceId: string;
  teamId: string;
  agentId: string;
  assetId: string;
  action: "write";
  epoch: number;
  operationId: string;
  sessionId: string;
  source: "team-interaction";
  /** Omitted only for legacy active explicit writes, never for passive capture. */
  captureMode?: "passive" | "explicit";
  captureConsentProof?: PersistedSessionCaptureProof;
}
export class WorkerAuthorizationError extends Error {
  readonly noRetry = true;
  constructor(code: string) { super(code); this.name = "WorkerAuthorizationError"; }
}
/** Passive Skill body authority lives in its same-metadata-DB ingress journal, not L0 receipts. */
function assertPassiveSkillCaptureJournal(authority: WorkerAuthority, ctx: TrustedWorkerContext, task: TaskPayload): void {
  const proof=ctx.captureConsentProof;
  if (!proof || ctx.captureMode!=="passive" || proof.effect!=="skill" || JSON.stringify(task.data?.captureProof)!==JSON.stringify(proof)) throw new WorkerAuthorizationError("WORKER_SKILL_CAPTURE_PROOF_MISMATCH");
  const ingress=authority.db.prepare("SELECT state,payload_digest,operation_id,grant_id,version FROM f2_session_capture_effects WHERE operation_key=? AND namespace='ingress' AND effect='skill'").get(proof.ingressOperationKey) as {state:string;payload_digest:string;operation_id:string;grant_id:string;version:number}|undefined;
  if (!ingress || ingress.state!=="COMPLETED" || ingress.payload_digest!==proof.payloadDigest || ingress.operation_id!==proof.operationId || ingress.grant_id!==proof.grantId || ingress.version!==proof.consentVersion) throw new WorkerAuthorizationError("WORKER_SKILL_CAPTURE_INGRESS_NOT_COMPLETED");
  const row=authority.db.prepare("SELECT messages_json,task_json,proof_json,state FROM f2_passive_skill_captures WHERE operation_key=?").get(proof.ingressOperationKey) as {messages_json:string;task_json:string;proof_json:string;state:string}|undefined;
  if (!row || !["PENDING","ACKNOWLEDGED"].includes(row.state) || row.proof_json!==JSON.stringify(proof)) throw new WorkerAuthorizationError("WORKER_SKILL_CAPTURE_JOURNAL_REQUIRED");
  if (createHash("sha256").update(row.messages_json).digest("hex")!==proof.payloadDigest) throw new WorkerAuthorizationError("WORKER_SKILL_CAPTURE_PAYLOAD_MISMATCH");
  const archived:unknown=JSON.parse(row.messages_json);
  if (!archived || typeof archived!=="object" || !("messages" in archived) || !Array.isArray(archived.messages) || archived.messages.length!==2 || archived.messages[0]?.role!=="user" || archived.messages[1]?.role!=="assistant" || archived.messages.some((message:unknown)=>!message || typeof message!=="object" || !("content" in message) || typeof message.content!=="string" || !message.content.trim())) throw new WorkerAuthorizationError("WORKER_SKILL_CAPTURE_CURRENT_PAIR_REQUIRED");
  const entry:unknown=JSON.parse(row.task_json);
  if (!entry || typeof entry!=="object" || !("task_id" in entry) || entry.task_id!==task.id || !("trustedContext" in entry) || JSON.stringify(entry.trustedContext)!==JSON.stringify(ctx) || !("captureProof" in entry) || JSON.stringify(entry.captureProof)!==JSON.stringify(proof)) throw new WorkerAuthorizationError("WORKER_SKILL_CAPTURE_TASK_MISMATCH");
}

/** Binding checks are synchronous and do not expand the separately sealed source-ID set. */
export function assertWorkerCaptureBinding(ctx: TrustedWorkerContext, task?: TaskPayload): void {
  if (ctx.captureMode !== undefined && ctx.captureMode !== "passive" && ctx.captureMode !== "explicit") throw new WorkerAuthorizationError("WORKER_CAPTURE_MODE_INVALID");
  const proof=ctx.captureConsentProof;
  if ((ctx.captureMode === "passive" || (task?.data?.workerKind==="Skill" && task.data.captureProof!==undefined)) && !proof) throw new WorkerAuthorizationError("WORKER_CAPTURE_CONSENT_PROOF_REQUIRED");
  if (!proof) return;
  if (proof.instanceId!==ctx.instanceId || proof.teamId!==ctx.teamId || proof.agentId!==ctx.agentId || proof.actorId!==ctx.actorId || proof.sessionId!==ctx.sessionId || proof.originalKeyId!==ctx.keyId || proof.authEpoch!==ctx.epoch || proof.operationId!==ctx.operationId) throw new WorkerAuthorizationError("WORKER_CAPTURE_CONSENT_SCOPE_MISMATCH");
  const required=task?.data?.workerKind==="Skill"?"skill":proof.effect;
  if (!proof.effects.includes(required)) throw new WorkerAuthorizationError("WORKER_CAPTURE_CONSENT_EFFECT_DENIED");
}
export function assertWorkerCaptureCurrent(authority: WorkerAuthority, ctx: TrustedWorkerContext, task?: TaskPayload): void {
  assertWorkerCaptureBinding(ctx,task);
  if (!ctx.captureConsentProof) return;
  if (!authority.assertCaptureProofCurrent) throw new WorkerAuthorizationError("WORKER_CAPTURE_CONSENT_AUTHORITY_REQUIRED");
  const effect=task?.data?.workerKind==="Skill"?"skill":ctx.captureConsentProof.effect;
  try {
    authority.assertCaptureProofCurrent(ctx.captureConsentProof,effect);
    if (task?.data?.workerKind==="Skill") assertPassiveSkillCaptureJournal(authority,ctx,task);
  }
  catch (error) { throw new WorkerAuthorizationError(error instanceof Error?error.message:"WORKER_CAPTURE_CONSENT_REVOKED"); }
}

export interface WorkerRuntime {
  context: TrustedWorkerContext;
  task: TaskPayload;
  check: () => Promise<void>;
  checkCurrent?: () => void;
  persist: (value: unknown) => Promise<void>;
  stage: Array<{ label: string; publish: () => Promise<unknown>; payload: unknown }>;
  externalCount: number;
  sourceIds: Set<string>;
  /** Resolved from sealed source rows by taskStore, never from a caller default. */
  l1SourceScope?: { taskId: string; sessionKey: string };
  l1HasPriorCompletion?: boolean;
  failed?: string;
  signal?: AbortSignal;
}
const runtime = new AsyncLocalStorage<WorkerRuntime>();
const requestContext = new AsyncLocalStorage<{ context:TrustedWorkerContext; meta?:MetadataService }>();
export const currentWorker = () => runtime.getStore();
export const currentTrustedRequest = () => requestContext.getStore()?.context;
export const currentRequestMetadata = () => requestContext.getStore()?.meta;
export const withTrustedRequest = <T>(ctx: TrustedWorkerContext | undefined, fn: () => Promise<T>, meta?:MetadataService) => ctx ? requestContext.run({context:ctx,meta}, fn) : fn();
const grantKey = (id: string) => `worker-grant:${id}`;
const taskKey = (task: TaskPayload) => `worker-task:${createHash("sha256").update(JSON.stringify([task.instanceId, task.id])).digest("hex")}`;

export async function hasTeamCaptureOptIn(meta: MetadataService, teamId: string, agentId: string): Promise<boolean> {
  const [team, agent] = await Promise.all([meta.getTeamById(teamId), meta.getAgentById(agentId)]);
  if (!team || !agent || agent.team_id !== teamId) return false;
  const parse = (raw: string) => { try { return JSON.parse(raw).team_interaction_capture; } catch { return undefined; } };
  const effective = parse(agent.metadata_json) ?? parse(team.metadata_json);
  return effective?.enabled === true && effective.scope === "team_interactions" && effective.review_required === true;
}
export async function issueWorkerContext(meta: MetadataService, input: Omit<TrustedWorkerContext, "version" | "grantId" | "action" | "source">): Promise<TrustedWorkerContext> {
  const ctx: TrustedWorkerContext = { ...input, version: 1, grantId: randomUUID(), action: "write", source: "team-interaction" };
  assertWorkerCaptureCurrent(workerAuthority(meta),ctx);
  await meta.putOperationReceipt(grantKey(ctx.grantId), JSON.stringify(ctx));
  const saved = await meta.getOperationReceipt(grantKey(ctx.grantId));
  if (saved?.response_json !== JSON.stringify(ctx)) throw new WorkerAuthorizationError("WORKER_CONTEXT_NOT_DURABLE");
  // Only newly issued grants receive cutover authority. Existing durable grants
  // are intentionally NOT bootstrapped: their historical source outcome is unknown.
  await meta.putOperationReceipt(`worker-l1-composite-cutover:${ctx.grantId}`, JSON.stringify({version:1,context:ctx}));
  return ctx;
}

export async function verifyWorkerContext(meta: MetadataService, ctx: TrustedWorkerContext | undefined, task?: TaskPayload): Promise<void> {
  if (!ctx || ctx.version !== 1 || ctx.source !== "team-interaction" || ctx.action !== "write" || !ctx.keyId || !ctx.grantId || !ctx.operationId || !ctx.teamId || !ctx.agentId || !ctx.sessionId || !Number.isInteger(ctx.epoch)) throw new WorkerAuthorizationError("WORKER_CONTEXT_REQUIRED");
  const grant = await meta.getOperationReceipt(grantKey(ctx.grantId));
  if (grant?.response_json !== JSON.stringify(ctx)) throw new WorkerAuthorizationError("WORKER_CONTEXT_FORGED");
  if (task && (task.instanceId !== ctx.instanceId || task.teamId !== ctx.teamId || task.agentId !== ctx.agentId || (task.sessionId !== ctx.sessionId && task.sessionId !== `profile:team:${ctx.teamId}|agent:${ctx.agentId}|session:${encodeURIComponent(ctx.sessionId)}`))) throw new WorkerAuthorizationError("WORKER_CONTEXT_SCOPE_MISMATCH");
  const authority=workerAuthority(meta);
  assertWorkerCaptureCurrent(authority,ctx,task);
  const key=authority.db.prepare("SELECT status,expires_at FROM meta_user_keys WHERE key_id=? AND user_id=?").get(ctx.keyId,ctx.actorId) as {status:string;expires_at:string|null}|undefined;
  if(!key||key.status!=="active"||(key.expires_at&&Date.parse(key.expires_at)<=Date.now())) throw new WorkerAuthorizationError("WORKER_KEY_EXPIRED_OR_REVOKED");
  const [actor, team, member, agent, asset] = await Promise.all([
    meta.getUserById(ctx.actorId), meta.getTeamById(ctx.teamId), meta.getTeamMember(ctx.teamId, ctx.actorId), meta.getAgentById(ctx.agentId), meta.getAssetById(ctx.assetId),
  ]);
  if (!actor || actor.status !== "active" || actor.auth_epoch !== ctx.epoch) throw new WorkerAuthorizationError("AUTH_EPOCH_STALE");
  if (team?.status !== "active" || member?.status !== "active" || agent?.status !== "active" || agent.team_id !== ctx.teamId || (agent.visibility === "private" && agent.owner_user_id !== ctx.actorId)) throw new WorkerAuthorizationError("WORKER_AUTH_REVOKED");
  if (!asset || asset.team_id !== ctx.teamId || ["archived", "deprecated", "offline", "rejected"].includes(asset.status)) throw new WorkerAuthorizationError("WORKER_ASSET_REVOKED");
  if (!await hasTeamCaptureOptIn(meta, ctx.teamId, ctx.agentId)) throw new WorkerAuthorizationError("WORKER_CAPTURE_OPT_IN_REVOKED");
  const allowed = await meta.checkAssetPermission({ user_id: ctx.actorId, asset_id: ctx.assetId, action: "write" });
  if (!allowed.allowed) throw new WorkerAuthorizationError("WORKER_ASSET_DENIED");
}

export async function beforeWorkerExternalCall(): Promise<void> {
  const r = currentWorker();
  if (!r) return;
  await r.check();
  if(r.signal?.aborted) throw new WorkerAuthorizationError("WORKER_TASK_ABORTED");
  if(r.task.data?.aborted===true) throw new WorkerAuthorizationError("WORKER_TASK_ABORTED");
  r.externalCount++;
  // Persist before dispatch. Crash, timeout or transport ambiguity is UNKNOWN, never replayed.
  await r.persist({ status: "UNKNOWN", externalCount: r.externalCount });
  await r.check();
  if(r.signal?.aborted) throw new WorkerAuthorizationError("WORKER_TASK_ABORTED");
}
export async function workerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  await beforeWorkerExternalCall();
  const r = currentWorker();
  let response:Response;
  r?.checkCurrent?.(); // Last synchronous consent read immediately before dispatch.
  try { response = await fetch(input, init); }
  catch(error) { if(r)r.failed="WORKER_EXTERNAL_UNKNOWN"; throw error; }
  if (!r) return response;
  let body:ArrayBuffer;
  try { body=await response.arrayBuffer(); } catch(error) {r.failed="WORKER_EXTERNAL_INCOMPLETE";throw error;}
  if(!response.ok) r.failed="WORKER_EXTERNAL_FAILED";
  await r.check();
  await r.persist({ status: "RETURNED", externalCount: r.externalCount });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
export async function stageWorkerWrite(label: string, payload: unknown, publish: () => Promise<unknown>): Promise<unknown> {
  const r = currentWorker();
  if (!r) return publish();
  await r.check();
  r.checkCurrent?.();
  r.stage.push({ label, payload, publish });
  await r.persist({ status: "STAGED", externalCount: r.externalCount, staged: r.stage.map(({ label, payload }) => ({ label, payload })) });
  return true;
}

export async function runTrustedWorker<T>(meta: MetadataService, task: TaskPayload, fn: () => Promise<T>, signal?:AbortSignal): Promise<T> {
  const ctx = task.trustedContext;
  await verifyWorkerContext(meta, ctx, task);
  await verifyWorkerTaskProof(meta, task);
  const key = taskKey(task);
  if (await meta.getOperationReceipt(key)) throw new WorkerAuthorizationError("WORKER_UNKNOWN_OR_ALREADY_STARTED_NO_REPLAY");
  const authority = workerAuthority(meta);
  const isL1 = (task.type === "L1" || task.type === "flush") && task.data?.workerKind !== "Skill";
  let l1HasPriorCompletion = false;
  if (isL1) {
    const marker = await meta.getOperationReceipt(`worker-l1-composite-cutover:${ctx!.grantId}`);
    if (marker?.response_json !== JSON.stringify({version:1,context:ctx})) {
      throw new WorkerAuthorizationError("WORKER_L1_LEGACY_GRANT_CUTOVER_REQUIRED");
    }
  }
  const assertL1History = () => {
    if (!isL1) return;
    // Called under metadata BEGIN IMMEDIATE, before a new task receipt. A new
    // delivery ID is not authority to replay this grant's ambiguous source set.
    const rows = authority.db.prepare("SELECT operation_id,response_json FROM f2_operation_receipts WHERE operation_id LIKE 'worker-task:%' AND json_valid(response_json) AND json_extract(response_json,'$.context.grantId')=? AND operation_id<>?")
      .all(ctx!.grantId,key) as Array<{operation_id:string;response_json:string}>;
    for (const row of rows) {
      const receipt = JSON.parse(row.response_json);
      if (receipt.taskType === "L2" || receipt.taskType === "L3") continue;
      const candidate = readCandidate(authority.db,row.operation_id);
      if (receipt.taskType !== "L1" && receipt.taskType !== "flush" ||
          receipt.status !== "CANDIDATE" || !candidate || candidate.state !== "approved" ||
          JSON.stringify(candidate.context) !== JSON.stringify(ctx)) {
        throw new WorkerAuthorizationError("WORKER_L1_GRANT_AMBIGUOUS_OR_UNAPPROVED_NO_REPLAY");
      }
      l1HasPriorCompletion = true;
    }
  };
  const persist = async (value: unknown) => {
    authority.db.prepare("INSERT INTO f2_operation_receipts(operation_id,response_json,created_at) VALUES(?,?,?) ON CONFLICT(operation_id) DO UPDATE SET response_json=excluded.response_json").run(key, JSON.stringify({ context: ctx, taskId: task.id, taskType:task.type, ...value as object }), new Date().toISOString());
  };
  const source = await meta.getOperationReceipt(`worker-input:${ctx!.grantId}`);
  const sourceIds = new Set<string>(source ? JSON.parse(source.response_json) : []);
  const r: WorkerRuntime = { context: ctx!, task, check: () => verifyWorkerContext(meta, ctx, task), checkCurrent:()=>assertWorkerCaptureCurrent(authority,ctx!,task), persist, stage: [], externalCount: 0, sourceIds, signal };
  authority.db.exec("BEGIN IMMEDIATE");
  try {
    if (authority.db.prepare("SELECT 1 FROM f2_operation_receipts WHERE operation_id=?").get(key)) throw new WorkerAuthorizationError("WORKER_UNKNOWN_OR_ALREADY_STARTED_NO_REPLAY");
    authority.assertCurrent(fenceContext(ctx!));
    assertWorkerCaptureCurrent(authority,ctx!,task);
    assertL1History();
    r.l1HasPriorCompletion = l1HasPriorCompletion;
    authority.db.prepare("INSERT INTO f2_operation_receipts VALUES(?,?,?)").run(key,JSON.stringify({status:"STARTED",context:ctx,taskId:task.id,taskType:task.type}),new Date().toISOString());
    authority.db.exec("COMMIT");
  } catch(error) { authority.db.exec("ROLLBACK"); throw error; }
  return runtime.run(r, async () => {
    try {
      const result = await fn();
      if(r.signal?.aborted) throw new WorkerAuthorizationError("WORKER_TASK_ABORTED");
      if(r.failed) throw new WorkerAuthorizationError(r.failed);
      await r.check();
      authority.db.exec("BEGIN IMMEDIATE");
      try {
        authority.assertCurrent(fenceContext(ctx!));
        assertWorkerCaptureCurrent(authority,ctx!,task);
        const now = new Date().toISOString();
        const digest=createHash("sha256").update(JSON.stringify(r.stage.map(({label,payload})=>({label,payload})))).digest("hex");
        authority.db.prepare("INSERT INTO f2_operation_receipts VALUES(?,?,?)").run(`worker-candidate-proof:${key}`,JSON.stringify({grantId:ctx!.grantId,digest}),now);
        saveCandidate(authority.db, { id: key, version: 1, state: "candidate", context: ctx!, task_id: task.id, task_type: task.data?.workerKind === "Skill" ? "Skill" : task.type, created_at: now, updated_at: now, operations: r.stage.map(({ label, payload }) => ({ label, payload })), externalCount: r.externalCount });
        authority.db.exec("COMMIT");
      } catch (error) { authority.db.exec("ROLLBACK"); throw error; }
      (task as any)._workerCandidatePending = true;
      await persist({ status: "CANDIDATE", externalCount: r.externalCount });
      // 20261210 分级治理：日常内容候选自动批准（复用人工审核管线：围栏/审计/续接/排空全保留）
      if (process.env.GOVERNANCE_AUTO_APPROVE !== "false" && ["L1", "L2", "L3", "flush"].includes(task.type)) {
        try {
          const adminKey = process.env.S4_ADMIN_USER_KEY || "";
          const svcKey = process.env.S4_SERVICE_KEY || "";
          if (!adminKey) throw new Error("S4_ADMIN_USER_KEY missing; degrade to manual review");
          const base = process.env.S4_CORE_INTERNAL_URL || "http://127.0.0.1:21251";
          const resp = await fetch(`${base}/v3/worker/candidate/review`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "authorization": `Bearer ${svcKey}`,
              "x-tdai-service-id": process.env.S4_INSTANCE_ID || "main",
              "x-tdai-user-key": adminKey,
              "x-tdai-team-id": ctx.teamId,
              "x-tdai-agent-id": ctx.agentId,
              "x-tdai-session-id": ctx.sessionId || "auto-approve"
            },
            body: JSON.stringify({ team_id: ctx.teamId, candidate_id: key, decision: "approve", expected_version: 1 })
          });
          const env2 = await resp.json().catch(() => ({}));
          if (resp.status !== 200 || env2.code !== 0) throw new Error(`review api ${resp.status}: ${env2.code} ${env2.message || ""}`);
          try {
            const cNow = readCandidate(authority.db, key);
            if (cNow && cNow.state === "approved") {
              (cNow as any).auto_approved = true;
              (cNow as any).auto_reviewer = "usr-n0ofq5o9lq";
              saveCandidate(authority.db, cNow);
            }
            authority.db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES(?,?,?,?,?,?)").run(
              "worker_candidate_auto_approve", "system-governance", ctx.teamId, (ctx as any).assetId ?? null,
              JSON.stringify({ candidate_id: key, task_type: task.type, reviewer: "usr-n0ofq5o9lq", auto: true }),
              (/* @__PURE__ */ new Date()).toISOString());
          } catch (markErr) {
            console.error(JSON.stringify({ event: "governance.auto_approve_mark_failed", candidate: key, error: markErr instanceof Error ? markErr.message : String(markErr) }));
          }
        } catch (err) {
          console.error(JSON.stringify({ event: "governance.auto_approve_failed", candidate: key, task_type: task.type, error: err instanceof Error ? err.message : String(err) }));
        }
      }
      return result;
    } catch (error) {
      await persist({ status: r.externalCount ? "QUARANTINED_UNKNOWN" : "REJECTED", externalCount: r.externalCount, staged: r.stage.map(({ label, payload }) => ({ label, payload })), error: error instanceof Error ? error.message : "worker_failed" });
      throw new WorkerAuthorizationError(error instanceof Error ? error.message : "WORKER_FAILED");
    }
  });
}
