/** Governed native Skill deletion is a durable logical tombstone, never a purge. */
import {createHash,randomUUID} from "node:crypto";
import type {DatabaseSync} from "node:sqlite";
import type {MetadataService} from "../../metadata/service/metadata-service.js";
import type {SkillCore} from "./skill-core.js";
import type {SkillRevisionActor} from "./skill-revision.js";
import {SkillRevisionError} from "./skill-revision.js";
interface DeleteInput {skill_id:string;team_id:string;agent_id?:string;expected_version:number;expected_asset_version:number;operation_id:string}
interface Receipt {operation_id:string;skill_id:string;team_id:string;actor_id:string;key_id:string;auth_epoch:number;payload_sha256:string;native_version:number;asset_version:number;target_asset_version:number|null;state:string;receipt_json:string|null}
const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
export class NativeSkillDeletion {
 private readonly db:DatabaseSync;
 constructor(private readonly core:SkillCore,private readonly metadata:MetadataService){
  const store=core.getRevisionBackend().store as typeof storeWithDb;
  if(!store.getRawDb)throw new SkillRevisionError(501,"Skill delete journal requires SQLite");this.db=store.getRawDb();
  this.db.exec(`CREATE TABLE IF NOT EXISTS skill_delete_receipts(operation_id TEXT PRIMARY KEY,skill_id TEXT NOT NULL,team_id TEXT NOT NULL,actor_id TEXT NOT NULL,key_id TEXT NOT NULL,auth_epoch INTEGER NOT NULL,payload_sha256 TEXT NOT NULL,native_version INTEGER NOT NULL,asset_version INTEGER NOT NULL,target_asset_version INTEGER,state TEXT NOT NULL,receipt_json TEXT,created_at_ms INTEGER NOT NULL,updated_at_ms INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS skill_delete_audit(event_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,event TEXT NOT NULL,actor_id TEXT NOT NULL,detail_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS skill_delete_audit_no_update BEFORE UPDATE ON skill_delete_audit BEGIN SELECT RAISE(ABORT,'immutable Skill delete audit');END;
  CREATE TRIGGER IF NOT EXISTS skill_delete_audit_no_delete BEFORE DELETE ON skill_delete_audit BEGIN SELECT RAISE(ABORT,'immutable Skill delete audit');END;`);
 }
 private event(r:Receipt,event:string,detail:unknown){this.db.prepare("INSERT INTO skill_delete_audit VALUES(?,?,?,?,?,?)").run(randomUUID(),r.operation_id,event,r.actor_id,JSON.stringify(detail),Date.now());}
 private async authority(input:DeleteInput,actor:SkillRevisionActor){
  await actor.revalidate();if(!actor.keyId)throw new SkillRevisionError(503,"original trusted key identity required");
  const db=this.metadata.getWorkerFenceAuthority().db,key=db.prepare("SELECT * FROM meta_user_keys WHERE key_id=? AND user_id=? AND status='active' AND revoked_at IS NULL").get(actor.keyId,actor.userId),user=await this.metadata.getUserById(actor.userId),member=await this.metadata.getTeamMember(input.team_id,actor.userId),team=await this.metadata.getTeamById(input.team_id),asset=await this.metadata.getAssetById(input.skill_id);
  if(!key||!user||user.status!=="active"||user.auth_epoch!==actor.authEpoch||member?.status!=="active"||team?.status!=="active"||(key.expires_at&&(!Number.isFinite(Date.parse(String(key.expires_at)))||Date.parse(String(key.expires_at))<=Date.now())))throw new SkillRevisionError(403,"Skill delete authority revoked");
  if(!asset||asset.asset_type!=="skill"||asset.team_id!==input.team_id)throw new SkillRevisionError(404,"Skill not found");
  if(asset.visibility==="private"&&asset.owner_user_id!==actor.userId)throw new SkillRevisionError(404,"Skill not found");
  const deny=db.prepare("SELECT 1 FROM meta_asset_acl WHERE asset_id=? AND effect='deny' AND permission IN ('read','write','delete') AND ((subject_type='user' AND subject_id=?) OR (subject_type='team_role' AND subject_id=?) OR (subject_type='agent' AND subject_id=?))").get(input.skill_id,actor.userId,member.role,input.agent_id??'');
  if(deny)throw new SkillRevisionError(403,"Skill delete explicitly denied");
  let ownerTombstone=false;try{ownerTombstone=JSON.parse(asset.metadata_json||"{}").offline?.reason==="native Skill owner archive";}catch{/* fail closed */}
  const ownArchive=asset.owner_user_id===actor.userId&&(asset.visibility==="private"||["draft","rejected"].includes(asset.status)||(["archived","deprecated"].includes(asset.status)&&ownerTombstone));
  if(!ownArchive&&member.role!=="admin")throw new SkillRevisionError(403,"published team Skill offline requires active team admin");
  return {asset,ownArchive,ctx:{token:"",userId:actor.userId,authEpoch:actor.authEpoch,isAdmin:user.user_type==="system_admin",isSystemAdmin:user.user_type==="system_admin"}};
 }
 async remove(input:DeleteInput,actor:SkillRevisionActor):Promise<Record<string,unknown>>{
  let {asset,ownArchive,ctx}=await this.authority(input,actor);const digest=hash(JSON.stringify({skill_id:input.skill_id,team_id:input.team_id,agent_id:input.agent_id??null,expected_version:input.expected_version,expected_asset_version:input.expected_asset_version,operation_id:input.operation_id}));
  let row=this.db.prepare("SELECT * FROM skill_delete_receipts WHERE operation_id=?").get(input.operation_id) as unknown as Receipt|undefined;
  if(row&&(row.actor_id!==actor.userId||row.key_id!==actor.keyId||row.auth_epoch!==actor.authEpoch||row.payload_sha256!==digest||row.skill_id!==input.skill_id||row.team_id!==input.team_id))throw new SkillRevisionError(409,"delete operation payload/authority conflict");
  if(row?.state==="complete"){if(!["deprecated","archived"].includes(asset.status)||asset.version!==row.target_asset_version)throw new SkillRevisionError(409,"delete receipt authority changed");return JSON.parse(row.receipt_json!);}
  const store=this.core.getRevisionBackend().store as typeof storeWithDb;
  if(!store.acquireVersionWrite||!store.releaseVersionWrite)throw new SkillRevisionError(501,"Skill delete requires native write reservation");
  const token=randomUUID();store.acquireVersionWrite(input.skill_id,token);
  try{
   const head=await store.getHeadIncludingArchived(input.skill_id,input.team_id);
   if(!head||head.version!==input.expected_version)throw new SkillRevisionError(409,"native delete expected_version conflict");
   if(!row){if(asset.version!==input.expected_asset_version||head.status==="archived"||["deprecated","archived"].includes(asset.status))throw new SkillRevisionError(409,"asset delete expected_version conflict");
    this.db.prepare("INSERT INTO skill_delete_receipts VALUES(?,?,?,?,?,?,?,?,?,NULL,'prepared',NULL,?,?)").run(input.operation_id,input.skill_id,input.team_id,actor.userId,actor.keyId!,actor.authEpoch,digest,input.expected_version,input.expected_asset_version,Date.now(),Date.now());row=this.db.prepare("SELECT * FROM skill_delete_receipts WHERE operation_id=?").get(input.operation_id) as unknown as Receipt;this.event(row,"delete.prepared",{native_version:head.version,asset_version:asset.version});
   }
   if(row.state==="prepared"){
    // Recover only the exact governance tombstone committed by this operation's actor/base.
    if(asset.version===input.expected_asset_version+1&&["deprecated","archived"].includes(asset.status)){
     const latest=this.metadata.getWorkerFenceAuthority().db.prepare("SELECT actor_id FROM meta_asset_versions WHERE asset_id=? AND version=?").get(input.skill_id,asset.version);
     let offline:{operation_id?:string;reason?:string}|undefined;try{offline=JSON.parse(asset.metadata_json||"{}").offline;}catch{/* conflict */}
     if(latest?.actor_id!==actor.userId||(offline?.operation_id!==input.operation_id&&offline?.reason!=="native Skill delete operation "+input.operation_id))throw new SkillRevisionError(409,"offline tombstone is not this operation");
    }else{
     if(asset.version!==input.expected_asset_version)throw new SkillRevisionError(409,"asset delete CAS conflict");
     asset=ownArchive?await this.metadata.archiveNativeSkillForCaller(input.skill_id,input.expected_asset_version,ctx,input.operation_id):await this.metadata.offlineAssetForCaller(input.skill_id,input.expected_asset_version,"native Skill delete operation "+input.operation_id,ctx);
    }
    this.db.prepare("UPDATE skill_delete_receipts SET state='meta_offlined',target_asset_version=?,updated_at_ms=? WHERE operation_id=?").run(asset.version,Date.now(),input.operation_id);row={...row,state:"meta_offlined",target_asset_version:asset.version};this.event(row,"delete.meta_offlined",{asset_version:asset.version});
   }
   const current=await this.authority(input,actor);asset=current.asset;
   if(!["deprecated","archived"].includes(asset.status)||asset.version!==row.target_asset_version)throw new SkillRevisionError(409,"delete tombstone changed");
   if(head.status!=="archived")await store.archiveHead(input.skill_id,input.team_id);
   const receipt={skill_id:input.skill_id,archived:true,operation_id:input.operation_id,native_version:head.version,asset_version:asset.version,metadata_preserved:true};
   this.db.prepare("UPDATE skill_delete_receipts SET state='complete',receipt_json=?,updated_at_ms=? WHERE operation_id=?").run(JSON.stringify(receipt),Date.now(),input.operation_id);this.event(row,"delete.complete",receipt);return receipt;
  }finally{store.releaseVersionWrite(input.skill_id,token);}
 }
}
// Structural capability declaration, not a runtime store or a user-controlled adapter.
declare const storeWithDb: import('./skill-store.interface.js').ISkillStore & {getRawDb():DatabaseSync;acquireVersionWrite?(id:string,token:string):void;releaseVersionWrite?(id:string,token:string):void};
