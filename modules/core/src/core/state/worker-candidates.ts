import { assertStagedDerivedAuthority } from "../memory-generation-log/derived-authority.js";
import { buildProfileIsolationScope } from "../profile/profile-scope.js";
import { createHash } from "node:crypto";
import { initWorkerOutbox, approvalWorkerOutbox, continuationTask } from "./worker-outbox.js";
import { publishWorkerSkillAsset } from "./worker-skill-publication.js";
import type { DatabaseSync } from "node:sqlite";
import type { MetadataService } from "../../metadata/service/metadata-service.js";
import type { WorkerFenceContext } from "../../metadata/store/interface.js";
import type { TrustedWorkerContext } from "./trusted-worker.js";
import { WorkerAuthorizationError, assertWorkerCaptureCurrent } from "./trusted-worker.js";
import { assertPersistedCaptureProofCurrent, type CaptureEffect, type PersistedSessionCaptureProof } from "../../gateway/session-consent.js";
import fs from "node:fs";
import path from "node:path";
import { captureL1Undo, restoreL1Undo, l1StableJson, type L1UndoImage } from "../store/sqlite/memory-store.js";
import type { ReplaceL1AtomicInput } from "../store/types.js";
import { prepareProfilePublication, commitProfilePublication, rollbackProfilePublication } from "../memory-generation-log/profile-publication.js";

type SqlRow = Record<string, string | number | null>;
export interface WorkerPublicationJournal {
  format: 2;
  phase: "PREPARED" | "APPLIED";
  rows: Array<{id: string; previous: SqlRow | null; before: L1UndoImage; after?: L1UndoImage}>;
  files: Array<{path: string; before: string | null; expected: Array<string | null>}>;
  skills: Array<{id: string; previous: SqlRow[]; after?: SqlRow[]}>;
  replacements: Array<{id: string; before: SqlRow | null; after?: SqlRow | null}>;
  generationRefs?: Array<{id: string; before: SqlRow | null; after?: SqlRow | null}>;
  profilePublicationId?: string;
  profileRoot?: string;
}
function replacementRow(db: DatabaseSync, id: string): SqlRow | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='f2_l1_replacements'").get()) return null;
  return db.prepare("SELECT * FROM f2_l1_replacements WHERE operation_id=?").get(id) as SqlRow | undefined ?? null;
}
function localBytes(target: string): string | null {
  return fs.existsSync(target) ? fs.readFileSync(target).toString("base64") : null;
}
function assertLocalPath(root: string, key: string): string {
  const target = path.resolve(root,key);
  if (!key || key.includes("\\") || key.includes("\0") || !target.startsWith(root+path.sep) || key.split("/").includes("..")) throw new Error("WORKER_PUBLISH_PATH_INVALID");
  for (let current = target; current !== root; current = path.dirname(current)) if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error("WORKER_PUBLISH_SYMLINK_INVALID");
  return target;
}

/** CAS the entire journal before compensation; never overwrite a newer publisher. */
export function compensateWorkerPublication(db: DatabaseSync, journal: WorkerPublicationJournal): void {
  if (journal.format !== 2) throw new Error("WORKER_LEGACY_UNDO_INCOMPLETE");
  for (const file of journal.files) if (!file.expected.includes(localBytes(file.path))) throw new Error("WORKER_PUBLICATION_FILE_CAS_CONFLICT");
  if (journal.phase === "APPLIED") {
    for (const row of journal.rows) if (!row.after || l1StableJson(captureL1Undo(db,row.id)) !== l1StableJson(row.after)) throw new Error("WORKER_PUBLICATION_ROW_CAS_CONFLICT");
    for (const op of journal.replacements) if (l1StableJson(replacementRow(db,op.id)) !== l1StableJson(op.after)) throw new Error("WORKER_PUBLICATION_OPERATION_CAS_CONFLICT");
    for (const skill of journal.skills) if (l1StableJson(db.prepare("SELECT * FROM skills WHERE skill_id=?").all(skill.id)) !== l1StableJson(skill.after)) throw new Error("WORKER_PUBLICATION_SKILL_CAS_CONFLICT");
    for (const ref of journal.generationRefs ?? []) if (l1StableJson(db.prepare("SELECT * FROM memory_generation_refs WHERE generation_ref_id=?").get(ref.id) ?? null) !== l1StableJson(ref.after)) throw new Error("WORKER_PUBLICATION_REF_CAS_CONFLICT");
    for (const row of journal.rows) restoreL1Undo(db,row.before);
    for (const ref of journal.generationRefs ?? []) {
      db.prepare("DELETE FROM memory_generation_refs WHERE generation_ref_id=?").run(ref.id);
      if (ref.before) {const keys=Object.keys(ref.before);db.prepare(`INSERT INTO memory_generation_refs(${keys.join(",")}) VALUES(${keys.map(()=>"?").join(",")})`).run(...keys.map(k=>ref.before![k]));}
    }
    for (const op of journal.replacements) {
      db.prepare("DELETE FROM f2_l1_replacements WHERE operation_id=?").run(op.id);
      if (op.before) {
        const keys = Object.keys(op.before);
        db.prepare(`INSERT INTO f2_l1_replacements(${keys.join(",")}) VALUES(${keys.map(()=>"?").join(",")})`).run(...keys.map(k=>op.before![k]));
      } else if (op.after) {
        const audit = {...op.after,status:"ROLLED_BACK",updated_at:new Date().toISOString()};
        const keys = Object.keys(audit);
        db.prepare(`INSERT INTO f2_l1_replacements(${keys.join(",")}) VALUES(${keys.map(()=>"?").join(",")})`).run(...keys.map(k=>(audit as SqlRow)[k]));
      }
    }
    for (const skill of journal.skills) {
      db.prepare("DELETE FROM skills WHERE skill_id=?").run(skill.id);
      db.prepare("DELETE FROM skill_fts WHERE skill_id=?").run(skill.id);
      for (const row of skill.previous) {const keys=Object.keys(row);db.prepare(`INSERT INTO skills(${keys.join(",")}) VALUES(${keys.map(()=>"?").join(",")})`).run(...keys.map(k=>row[k]));}
    }
  }
  for (const file of journal.files) {
    if (file.before === null) {if (fs.existsSync(file.path)) fs.unlinkSync(file.path);}
    else { fs.mkdirSync(path.dirname(file.path),{recursive:true}); fs.writeFileSync(file.path,Buffer.from(file.before,"base64")); }
  }
}


export interface StagedOperation { label: string; payload: any; }
export interface WorkerCandidate {
  id: string; version: number; state: string; context: TrustedWorkerContext;
  task_id: string; task_type: string; created_at: string; updated_at: string;
  operations: StagedOperation[]; externalCount: number; error?: string;
}
export interface WorkerAuthority {
  db: DatabaseSync;
  assertCurrent: (ctx: WorkerFenceContext) => void;
  assertCaptureProofCurrent?: (proof: PersistedSessionCaptureProof, effect: CaptureEffect) => void;
}
export function workerAuthority(meta: MetadataService): WorkerAuthority {
  const authority = (meta as unknown as { getWorkerFenceAuthority?: () => WorkerAuthority | null }).getWorkerFenceAuthority?.();
  if (!authority) throw new WorkerAuthorizationError("WORKER_SQLITE_AUTHORITY_REQUIRED");
  authority.db.exec("CREATE TABLE IF NOT EXISTS f2_worker_candidates(id TEXT PRIMARY KEY, team_id TEXT NOT NULL, agent_id TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL, document_json TEXT NOT NULL)");
  return { db:authority.db, assertCurrent:ctx=>authority.assertCurrent(ctx), assertCaptureProofCurrent:(proof,effect)=>assertPersistedCaptureProofCurrent(meta,proof,effect) };
}
export const fenceContext = (ctx: TrustedWorkerContext, reviewer?: { actorId: string; authEpoch: number }): WorkerFenceContext => ({ actorId: ctx.actorId, teamId: ctx.teamId, agentId: ctx.agentId, assetIds: [ctx.assetId], actions: ["write"], authEpoch: ctx.epoch, operationId: ctx.operationId, requireCapture: true, reviewer });
export function readCandidate(db: DatabaseSync, id: string): WorkerCandidate | null {
  const row = db.prepare("SELECT document_json FROM f2_worker_candidates WHERE id=?").get(id) as { document_json: string } | undefined;
  return row ? JSON.parse(row.document_json) : null;
}
export function saveCandidate(db: DatabaseSync, candidate: WorkerCandidate): void {
  db.prepare("INSERT INTO f2_worker_candidates VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,version=excluded.version,document_json=excluded.document_json").run(candidate.id,candidate.context.teamId,candidate.context.agentId,candidate.state,candidate.version,JSON.stringify(candidate));
}
export function candidateView(c: WorkerCandidate) {
  return { id: c.id, version: c.version, state: c.state, team_id: c.context.teamId, agent_id: c.context.agentId, actor_id: c.context.actorId, task_id: c.task_id, task_type: c.task_type, source: c.context.source, created_at: c.created_at, updated_at: c.updated_at, staged_count: c.operations.length };
}

/** Synchronous local publication only. No model is called by review or recovery. */
export function publishCandidate(authority: WorkerAuthority, c: WorkerCandidate, reviewer: { actorId: string; authEpoch: number }, store: any, storage: any, skillCore?:any): void {
  const memoryDb: DatabaseSync | undefined = store?.getRawDb?.();
  const backend = storage?.getBackend?.();
  const root = backend?.type === "local" && typeof backend.rootDir === "string" ? path.resolve(backend.rootDir) : undefined;
  if (!memoryDb || !root) throw new WorkerAuthorizationError("WORKER_LOCAL_PUBLISH_REQUIRED");
  initWorkerOutbox(memoryDb);
  const fence = fenceContext(c.context, reviewer);
  const assertCapture = () => assertWorkerCaptureCurrent(authority,c.context,{id:c.task_id,type:"L1",instanceId:c.context.instanceId,sessionId:c.context.sessionId,teamId:c.context.teamId,agentId:c.context.agentId,priority:0,createdAt:0,data:{workerKind:c.task_type,...(c.task_type==="Skill" && c.context.captureConsentProof?{captureProof:c.context.captureConsentProof}:{})},trustedContext:c.context});
  const originalKey=authority.db.prepare("SELECT status,expires_at FROM meta_user_keys WHERE key_id=? AND user_id=?").get(c.context.keyId,c.context.actorId) as {status:string;expires_at:string|null}|undefined;
  if(!originalKey||originalKey.status!=="active"||(originalKey.expires_at&&Date.parse(originalKey.expires_at)<=Date.now())) throw new WorkerAuthorizationError("WORKER_KEY_EXPIRED_OR_REVOKED");
  const proof=authority.db.prepare("SELECT response_json FROM f2_operation_receipts WHERE operation_id=?").get(`worker-candidate-proof:${c.id}`) as {response_json:string}|undefined;
  const expected=JSON.stringify({grantId:c.context.grantId,digest:createHash("sha256").update(JSON.stringify(c.operations)).digest("hex")});
  if(proof?.response_json!==expected) throw new WorkerAuthorizationError("WORKER_CANDIDATE_PROOF_INVALID");
  const grant=authority.db.prepare("SELECT response_json FROM f2_operation_receipts WHERE operation_id=?").get(`worker-grant:${c.context.grantId}`) as {response_json:string}|undefined;
  if(grant?.response_json!==JSON.stringify(c.context)) throw new WorkerAuthorizationError("WORKER_CANDIDATE_GRANT_INVALID");
  // Journal is committed before any cross-DB/FS effects. A crash leaves publishing,
  // not an approved candidate. No automatic retry can call the model or publish it.
  authority.db.exec("BEGIN IMMEDIATE");
  try { const current=readCandidate(authority.db,c.id); if(current?.state!=="candidate"||current.version!==c.version || JSON.stringify(current.context)!==JSON.stringify(c.context) || JSON.stringify(current.operations)!==JSON.stringify(c.operations)) throw new WorkerAuthorizationError("WORKER_CANDIDATE_VERSION_CONFLICT"); authority.assertCurrent(fence); assertCapture(); c.state = "publishing"; saveCandidate(authority.db,c); authority.db.exec("COMMIT"); }
  catch(e) {
    authority.db.exec("ROLLBACK");
    if (e instanceof WorkerAuthorizationError && c.context.captureConsentProof) {
      const current=readCandidate(authority.db,c.id);
      if (current?.state==="candidate" && current.version===c.version) {current.state="quarantined";current.version++;current.updated_at=new Date().toISOString();current.error=e.message;saveCandidate(authority.db,current);}
    }
    throw e;
  }
  memoryDb.exec("CREATE TABLE IF NOT EXISTS f2_worker_publication_journal(id TEXT PRIMARY KEY,document_json TEXT NOT NULL)");
  const journal: WorkerPublicationJournal = {format:2,phase:"PREPARED",rows:[],files:[],skills:[],replacements:[],generationRefs:[]};
  const rememberRow = (id: string) => {
    if (!journal.rows.some(r=>r.id===id)) {const before=captureL1Undo(memoryDb,id);journal.rows.push({id,previous:before.meta,before});}
  };
  const rememberOp = (id: string) => {if (!journal.replacements.some(op=>op.id===id)) journal.replacements.push({id,before:replacementRow(memoryDb,id)});};
  for(const op of c.operations) {
    if(op.label==="store.replaceL1Atomic") {
      const input = op.payload[0] as ReplaceL1AtomicInput;
      if(input.filter.teamId!==c.context.teamId || input.filter.userId!==c.context.actorId || input.filter.agentId!==c.context.agentId || input.filter.sessionId!==c.context.sessionId) throw new Error("WORKER_REPLACEMENT_SCOPE_MISMATCH");
      rememberRow(input.record.id); for(const target of input.targets) rememberRow(target.recordId); rememberOp(input.operationId);
    }
    else if(op.label==="store.completeL1Replacement" || op.label==="store.rollbackL1Replacement") {
      const id = op.payload[0] as string;
      if(!journal.replacements.some(item=>item.id===id)) throw new Error("WORKER_REPLACEMENT_OPERATION_NOT_STAGED");
    }
    else if(op.label==="store.upsertMemoryGenerationRefs") {
      for (const ref of op.payload[0] as Array<{generation_ref_id:string}>) if (!journal.generationRefs!.some(item=>item.id===ref.generation_ref_id)) journal.generationRefs!.push({id:ref.generation_ref_id,before:memoryDb.prepare("SELECT * FROM memory_generation_refs WHERE generation_ref_id=?").get(ref.generation_ref_id) as SqlRow | undefined ?? null});
    }
    else if(op.label==="store.upsertL1") rememberRow(op.payload[0].id);
    else if(op.label==="store.deleteL1"||op.label==="store.deleteL1Batch") {for(const id of Array.isArray(op.payload[0])?op.payload[0]:[op.payload[0]]) rememberRow(id);}
    else if(op.label==="skill.appendVersion") {const id=op.payload.input.skill_id;journal.skills.push({id,previous:memoryDb.prepare("SELECT * FROM skills WHERE skill_id=?").all(id) as SqlRow[]});}
    else if(op.label.startsWith("storage.")) {
      const target=assertLocalPath(root,op.payload.key);
      let file=journal.files.find(f=>f.path===target);
      if(!file) { const bytes=localBytes(target);file={path:target,before:bytes,expected:[bytes]};journal.files.push(file); }
      const old=file.expected.at(-1)??null;
      const next=op.label.startsWith("storage.delete:")?null:(op.label.startsWith("storage.append:")?Buffer.concat([old?Buffer.from(old,"base64"):Buffer.alloc(0),Buffer.from(op.payload.contentBase64,"base64")]):Buffer.from(op.payload.contentBase64,"base64")).toString("base64");
      file.expected.push(next);
    }
  }
  memoryDb.prepare("INSERT INTO f2_worker_publication_journal VALUES(?,?)").run(c.id,JSON.stringify(journal));
  if (journal.files.length) {
    journal.profileRoot=root;
    journal.profilePublicationId=prepareProfilePublication(root,journal.files.map(file=>({key:path.relative(root,file.path).split(path.sep).join("/"),before:file.before===null?null:Buffer.from(file.before,"base64"),after:file.expected.at(-1)===null?null:Buffer.from(file.expected.at(-1)!,"base64")})),{workerOwned:true});
    memoryDb.prepare("UPDATE f2_worker_publication_journal SET document_json=? WHERE id=?").run(JSON.stringify(journal),c.id);
  }
  const before = new Map<string, Buffer | null>();
  const checked=new Set<string>();
  let memoryReleased=false;
  let metadataCommitted=false;
  authority.db.exec("BEGIN IMMEDIATE");
  try {
    authority.assertCurrent(fence);
    assertCapture();
    const publishing=readCandidate(authority.db,c.id);
    if (publishing?.state!=="publishing" || JSON.stringify(publishing.context)!==JSON.stringify(c.context)) throw new WorkerAuthorizationError("WORKER_CANDIDATE_VERSION_CONFLICT");
    const freshKey=authority.db.prepare("SELECT status,expires_at FROM meta_user_keys WHERE key_id=? AND user_id=?").get(c.context.keyId,c.context.actorId) as {status:string;expires_at:string|null}|undefined;
    if(!freshKey||freshKey.status!=="active"||(freshKey.expires_at&&Date.parse(freshKey.expires_at)<=Date.now())) throw new WorkerAuthorizationError("WORKER_KEY_EXPIRED_OR_REVOKED");
    memoryDb.exec("SAVEPOINT worker_publish");
    // Pin live source state in the same native transaction as publication. A
    // concurrent tombstone/version update cannot commit beneath this snapshot.
    memoryDb.prepare("SELECT COUNT(*) FROM l1_records").get();
    const derivedChanges = journal.files.map(file => ({ key: path.relative(root, file.path).split(path.sep).join("/"), after: file.expected.at(-1) === null ? null : Buffer.from(file.expected.at(-1)!, "base64") }));
    const derivedScope = buildProfileIsolationScope({ teamId: c.context.teamId, agentId: c.context.agentId });
    assertStagedDerivedAuthority(root, store, derivedChanges, derivedScope);
    for (const op of c.operations) {
      authority.assertCurrent(fence);
      assertCapture();
      if(freshKey.expires_at&&Date.parse(freshKey.expires_at)<=Date.now()) throw new WorkerAuthorizationError("WORKER_KEY_EXPIRED_OR_REVOKED");
      if (op.label.startsWith("store.")) {
        const name = op.label.slice(6);
        if (!["upsertL1","replaceL1Atomic","rollbackL1Replacement","completeL1Replacement","deleteL1","deleteL1Batch","upsertMemoryGenerationRefs","appendAudit"].includes(name) || typeof store[name] !== "function") throw new Error("WORKER_PUBLISH_OPERATION_UNSUPPORTED");
        const args = structuredClone(op.payload);
        if (name === "upsertL1" && args[1] && !(args[1] instanceof Float32Array)) args[1] = new Float32Array(Object.values(args[1]));
        if (name === "replaceL1Atomic" && args[0].embedding && !(args[0].embedding instanceof Float32Array)) args[0].embedding = new Float32Array(Object.values(args[0].embedding));
        const result = store[name](...args);
        if (result && typeof result.then === "function") throw new Error("WORKER_ASYNC_PUBLISH_FORBIDDEN");
        if (result === false) throw new Error("WORKER_STORE_PUBLISH_FAILED");
      } else if(op.label==="skill.appendVersion") {
        const skillStore=skillCore?.store;
        if(!skillStore?.appendVersionSync || skillStore.getRawDb()!==memoryDb) throw new Error("WORKER_SKILL_ATOMIC_STORE_REQUIRED");
        const head=memoryDb.prepare("SELECT version FROM skills WHERE skill_id=? AND team_id=? AND is_head=1").get(op.payload.input.skill_id,c.context.teamId) as {version:number}|undefined;
        if(head && op.payload.input.skill_id!==c.context.assetId) throw new Error("WORKER_SKILL_ASSET_GRANT_REQUIRED");
        if((head?.version??0)!==op.payload.expectedVersion) throw new Error("WORKER_SKILL_VERSION_CONFLICT");
        publishWorkerSkillAsset(authority,c,op.payload.input,reviewer);
        // Staged native skill writes carry the withWrite token, but the staging
        // path releases its reservation before reviewer commit. Re-establish the
        // exact token for this publish, then release it after the synchronous append.
        const writeToken=op.payload.input?.write_token;
        if(writeToken){
          const held=memoryDb.prepare("SELECT token FROM skill_write_reservations WHERE skill_id=?").get(op.payload.input.skill_id) as {token:string}|undefined;
          if(!held) memoryDb.prepare("INSERT INTO skill_write_reservations VALUES (?,?,?)").run(op.payload.input.skill_id,writeToken,Date.now());
          else if(held.token!==writeToken) throw new Error("WORKER_SKILL_WRITE_RESERVATION_CONFLICT");
        }
        try{skillStore.appendVersionSync(op.payload.input);}
        finally{if(writeToken) memoryDb.prepare("DELETE FROM skill_write_reservations WHERE skill_id=? AND token=?").run(op.payload.input.skill_id,writeToken);}
      } else if (op.label.startsWith("storage.")) {
        const key = op.payload.key;
        const target = path.resolve(root,key);
        if (!target.startsWith(root+path.sep) || key.split("/").includes("..")) throw new Error("WORKER_PUBLISH_PATH_INVALID");
        if (!before.has(target)) before.set(target,fs.existsSync(target)?fs.readFileSync(target):null);
        if(!checked.has(target)&&"expectedHash" in op.payload) {
          const content=before.get(target); const hash=content===null?null:createHash("sha256").update(content!).digest("hex");
          if(hash!==op.payload.expectedHash) throw new Error("WORKER_STAGING_BASE_CONFLICT");
          checked.add(target);
        }
        fs.mkdirSync(path.dirname(target),{recursive:true});
        if (op.label.startsWith("storage.delete:")) { if(fs.existsSync(target)) fs.unlinkSync(target); }
        else {
          const bytes = Buffer.from(op.payload.contentBase64,"base64");
          if (op.label.startsWith("storage.append:")) fs.appendFileSync(target,bytes);
          else { const tmp = `${target}.worker-${c.id.replace(/[^a-zA-Z0-9]/g,"")}`; fs.writeFileSync(tmp,bytes,{mode:0o600}); fs.renameSync(tmp,target); }
        }
      } else throw new Error("WORKER_PUBLISH_OPERATION_UNSUPPORTED");
    }
    authority.assertCurrent(fence);
    assertCapture();
    assertStagedDerivedAuthority(root, store, derivedChanges, derivedScope);
    const continuation=continuationTask(c);
    if(continuation)approvalWorkerOutbox(memoryDb,c.id,continuation);
    for (const row of journal.rows) row.after=captureL1Undo(memoryDb,row.id);
    for (const op of journal.replacements) op.after=replacementRow(memoryDb,op.id);
    for (const ref of journal.generationRefs ?? []) ref.after=memoryDb.prepare("SELECT * FROM memory_generation_refs WHERE generation_ref_id=?").get(ref.id) as SqlRow | undefined ?? null;
    for (const skill of journal.skills) skill.after=memoryDb.prepare("SELECT * FROM skills WHERE skill_id=?").all(skill.id) as SqlRow[];
    journal.phase="APPLIED";
    // The after fence commits in the SAME memory transaction as rows/op history.
    memoryDb.prepare("UPDATE f2_worker_publication_journal SET document_json=? WHERE id=?").run(JSON.stringify(journal),c.id);
    memoryDb.exec("RELEASE worker_publish");
    memoryReleased=true;
    c.state="approved"; c.version++; c.updated_at=new Date().toISOString(); saveCandidate(authority.db,c); authority.db.exec("COMMIT");
    metadataCommitted=true;
    if (journal.profilePublicationId) commitProfilePublication(root,journal.profilePublicationId);
    memoryDb.prepare("DELETE FROM f2_worker_publication_journal WHERE id=?").run(c.id);
  } catch(error) {
    try { memoryDb.exec("ROLLBACK TO worker_publish; RELEASE worker_publish"); } catch { /* journal remains publishing on crash */ }
    try { authority.db.exec("ROLLBACK"); } catch { /* preserve cause */ }
    if (metadataCommitted) throw error; // Durable approval must never be undone by journal cleanup failure.
    try {
      memoryDb.exec("SAVEPOINT worker_compensate");
      compensateWorkerPublication(memoryDb,{...journal,phase:memoryReleased?"APPLIED":"PREPARED"});
      if (journal.profilePublicationId) rollbackProfilePublication(root,journal.profilePublicationId);
      memoryDb.prepare("DELETE FROM f2_memory_worker_outbox WHERE id=?").run(`approval:${c.id}`);
      memoryDb.prepare("DELETE FROM f2_worker_publication_journal WHERE id=?").run(c.id);
      memoryDb.exec("RELEASE worker_compensate");
    } catch (compensationError) {
      try {memoryDb.exec("ROLLBACK TO worker_compensate; RELEASE worker_compensate");} catch { /* preserve durable journal for recovery */ }
      c.error=`${error instanceof Error?error.message:"publish_failed"}; compensation:${compensationError instanceof Error?compensationError.message:"failed"}`;
    }
    c.state="quarantined"; c.version++; c.error??=error instanceof Error?error.message:"publish_failed"; saveCandidate(authority.db,c);
    throw error;
  }
}
