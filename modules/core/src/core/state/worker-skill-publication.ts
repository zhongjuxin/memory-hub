import { randomUUID } from "node:crypto";
import type { WorkerAuthority, WorkerCandidate } from "./worker-candidates.js";
/** Runs under the existing authoritative metadata writer fence, with no await.
 * The generated Skill is a reviewed team asset, not a personal Skill migration. */
export function publishWorkerSkillAsset(authority:WorkerAuthority,c:WorkerCandidate,input:any,reviewer:{actorId:string;authEpoch:number}):void {
  const db=authority.db,ctx=c.context,now=new Date().toISOString();
  if(input.team_id!==ctx.teamId || input.owner_agent_id!==ctx.agentId || input.user_id!==ctx.actorId || typeof input.skill_id!=="string" || !input.skill_id)throw new Error("WORKER_SKILL_SCOPE_MISMATCH");
  const existing=db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(input.skill_id);
  if(existing) {
    if(existing.team_id!==ctx.teamId || existing.asset_type!=="skill" || input.skill_id!==ctx.assetId)throw new Error("WORKER_SKILL_ASSET_GRANT_REQUIRED");
    authority.assertCurrent({actorId:ctx.actorId,teamId:ctx.teamId,agentId:ctx.agentId,assetIds:[input.skill_id],actions:["write"],authEpoch:ctx.epoch,operationId:ctx.operationId,requireCapture:true,reviewer});
  } else {
    db.prepare(`INSERT INTO meta_assets(asset_id,team_id,asset_type,name,description,owner_user_id,source_type,source_ref,version,visibility,status,created_at,updated_at,metadata_json)
      VALUES(?,?,'skill',?,?,?,'extracted',?,1,'team','approved',?,?,?)`).run(input.skill_id,ctx.teamId,input.name,input.description??null,ctx.actorId,c.id,now,now,JSON.stringify({source_refs:[c.id,ctx.operationId],worker_review:{actor_id:reviewer.actorId,auth_epoch:reviewer.authEpoch,at:now}}));
    db.prepare(`INSERT INTO meta_agent_fixed_assets(id,agent_id,asset_id,asset_type,injection_mode,priority,created_by,created_at) VALUES(?,?,?,'skill','reference',50,?,?)`)
      .run(randomUUID(),ctx.agentId,input.skill_id,reviewer.actorId,now);
  }
  db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES('worker_skill_approved',?,?,?,?,?)")
    .run(reviewer.actorId,ctx.teamId,input.skill_id,JSON.stringify({candidate_id:c.id,source_actor:ctx.actorId,operation_id:ctx.operationId}),now);
}
