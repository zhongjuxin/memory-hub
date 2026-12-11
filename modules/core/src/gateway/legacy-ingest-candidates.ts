import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export class LegacyCandidateError extends Error {
  readonly status: number;
  constructor(status: number, reason: string) { super(reason); this.status = status; }
}
export interface LegacyCandidateActor { userId: string; authEpoch: number; keyId: string; }
export interface LegacyCandidateBinding { instanceId: string; teamId: string; agentId: string; assetId: string; }
export interface LegacyCandidateAuthority {
  db: DatabaseSync;
  assertCurrent: (ctx: { actorId: string; teamId: string; agentId: string; assetIds: string[]; actions: ['write'] | ['read']; authEpoch: number; operationId: string; requireCapture: false; reviewer?: { actorId: string; authEpoch: number } }) => void;
}
export interface LegacyIngestInput {
  operationId: string;
  sessionId: string;
  messages: Array<{ role: string; content: string }>;
}
interface CandidateRow {
  id: string; instance_id: string; team_id: string; agent_id: string; asset_id: string;
  actor_id: string; actor_epoch: number; actor_key_id: string; operation_id: string;
  request_digest: string; version: number; state: string; payload_json: string;
  created_at: string; updated_at: string; reviewed_by: string | null; decision_operation: string | null;
}
const fail = (status: number, reason: string): never => { throw new LegacyCandidateError(status, reason); };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const boundString = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');

const schemaSql = `CREATE TABLE IF NOT EXISTS f2_legacy_ingest_candidates (
    id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT NOT NULL, asset_id TEXT NOT NULL,
    actor_id TEXT NOT NULL, actor_epoch INTEGER NOT NULL, actor_key_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    request_digest TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected')),
    payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, reviewed_by TEXT, decision_operation TEXT,
    UNIQUE(instance_id,team_id,asset_id,actor_id,operation_id));
    CREATE TABLE IF NOT EXISTS f2_legacy_ingest_review_receipts (
    operation_key TEXT PRIMARY KEY, request_digest TEXT NOT NULL, response_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS f2_legacy_reviewed_publications (
    id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL REFERENCES f2_legacy_ingest_candidates(id),
    instance_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT NOT NULL, asset_id TEXT NOT NULL,
    actor_id TEXT NOT NULL, layer TEXT NOT NULL CHECK(layer IN ('L0','L1')), content TEXT NOT NULL,
    version INTEGER NOT NULL, created_at TEXT NOT NULL, source_json TEXT NOT NULL,
    UNIQUE(candidate_id,layer,id));
    CREATE TABLE IF NOT EXISTS f2_legacy_ingest_audit (
    id TEXT PRIMARY KEY,candidate_id TEXT NOT NULL,actor_id TEXT NOT NULL,action TEXT NOT NULL,
    before_version INTEGER NOT NULL,after_version INTEGER NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS f2_legacy_reviewed_scope ON f2_legacy_reviewed_publications(instance_id,team_id,asset_id,layer,created_at,id);
    CREATE TRIGGER IF NOT EXISTS f2_legacy_candidate_origin_immutable BEFORE UPDATE ON f2_legacy_ingest_candidates
    WHEN NEW.id IS NOT OLD.id OR NEW.instance_id IS NOT OLD.instance_id OR NEW.team_id IS NOT OLD.team_id OR NEW.agent_id IS NOT OLD.agent_id OR NEW.asset_id IS NOT OLD.asset_id
      OR NEW.actor_id IS NOT OLD.actor_id OR NEW.actor_epoch IS NOT OLD.actor_epoch OR NEW.actor_key_id IS NOT OLD.actor_key_id OR NEW.operation_id IS NOT OLD.operation_id
      OR NEW.request_digest IS NOT OLD.request_digest OR NEW.payload_json IS NOT OLD.payload_json OR NEW.created_at IS NOT OLD.created_at
    BEGIN SELECT RAISE(ABORT,'LEGACY_CANDIDATE_ORIGIN_IMMUTABLE'); END;
    CREATE TRIGGER IF NOT EXISTS f2_legacy_candidate_transition BEFORE UPDATE OF version,state,updated_at,reviewed_by,decision_operation ON f2_legacy_ingest_candidates
    WHEN OLD.state!='pending' OR OLD.version!=1 OR NEW.state NOT IN ('approved','rejected') OR NEW.version!=2
      OR NEW.reviewed_by IS NULL OR NEW.reviewed_by=OLD.actor_id OR NEW.decision_operation IS NULL OR length(NEW.decision_operation)=0
    BEGIN SELECT RAISE(ABORT,'LEGACY_CANDIDATE_TRANSITION_INVALID'); END;
    CREATE TRIGGER IF NOT EXISTS f2_legacy_candidate_no_delete BEFORE DELETE ON f2_legacy_ingest_candidates BEGIN SELECT RAISE(ABORT,'LEGACY_CANDIDATE_IMMUTABLE'); END;
    CREATE TRIGGER IF NOT EXISTS f2_legacy_review_receipt_no_update BEFORE UPDATE ON f2_legacy_ingest_review_receipts BEGIN SELECT RAISE(ABORT,'LEGACY_REVIEW_RECEIPT_IMMUTABLE'); END;
    CREATE TRIGGER IF NOT EXISTS f2_legacy_review_receipt_no_delete BEFORE DELETE ON f2_legacy_ingest_review_receipts BEGIN SELECT RAISE(ABORT,'LEGACY_REVIEW_RECEIPT_IMMUTABLE'); END;
    CREATE TRIGGER IF NOT EXISTS f2_legacy_publication_no_update BEFORE UPDATE ON f2_legacy_reviewed_publications BEGIN SELECT RAISE(ABORT,'LEGACY_PUBLICATION_IMMUTABLE'); END;
    CREATE TRIGGER IF NOT EXISTS f2_legacy_publication_no_delete BEFORE DELETE ON f2_legacy_reviewed_publications BEGIN SELECT RAISE(ABORT,'LEGACY_PUBLICATION_IMMUTABLE'); END;
    CREATE TRIGGER IF NOT EXISTS f2_legacy_audit_no_update BEFORE UPDATE ON f2_legacy_ingest_audit BEGIN SELECT RAISE(ABORT,'LEGACY_AUDIT_IMMUTABLE'); END;
    CREATE TRIGGER IF NOT EXISTS f2_legacy_audit_no_delete BEFORE DELETE ON f2_legacy_ingest_audit BEGIN SELECT RAISE(ABORT,'LEGACY_AUDIT_IMMUTABLE'); END;`;
let expectedSchema: Array<{type:string;name:string;tbl_name:string;sql:string|null}> | undefined;
function schemaObjects(db: DatabaseSync) {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name GLOB 'f2_legacy_ingest_*' OR name GLOB 'f2_legacy_reviewed_*' OR name GLOB 'f2_legacy_candidate_*' OR name GLOB 'f2_legacy_review_receipt_*' OR name GLOB 'f2_legacy_publication_*' OR name GLOB 'f2_legacy_audit_*' ORDER BY type,name").all().map(row=>({type:String(row.type),name:String(row.name),tbl_name:String(row.tbl_name),sql:row.sql===null?null:String(row.sql)}));
}
/** Unknown or partial versions are never repaired by guessing schema compatibility. */
export function initializeLegacyCandidates(db: DatabaseSync): void {
  if(!expectedSchema) {
    const reference=new DatabaseSync(':memory:');
    try { reference.exec(schemaSql);expectedSchema=schemaObjects(reference); }
    finally { reference.close(); }
  }
  const current=schemaObjects(db);
  if(current.length) {
    if(JSON.stringify(current)!==JSON.stringify(expectedSchema)) return fail(503,'LEGACY_CANDIDATE_SCHEMA_MISMATCH');
    return;
  }
  transaction(db,()=>{
    db.exec(schemaSql);
    if(JSON.stringify(schemaObjects(db))!==JSON.stringify(expectedSchema)) return fail(503,'LEGACY_CANDIDATE_SCHEMA_MISMATCH');
  });
}
function bindingValid(b: LegacyCandidateBinding): void {
  if (![b.instanceId,b.teamId,b.agentId,b.assetId].every(v => boundString(v,300)) || b.assetId !== `chat_memory-${b.teamId}-${b.agentId}`) fail(400,'LEGACY_CANDIDATE_BINDING_INVALID');
}
function keyCurrent(db: DatabaseSync, actor: LegacyCandidateActor): void {
  if (!boundString(actor.userId,200) || !boundString(actor.keyId,200) || !Number.isSafeInteger(actor.authEpoch)) fail(401,'LEGACY_CANDIDATE_ACTOR_REQUIRED');
  const user = db.prepare('SELECT status,auth_epoch FROM meta_users WHERE user_id=?').get(actor.userId);
  const key = db.prepare('SELECT status,expires_at,revoked_at FROM meta_user_keys WHERE key_id=? AND user_id=?').get(actor.keyId,actor.userId);
  if (!user || user.status !== 'active' || user.auth_epoch !== actor.authEpoch || !key || key.status !== 'active' || key.revoked_at !== null || (typeof key.expires_at === 'string' && (!Number.isFinite(Date.parse(key.expires_at)) || Date.parse(key.expires_at) <= Date.now()))) fail(401,'LEGACY_CANDIDATE_AUTH_REVOKED');
}
function assertBinding(authority: LegacyCandidateAuthority, b: LegacyCandidateBinding, actor: LegacyCandidateActor, action: 'read' | 'write', operation: string, reviewer?: LegacyCandidateActor): void {
  bindingValid(b); keyCurrent(authority.db,actor);
  if (reviewer) keyCurrent(authority.db,reviewer);
  authority.assertCurrent({ actorId:actor.userId,teamId:b.teamId,agentId:b.agentId,assetIds:[b.assetId],actions:action === 'write' ? ['write'] : ['read'],authEpoch:actor.authEpoch,operationId:operation,requireCapture:false,...(reviewer ? {reviewer:{actorId:reviewer.userId,authEpoch:reviewer.authEpoch}} : {}) });
  const asset = authority.db.prepare('SELECT team_id,asset_type,visibility,status,expires_at FROM meta_assets WHERE asset_id=?').get(b.assetId);
  const agent = authority.db.prepare('SELECT team_id,visibility,status FROM meta_agents WHERE agent_id=?').get(b.agentId);
  if (!asset || asset.team_id !== b.teamId || asset.asset_type !== 'chat_memory' || asset.visibility !== 'team' || asset.status !== 'approved' || (typeof asset.expires_at === 'string' && (!Number.isFinite(Date.parse(asset.expires_at)) || Date.parse(asset.expires_at) <= Date.now())) || !agent || agent.team_id !== b.teamId || agent.visibility !== 'team' || agent.status !== 'active') fail(403,'LEGACY_CANDIDATE_TEAM_ASSET_UNAVAILABLE');
}
function receipt(c: CandidateRow) {
  return { schema:'legacy-ingest-candidate-receipt-v1',candidate_id:c.id,version:c.version,state:c.state,
    operation_id:c.operation_id,publication:c.state === 'approved' ? 'INDEPENDENTLY_REVIEWED' : 'NOT_PUBLISHED',
    created_at:c.created_at,updated_at:c.updated_at,reviewed_by:c.reviewed_by,
    l0_ids:c.state === 'approved' ? JSON.parse(c.payload_json).messages.map((_: unknown,i: number) => `${c.id}:L0:${i}`) : [],
    l1_ids:c.state === 'approved' ? [`${c.id}:L1:0`] : [], modelCalls:0 };
}
function candidate(authority: LegacyCandidateAuthority, b: LegacyCandidateBinding, id: string): CandidateRow {
  if (!/^lci-[a-f0-9]{64}$/.test(id)) return fail(400,'LEGACY_CANDIDATE_ID_INVALID');
  const c = authority.db.prepare('SELECT * FROM f2_legacy_ingest_candidates WHERE id=? AND instance_id=? AND team_id=? AND agent_id=? AND asset_id=?').get(id,b.instanceId,b.teamId,b.agentId,b.assetId) as unknown as CandidateRow | undefined;
  if (!c) return fail(404,'LEGACY_CANDIDATE_NOT_FOUND');
  const expectedId='lci-'+hash(JSON.stringify([c.instance_id,c.team_id,c.agent_id,c.asset_id,c.actor_id,c.operation_id]));
  if (c.id!==expectedId || hash(c.payload_json)!==c.request_digest || !((c.state==='pending' && c.version===1 && c.reviewed_by===null && c.decision_operation===null) || (['approved','rejected'].includes(c.state) && c.version===2 && !!c.reviewed_by && c.reviewed_by!==c.actor_id && !!c.decision_operation))) return fail(503,'LEGACY_CANDIDATE_INTEGRITY_FAILED');
  return c;
}
function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const value=fn();db.exec('COMMIT');return value; }
  catch(error) { db.exec('ROLLBACK');throw error; }
}
function canReview(db: DatabaseSync, b: LegacyCandidateBinding, actor: LegacyCandidateActor): boolean {
  const row=db.prepare("SELECT role FROM meta_team_members WHERE team_id=? AND user_id=? AND status='active'").get(b.teamId,actor.userId);
  return !!row && ['admin','reviewer'].includes(String(row.role));
}
export function submitLegacyCandidate(authority: LegacyCandidateAuthority, b: LegacyCandidateBinding, actor: LegacyCandidateActor, input: LegacyIngestInput) {
  if (!boundString(input.operationId,128) || !boundString(input.sessionId,200) || !Array.isArray(input.messages) || input.messages.length < 1 || input.messages.length > 20 || input.messages.some(m => !m || !['user','assistant','system','tool'].includes(m.role) || !boundString(m.content,32000) || [...m.content].length > 8000)) return fail(400,'INVALID_LEGACY_CANDIDATE_INPUT');
  const payload=JSON.stringify({session_id:input.sessionId,messages:input.messages.map(m=>({role:m.role,content:m.content}))});
  if (Buffer.byteLength(payload,'utf8') > 131072) return fail(413,'LEGACY_CANDIDATE_PAYLOAD_TOO_LARGE');
  bindingValid(b);
  const scope=JSON.stringify([b.instanceId,b.teamId,b.agentId,b.assetId,actor.userId,input.operationId]);
  const id='lci-'+hash(scope); const digest=hash(payload);
  return transaction(authority.db,()=>{
    assertBinding(authority,b,actor,'write',input.operationId);
    const old=authority.db.prepare('SELECT * FROM f2_legacy_ingest_candidates WHERE id=?').get(id) as unknown as CandidateRow | undefined;
    if(old) { if(old.request_digest!==digest)return fail(409,'IDEMPOTENCY_CONFLICT');return {...receipt(candidate(authority,b,old.id)),idempotent:true}; }
    const at=new Date().toISOString();
    authority.db.prepare("INSERT INTO f2_legacy_ingest_candidates VALUES(?,?,?,?,?,?,?,?,?,?,1,'pending',?,?,?,NULL,NULL)").run(id,b.instanceId,b.teamId,b.agentId,b.assetId,actor.userId,actor.authEpoch,actor.keyId,input.operationId,digest,payload,at,at);
    authority.db.prepare('INSERT INTO f2_legacy_ingest_audit VALUES(?,?,?,?,?,?,?)').run(id+':submit',id,actor.userId,'submit',0,1,at);
    assertBinding(authority,b,actor,'write',input.operationId);
    return {...receipt(candidate(authority,b,id)),idempotent:false};
  });
}
export function getLegacyCandidate(authority: LegacyCandidateAuthority, b: LegacyCandidateBinding, actor: LegacyCandidateActor, id: string) {
  return transaction(authority.db,()=>{
    assertBinding(authority,b,actor,'read','legacy-candidate:get');
    const c=candidate(authority,b,id);
    if(c.actor_id!==actor.userId && !canReview(authority.db,b,actor)) return fail(404,'LEGACY_CANDIDATE_NOT_FOUND');
    return {receipt:receipt(c),session_id:JSON.parse(c.payload_json).session_id,messages:JSON.parse(c.payload_json).messages};
  });
}
export function queryReviewedLegacy(authority: LegacyCandidateAuthority, b: LegacyCandidateBinding, actor: LegacyCandidateActor, input: {layer:'L0'|'L1';query?:string;limit?:number;offset?:number}) {
  const limit=input.limit??20,offset=input.offset??0,query=input.query?.trim()??'';
  if (!['L0','L1'].includes(input.layer) || query.length>8000 || !Number.isSafeInteger(limit) || limit<1 || limit>200 || !Number.isSafeInteger(offset) || offset<0 || offset>1000000) return fail(400,'INVALID_LEGACY_REVIEWED_QUERY');
  return transaction(authority.db,()=>{
    assertBinding(authority,b,actor,'read','legacy-reviewed-query');
    const filter=" FROM f2_legacy_reviewed_publications p JOIN f2_legacy_ingest_candidates c ON c.id=p.candidate_id AND c.state='approved' WHERE p.instance_id=? AND p.team_id=? AND p.agent_id=? AND p.asset_id=? AND p.layer=?"+(query?' AND p.content LIKE ?':'');
    const params=[b.instanceId,b.teamId,b.agentId,b.assetId,input.layer,...(query?['%'+query+'%']:[])];
    const total=Number(authority.db.prepare('SELECT count(*) AS n'+filter).get(...params)?.n??0);
    const rows=authority.db.prepare('SELECT p.id,p.layer,p.content,p.version,p.created_at,p.source_json,c.version AS candidate_version'+filter+' ORDER BY p.created_at DESC,p.id DESC LIMIT ? OFFSET ?').all(...params,limit,offset);
    const items=rows.map(row=>{const source=JSON.parse(String(row.source_json));if(source.candidate_version!==row.candidate_version) return fail(503,'LEGACY_PUBLICATION_VERSION_MISMATCH');return {id:row.id,layer:row.layer,content:row.content,version:row.version,created_at:row.created_at,state:'PUBLISHED',source_refs:source.source_refs,lineage:source.lineage??[]};});
    assertBinding(authority,b,actor,'read','legacy-reviewed-query');
    return {layer:input.layer,items,total,limit,offset,publishedOnly:true,publication_source:'independently-reviewed-legacy-ingest-v1'};
  });
}

export function reviewLegacyCandidate(authority: LegacyCandidateAuthority, b: LegacyCandidateBinding, reviewer: LegacyCandidateActor, input: {candidateId: string; expectedVersion: number; action: 'approve' | 'reject'; operationId: string}) {
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1 || !['approve','reject'].includes(input.action) || !boundString(input.operationId,128)) return fail(400,'INVALID_LEGACY_CANDIDATE_REVIEW');
  const request=JSON.stringify([input.candidateId,input.expectedVersion,input.action]);
  const operationKey=hash(JSON.stringify([b.instanceId,b.teamId,b.assetId,reviewer.userId,input.operationId]));
  return transaction(authority.db,()=>{
    const c=candidate(authority,b,input.candidateId);
    if(c.actor_id===reviewer.userId) return fail(403,'LEGACY_CANDIDATE_SELF_REVIEW_FORBIDDEN');
    const origin={userId:c.actor_id,authEpoch:c.actor_epoch,keyId:c.actor_key_id};
    assertBinding(authority,b,origin,'write',input.operationId,reviewer);
    assertBinding(authority,b,reviewer,'read',input.operationId);
    if(!canReview(authority.db,b,reviewer)) return fail(403,'LEGACY_CANDIDATE_REVIEWER_REQUIRED');
    const old=authority.db.prepare('SELECT request_digest,response_json FROM f2_legacy_ingest_review_receipts WHERE operation_key=?').get(operationKey);
    if(old) { if(old.request_digest!==hash(request))return fail(409,'IDEMPOTENCY_CONFLICT');return JSON.parse(String(old.response_json)); }
    if(c.state!=='pending' || c.version!==input.expectedVersion)return fail(409,'LEGACY_CANDIDATE_VERSION_CONFLICT');
    const at=new Date().toISOString();
    if(input.action==='approve') {
      const data=JSON.parse(c.payload_json) as {messages:Array<{role:string;content:string}>;session_id:string};
      const l0ids=data.messages.map((_,i)=>`${c.id}:L0:${i}`);
      for(const [i,m] of data.messages.entries())authority.db.prepare('INSERT INTO f2_legacy_reviewed_publications VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(l0ids[i],c.id,b.instanceId,b.teamId,b.agentId,b.assetId,c.actor_id,'L0',m.content,1,at,JSON.stringify({candidate_id:c.id,candidate_version:c.version+1,reviewer_id:reviewer.userId,session_id:data.session_id,role:m.role,source_refs:[{type:'reviewed-legacy-ingest',id:c.id}]}));
      const summary='团队记忆: '+[...data.messages[0].content.trim()].slice(0,4000).join('');
      authority.db.prepare('INSERT INTO f2_legacy_reviewed_publications VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(c.id+':L1:0',c.id,b.instanceId,b.teamId,b.agentId,b.assetId,c.actor_id,'L1',summary,1,at,JSON.stringify({candidate_id:c.id,candidate_version:c.version+1,reviewer_id:reviewer.userId,lineage:l0ids,source_refs:[{type:'reviewed-legacy-ingest',id:c.id}],extractor:'deterministic_v1'}));
    }
    const changed=authority.db.prepare("UPDATE f2_legacy_ingest_candidates SET version=version+1,state=?,updated_at=?,reviewed_by=?,decision_operation=? WHERE id=? AND state='pending' AND version=?").run(input.action==='approve'?'approved':'rejected',at,reviewer.userId,input.operationId,c.id,input.expectedVersion);
    if(changed.changes!==1)return fail(409,'LEGACY_CANDIDATE_VERSION_CONFLICT');
    assertBinding(authority,b,origin,'write',input.operationId,reviewer);
    assertBinding(authority,b,reviewer,'read',input.operationId);
    authority.db.prepare('INSERT INTO f2_legacy_ingest_audit VALUES(?,?,?,?,?,?,?)').run(c.id+':decision',c.id,reviewer.userId,input.action,c.version,c.version+1,at);
    const response=receipt(candidate(authority,b,c.id));
    authority.db.prepare('INSERT INTO f2_legacy_ingest_review_receipts VALUES(?,?,?)').run(operationKey,hash(request),JSON.stringify(response));
    return response;
  });
}
