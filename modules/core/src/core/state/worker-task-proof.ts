import { createHash } from "node:crypto";
import type { TaskPayload } from "./types.js";
import type { MetadataService } from "../../metadata/service/metadata-service.js";
import { WorkerAuthorizationError, assertWorkerCaptureCurrent } from "./trusted-worker.js";
import { workerAuthority } from "./worker-candidates.js";

export function workerTaskDigest(task: TaskPayload): string {
  return createHash("sha256").update(JSON.stringify({id:task.id,type:task.type,instanceId:task.instanceId,sessionId:task.sessionId,teamId:task.teamId,agentId:task.agentId,trustedContext:task.trustedContext,data:task.data})).digest("hex");
}
export async function sealWorkerTask(meta: MetadataService, task: TaskPayload): Promise<TaskPayload> {
  const ctx=task.trustedContext;
  if(!ctx) throw new WorkerAuthorizationError("WORKER_CONTEXT_REQUIRED");
  const grant=await meta.getOperationReceipt(`worker-grant:${ctx.grantId}`);
  if(grant?.response_json!==JSON.stringify(ctx)) throw new WorkerAuthorizationError("WORKER_CONTEXT_FORGED");
  assertWorkerCaptureCurrent(workerAuthority(meta),ctx,task);
  if (ctx.captureConsentProof && task.data?.workerKind!=="Skill") {
    const source=await meta.getOperationReceipt(`worker-input:${ctx.grantId}`);
    if (!source) throw new WorkerAuthorizationError("WORKER_CAPTURE_SOURCE_RECEIPT_REQUIRED");
    const ids:unknown=JSON.parse(source.response_json);
    if (!Array.isArray(ids) || !ids.length || ids.some(id=>typeof id!=="string" || !id) || new Set(ids).size!==ids.length) throw new WorkerAuthorizationError("WORKER_CAPTURE_SOURCE_RECEIPT_INVALID");
    task={...task,data:{...task.data,captureRootOperationId:ctx.captureConsentProof.operationId,captureSourceDigest:createHash("sha256").update(source.response_json).digest("hex")}};
  }
  const digest=workerTaskDigest(task);
  const key=`worker-task-proof:${digest}`;
  await meta.putOperationReceipt(key,JSON.stringify({digest,grantId:ctx.grantId}));
  return {...task,proof:digest};
}
export async function verifyWorkerTaskProof(meta: MetadataService, task: TaskPayload): Promise<void> {
  const ctx=task.trustedContext;
  if(!ctx) throw new WorkerAuthorizationError("WORKER_CONTEXT_REQUIRED");
  assertWorkerCaptureCurrent(workerAuthority(meta),ctx,task);
  if (ctx.captureConsentProof && task.data?.workerKind!=="Skill") {
    const source=await meta.getOperationReceipt(`worker-input:${ctx.grantId}`);
    if (!source || task.data?.captureRootOperationId!==ctx.captureConsentProof.operationId || task.data?.captureSourceDigest!==createHash("sha256").update(source.response_json).digest("hex")) throw new WorkerAuthorizationError("WORKER_CAPTURE_SOURCE_PROOF_MISMATCH");
  }
  const digest=workerTaskDigest(task);
  if(task.proof!==digest) throw new WorkerAuthorizationError("WORKER_TASK_PROOF_INVALID");
  const record=await meta.getOperationReceipt(`worker-task-proof:${digest}`);
  if(record?.response_json!==JSON.stringify({digest,grantId:ctx.grantId})) throw new WorkerAuthorizationError("WORKER_TASK_PROOF_MISSING");
}
