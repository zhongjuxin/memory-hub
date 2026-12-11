import type { DatabaseSync } from "node:sqlite";
import type { MetadataService } from "../../metadata/service/metadata-service.js";
import { assertWorkerCaptureCurrent, verifyWorkerContext, WorkerAuthorizationError, type TrustedWorkerContext } from "./trusted-worker.js";
import type { IStateBackend, TaskPayload } from "./types.js";
import { sealWorkerTask } from "./worker-task-proof.js";
import { workerAuthority, readCandidate } from "./worker-candidates.js";

export function initWorkerOutbox(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS f2_memory_worker_outbox (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, document_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', created_at_ms INTEGER NOT NULL)`);
}
/** Caller owns the synchronous memoryDB transaction containing the source write. */
export function captureWorkerOutbox(db: DatabaseSync, context: TrustedWorkerContext, sourceIds: string[], rounds: number): void {
  if (!sourceIds.length || rounds < 1) return;
  db.prepare("INSERT INTO f2_memory_worker_outbox VALUES(?,'capture',?,'pending',?) ON CONFLICT(id) DO NOTHING")
    .run(`capture:${context.grantId}`, JSON.stringify({context,sourceIds,rounds}), Date.now());
}
export function continuationTask(c: {task_type:string;task_id:string;context:TrustedWorkerContext}): TaskPayload | undefined {
  const type=c.task_type==="L1"||c.task_type==="flush"?"L2":c.task_type==="L2"?"L3":undefined;
  if(!type)return;
  const ctx=c.context;
  return {id:`${type}-approved-${c.task_id}`,type,instanceId:ctx.instanceId,teamId:ctx.teamId,agentId:ctx.agentId,
    sessionId:`profile:team:${ctx.teamId}|agent:${ctx.agentId}|session:${encodeURIComponent(ctx.sessionId)}`,
    priority:1,createdAt:Date.now(),trustedContext:ctx,data:{instanceId:ctx.instanceId,teamId:ctx.teamId,agentId:ctx.agentId,userId:ctx.actorId}};
}
export function approvalWorkerOutbox(db: DatabaseSync, candidateId: string, task: TaskPayload): void {
  db.prepare("INSERT INTO f2_memory_worker_outbox VALUES(?,'continuation',?,'pending',?) ON CONFLICT(id) DO NOTHING")
    .run(`approval:${candidateId}`,JSON.stringify({candidateId,task}),Date.now());
}
const drains = new WeakMap<DatabaseSync, Promise<number>>();
/** At-least-once handoff to a durable, stable-ID deduplicating queue. Never runs a model. */
export function drainWorkerOutbox(db: DatabaseSync, meta: MetadataService,
  notify: (ctx:TrustedWorkerContext,rounds:number)=>Promise<void>, backend?:IStateBackend): Promise<number> {
  const active=drains.get(db);if(active)return active;
  const run=(async()=>{
    initWorkerOutbox(db);let count=0;
    for(const row of db.prepare("SELECT id,kind,document_json FROM f2_memory_worker_outbox WHERE state='pending' ORDER BY rowid").all() as Array<{id:string;kind:string;document_json:string}>) {
      const value=JSON.parse(row.document_json);
      if(row.kind==="capture") {
        const context=value.context as TrustedWorkerContext;
        const authority=workerAuthority(meta);
        try {await verifyWorkerContext(meta,context);}
        catch(error) {db.prepare("UPDATE f2_memory_worker_outbox SET state='quarantined' WHERE id=? AND state='pending'").run(row.id);throw error;}
        await meta.putOperationReceipt(`worker-input:${context.grantId}`,JSON.stringify(value.sourceIds));
        const source=await meta.getOperationReceipt(`worker-input:${context.grantId}`);
        if (source?.response_json!==JSON.stringify(value.sourceIds)) throw new WorkerAuthorizationError("WORKER_CAPTURE_SOURCE_RECEIPT_CONFLICT");
        try {assertWorkerCaptureCurrent(authority,context);}
        catch(error) {db.prepare("UPDATE f2_memory_worker_outbox SET state='quarantined' WHERE id=? AND state='pending'").run(row.id);throw error;}
        await notify(context,value.rounds);
      } else {
        const candidate=readCandidate(workerAuthority(meta).db,value.candidateId);
        if(candidate?.state!=="approved")continue;
        if(!backend)continue;
        const task=await sealWorkerTask(meta,value.task as TaskPayload);
        if (!task.trustedContext) throw new WorkerAuthorizationError("WORKER_CONTEXT_REQUIRED");
        assertWorkerCaptureCurrent(workerAuthority(meta),task.trustedContext,task);
        await backend.enqueueTask(task);
      }
      db.prepare("UPDATE f2_memory_worker_outbox SET state='sent' WHERE id=? AND state='pending'").run(row.id);count++;
    }
    return count;
  })();drains.set(db,run);void run.finally(()=>drains.delete(db)).catch(()=>{});return run;
}
