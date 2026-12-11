/** Passive current-turn capture: body/archive/task commit in the consent authority's SQLite transaction. */
import {createHash} from "node:crypto";
import type {DatabaseSync} from "node:sqlite";
import type {MetadataService} from "../../../metadata/service/metadata-service.js";
import {assertPersistedCaptureProofCurrent,type PersistedSessionCaptureProof} from "../../../gateway/session-consent.js";
import type {AgentTuple,BufferedMessages,SkillTaskEntry} from "./buffer-storage.js";
import type {TaskPayload} from "../../state/types.js";
import {workerTaskDigest} from "../../state/worker-task-proof.js";
import {WorkerAuthorizationError} from "../../state/trusted-worker.js";

export const PASSIVE_SKILL_ARCHIVE_PREFIX="passive-skill:";
/** Wake-up only; UNKNOWN/started worker receipts are never dispatched again. */
export async function recoverPassiveSkillSignals(metadata: MetadataService, queue: import("./agent-task-queue.js").ISkillAgentTaskQueue): Promise<number> {
 const journal=new PassiveSkillCaptureJournal(metadata);let count=0;for(const agent of journal.pendingAgents()){await queue.enqueueAgent(agent);count++;}return count;
}
export type PassiveSkillCaptureProof = PersistedSessionCaptureProof;
interface CaptureRow {operation_key:string;agent_json:string;archive_key:string;messages_json:string;task_json:string;proof_json:string;state:string;created_at_ms:number}
const registeredJournals = new Map<DatabaseSync, PassiveSkillCaptureJournal>();
export function registeredPassiveSkillAgents(): AgentTuple[] { const out: AgentTuple[]=[]; for (const journal of registeredJournals.values()) { try { out.push(...journal.pendingAgents()); } catch { /* closed authority is not a dispatch source */ } } return out; }

export class PassiveSkillCaptureJournal {
 readonly db:DatabaseSync;
 constructor(private readonly metadata:MetadataService){this.db=metadata.getWorkerFenceAuthority().db;this.db.exec(`CREATE TABLE IF NOT EXISTS f2_passive_skill_captures(
 operation_key TEXT PRIMARY KEY,agent_key TEXT NOT NULL,agent_json TEXT NOT NULL,archive_key TEXT NOT NULL UNIQUE,
 messages_json TEXT NOT NULL,task_json TEXT NOT NULL,proof_json TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN('PENDING','ACKNOWLEDGED','QUARANTINED')),created_at_ms INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS f2_passive_skill_agent_pending ON f2_passive_skill_captures(agent_key,state,created_at_ms);`);registeredJournals.set(this.db,this);}
 private key(agent:AgentTuple):string{return JSON.stringify([agent.instance_id,agent.space_id,agent.user_id,agent.team_id,agent.agent_id]);}
 private valid(row:CaptureRow):boolean{try{const capture=JSON.parse(row.proof_json) as PassiveSkillCaptureProof,proof=capture;assertPersistedCaptureProofCurrent(this.metadata,proof,"skill");const receipt=this.db.prepare("SELECT state,payload_digest FROM f2_session_capture_effects WHERE operation_key=? AND namespace='ingress' AND effect='skill'").get(capture.ingressOperationKey);return receipt?.state==="COMPLETED"&&receipt.payload_digest===capture.payloadDigest&&createHash("sha256").update(row.messages_json).digest("hex")===capture.payloadDigest;}catch{return false;}}
 /** MUST run synchronously inside commitSessionCapture final metadata transaction. */
 commit(agent:AgentTuple,capture:PersistedSessionCaptureProof,messages:BufferedMessages,entry:SkillTaskEntry,task:TaskPayload):void{
  const proof=capture;
  if(createHash("sha256").update(JSON.stringify(messages)).digest("hex")!==capture.payloadDigest)throw new WorkerAuthorizationError("PASSIVE_SKILL_PAYLOAD_DIGEST_MISMATCH");
  // The caller is commitSessionCapture sync callback; all statements share its metadata DB transaction.
  assertPersistedCaptureProofCurrent(this.metadata,proof,"skill");
  if(capture.effect!=="skill"||proof.actorId!==agent.user_id||proof.teamId!==agent.team_id||proof.agentId!==agent.agent_id||proof.instanceId!==agent.instance_id||proof.operationId!==task.trustedContext?.operationId)throw new WorkerAuthorizationError("PASSIVE_SKILL_PROOF_SCOPE_MISMATCH");
  const receipt=this.db.prepare("SELECT state,payload_digest FROM f2_session_capture_effects WHERE operation_key=? AND namespace='ingress' AND effect='skill'").get(capture.ingressOperationKey);
  if(receipt?.state!=="UNKNOWN"||receipt.payload_digest!==capture.payloadDigest)throw new WorkerAuthorizationError("PASSIVE_SKILL_INGRESS_CLAIM_REQUIRED");
  const digest=workerTaskDigest(task);if(task.proof!==digest||entry.proof!==digest)throw new WorkerAuthorizationError("PASSIVE_SKILL_TASK_DIGEST_MISMATCH");
  const context=task.trustedContext!;
  if(context.keyId!==proof.originalKeyId||context.epoch!==proof.authEpoch||context.sessionId!==proof.sessionId||context.assetId!==`chat_memory-${proof.teamId}-${proof.agentId}`||context.action!=="write"||context.source!=="team-interaction")throw new WorkerAuthorizationError("PASSIVE_SKILL_WORKER_GRANT_SCOPE_MISMATCH");
  this.db.prepare("INSERT INTO f2_operation_receipts(operation_id,response_json,created_at) VALUES(?,?,?)").run(`worker-grant:${context.grantId}`,JSON.stringify(context),new Date().toISOString());
  this.db.prepare("INSERT INTO f2_operation_receipts(operation_id,response_json,created_at) VALUES(?,?,?)").run(`worker-task-proof:${digest}`,JSON.stringify({digest,grantId:task.trustedContext!.grantId}),new Date().toISOString());
  this.db.prepare("INSERT INTO f2_passive_skill_captures(operation_key,agent_key,agent_json,archive_key,messages_json,task_json,proof_json,state,created_at_ms) VALUES(?,?,?,?,?,?,?,'PENDING',?)").run(capture.ingressOperationKey,this.key(agent),JSON.stringify(agent),entry.archive_key,JSON.stringify(messages),JSON.stringify(entry),JSON.stringify(capture),entry.archived_at_ms);
 }
 readTasks(agent:AgentTuple):SkillTaskEntry[]{const rows=this.db.prepare("SELECT * FROM f2_passive_skill_captures WHERE agent_key=? AND state='PENDING' ORDER BY created_at_ms,operation_key").all(this.key(agent)) as unknown as CaptureRow[];return rows.filter(row=>this.valid(row)).map(row=>JSON.parse(row.task_json) as SkillTaskEntry);}
 readArchive(key:string):BufferedMessages|null{const row=this.db.prepare("SELECT * FROM f2_passive_skill_captures WHERE archive_key=? AND state='PENDING'").get(key) as unknown as CaptureRow|undefined;return row&&this.valid(row)?JSON.parse(row.messages_json) as BufferedMessages:null;}
 updateTasks(agent:AgentTuple,tasks:SkillTaskEntry[]):void{const retained=new Map(tasks.filter(task=>task.archive_key.startsWith(PASSIVE_SKILL_ARCHIVE_PREFIX)).map(task=>[task.task_id,task]));const rows=this.db.prepare("SELECT * FROM f2_passive_skill_captures WHERE agent_key=? AND state='PENDING'").all(this.key(agent)) as unknown as CaptureRow[];for(const row of rows){const old=JSON.parse(row.task_json) as SkillTaskEntry,updated=retained.get(old.task_id);if(updated){if(updated.proof!==old.proof||JSON.stringify(updated.trustedContext)!==JSON.stringify(old.trustedContext)||JSON.stringify(updated.captureProof)!==JSON.stringify(old.captureProof))throw new WorkerAuthorizationError("PASSIVE_SKILL_TASK_AUTHORITY_IMMUTABLE");this.db.prepare("UPDATE f2_passive_skill_captures SET task_json=? WHERE operation_key=?").run(JSON.stringify(updated),row.operation_key);}else this.db.prepare("UPDATE f2_passive_skill_captures SET state='ACKNOWLEDGED' WHERE operation_key=?").run(row.operation_key);}}
 /** Read-only cold-snapshot observations, no state repair or UNKNOWN replay. */
 getLifecycleCounts(): { pending: number; acknowledged: number; quarantined: number; eligibleUnclaimed: number; authorityHidden: number; claimedUnknown: number; claimedOther: number } {
  const counts={pending:0,acknowledged:0,quarantined:0,eligibleUnclaimed:0,authorityHidden:0,claimedUnknown:0,claimedOther:0};
  const rows=this.db.prepare("SELECT * FROM f2_passive_skill_captures ORDER BY operation_key").all() as unknown as CaptureRow[];
  for(const row of rows){
   if(row.state==="ACKNOWLEDGED"){counts.acknowledged++;continue;}
   if(row.state==="QUARANTINED"){counts.quarantined++;continue;}
   counts.pending++;
   if(!this.valid(row)){counts.authorityHidden++;continue;}
   const task=JSON.parse(row.task_json) as SkillTaskEntry;
   const agent=JSON.parse(row.agent_json) as AgentTuple;
   const key=`worker-task:${createHash("sha256").update(JSON.stringify([agent.instance_id,task.task_id])).digest("hex")}`;
   const claimed=this.db.prepare("SELECT response_json FROM f2_operation_receipts WHERE operation_id=?").get(key);
   if(!claimed){counts.eligibleUnclaimed++;continue;}
   let state="INVALID";try{const receipt=JSON.parse(String(claimed.response_json));state=String(receipt.status??receipt.state??"INVALID");}catch{/* classified as claimedOther, never eligible */}
   if(["STARTED","UNKNOWN","QUARANTINED_UNKNOWN"].includes(state))counts.claimedUnknown++;else counts.claimedOther++;
  }
  return counts;
 }
 pendingAgents():AgentTuple[]{const rows=this.db.prepare("SELECT * FROM f2_passive_skill_captures WHERE state='PENDING' ORDER BY created_at_ms").all() as unknown as CaptureRow[];const agents=new Map<string,AgentTuple>();for(const row of rows)if(this.valid(row)){const task=JSON.parse(row.task_json) as SkillTaskEntry;const taskKey=`worker-task:${createHash("sha256").update(JSON.stringify([JSON.parse(row.agent_json).instance_id,task.task_id])).digest("hex")}`;if(!this.db.prepare("SELECT 1 FROM f2_operation_receipts WHERE operation_id=?").get(taskKey))agents.set(row.agent_json,JSON.parse(row.agent_json) as AgentTuple);}return [...agents.values()];}
}
export function passiveSkillTaskId(operationKey:string):string{return `skill-passive-${createHash('sha256').update(operationKey).digest('hex').slice(0,32)}`;}
