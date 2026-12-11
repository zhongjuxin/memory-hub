import { createHash } from "node:crypto";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";

const scope = z.object({ team_id:z.string().min(1).max(200),asset_id:z.string().min(1).max(300),
  operation_id:z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/),request_hash:z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const usage = z.object({prompt_tokens:z.number().int().nonnegative().optional(),completion_tokens:z.number().int().nonnegative().optional(),total_tokens:z.number().int().nonnegative().optional()}).strict();
export const legacyModelAttemptSchemas = {
  claim:scope,
  complete:scope.extend({outcome:z.enum(["success","http_error","invalid_response","cancelled","unknown"]),usage_unknown:z.boolean(),
    usage:usage.optional(),upstream_status:z.number().int().min(100).max(599).optional()}).strict(),
};
interface Deps { requestTrustedService?:boolean;requestLegacyUserKey?:string;getMetadataService?:(id:string)=>Promise<MetadataService>; }
class Fault extends Error { constructor(readonly status:number,readonly reason:string){super(reason);} }
type Handler=(body:unknown,auth:V2AuthContext,requestId:string,deps:unknown)=>Promise<ApiResponseEnvelope>;

/** Durable receipt-only namespace. It never writes transcripts, memory or worker grants. */
export function makeLegacyModelAttemptRouteTable():Record<string,Handler> {
  return Object.fromEntries((["claim","complete"] as const).map(action=>["/v3/compat/legacy/model-attempt/"+action,async(body:unknown,auth:V2AuthContext,requestId:string,raw:unknown):Promise<ApiResponseEnvelope>=>{
    let db:DatabaseSync|undefined,transaction=false;
    try {
      const deps=raw as Deps;
      if(deps.requestTrustedService!==true)throw new Fault(401,"TRUSTED_SERVICE_AUTH_REQUIRED");
      if(!deps.requestLegacyUserKey||!deps.getMetadataService)throw new Fault(401,"TRUSTED_USER_AUTH_REQUIRED");
      const completeInput=action==="complete"?legacyModelAttemptSchemas.complete.parse(body):undefined;
      const input=completeInput??legacyModelAttemptSchemas.claim.parse(body);
      if(completeInput && ((!completeInput.usage_unknown && (!completeInput.usage || completeInput.usage.prompt_tokens===undefined || completeInput.usage.completion_tokens===undefined)) || (completeInput.usage_unknown && completeInput.usage!==undefined)))throw new Fault(400,"INVALID_MODEL_ATTEMPT_USAGE");
      const meta=await deps.getMetadataService(auth.serviceId),actor=await meta.verifyAuth(deps.requestLegacyUserKey);
      if(!actor||actor.status!=="active")throw new Fault(401,"INVALID_CORE_KEY");
      let authority:ReturnType<MetadataService["getWorkerFenceAuthority"]>;
      try{authority=meta.getWorkerFenceAuthority();}catch{throw new Fault(501,"LEGACY_MODEL_ATTEMPT_SQLITE_REQUIRED");}
      db=authority.db;
      const check=()=>{
        const key=db!.prepare("SELECT status,expires_at FROM meta_user_keys WHERE key_value=? AND user_id=?").get(deps.requestLegacyUserKey!,actor.user_id);
        if(!key||key.status!=="active"||(typeof key.expires_at==="string"&&Date.parse(key.expires_at)<=Date.now()))throw new Fault(401,"INVALID_CORE_KEY");
        authority.assertCurrent({actorId:actor.user_id,teamId:input.team_id,assetIds:[input.asset_id],actions:["read"],authEpoch:actor.auth_epoch,operationId:requestId,requireCapture:false});
        const asset=db!.prepare("SELECT team_id,visibility,status,asset_type,expires_at FROM meta_assets WHERE asset_id=?").get(input.asset_id);
        if(!asset||asset.team_id!==input.team_id||asset.visibility!=="team"||asset.status!=="approved"||asset.asset_type!=="chat_memory"||(typeof asset.expires_at==="string"&&Date.parse(asset.expires_at)<=Date.now()))throw new Fault(403,"TEAM_ACCESS_DENIED");
        const prefix=`chat_memory-${input.team_id}-`;
        if(!input.asset_id.startsWith(prefix))throw new Fault(403,"TEAM_ACCESS_DENIED");
        const agentId=input.asset_id.slice(prefix.length),agent=db!.prepare("SELECT status,team_id,visibility FROM meta_agents WHERE agent_id=?").get(agentId);
        if(!agent||agent.status!=="active"||agent.team_id!==input.team_id||agent.visibility!=="team")throw new Fault(403,"TEAM_ACCESS_DENIED");
        authority.assertCurrent({actorId:actor.user_id,teamId:input.team_id,agentId,assetIds:[input.asset_id],actions:["read"],authEpoch:actor.auth_epoch,operationId:requestId,requireCapture:false});
      };
      db.exec("BEGIN IMMEDIATE");transaction=true;check();
      db.exec(`CREATE TABLE IF NOT EXISTS f2_legacy_model_attempts(
        scope_id TEXT PRIMARY KEY,instance_id TEXT NOT NULL,team_id TEXT NOT NULL,asset_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,operation_id TEXT NOT NULL,request_hash TEXT NOT NULL,auth_epoch INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('CLAIMED','success','http_error','invalid_response','cancelled','unknown')),
        usage_unknown INTEGER NOT NULL DEFAULT 1,result_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
        UNIQUE(instance_id,team_id,asset_id,actor_id,operation_id))`);
      const id=createHash("sha256").update(JSON.stringify([auth.serviceId,input.team_id,input.asset_id,actor.user_id,input.operation_id])).digest("hex");
      const old=db.prepare("SELECT request_hash,state,auth_epoch,result_json FROM f2_legacy_model_attempts WHERE scope_id=?").get(id);
      if(old&&old.request_hash!==input.request_hash)throw new Fault(409,"IDEMPOTENCY_CONFLICT");
      const now=new Date().toISOString();
      if(action==="claim") {
        if(old)throw new Fault(409,"MODEL_ATTEMPT_UNKNOWN_OR_ALREADY_STARTED_NO_REPLAY");
        db.prepare("INSERT INTO f2_legacy_model_attempts(scope_id,instance_id,team_id,asset_id,actor_id,operation_id,request_hash,auth_epoch,state,usage_unknown,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'CLAIMED',1,?,?)")
          .run(id,auth.serviceId,input.team_id,input.asset_id,actor.user_id,input.operation_id,input.request_hash,actor.auth_epoch,now,now);
      } else {
        if(!completeInput)throw new Fault(400,"INVALID_MODEL_ATTEMPT_REQUEST");
        if(!old)throw new Fault(404,"MODEL_ATTEMPT_NOT_FOUND");
        if(old.auth_epoch!==actor.auth_epoch)throw new Fault(409,"AUTH_EPOCH_STALE");
        const result=JSON.stringify({outcome:completeInput.outcome,usage_unknown:completeInput.usage_unknown,...(completeInput.usage?{usage:completeInput.usage}:{}),...(completeInput.upstream_status?{upstream_status:completeInput.upstream_status}:{})});
        if(old.state!=="CLAIMED") {
          if(old.result_json!==result)throw new Fault(409,"MODEL_ATTEMPT_TERMINAL_CONFLICT");
        } else {
          const changed=db.prepare("UPDATE f2_legacy_model_attempts SET state=?,usage_unknown=?,result_json=?,updated_at=? WHERE scope_id=? AND state='CLAIMED'").run(completeInput.outcome,Number(completeInput.usage_unknown),result,now,id);
          if(Number(changed.changes)!==1)throw new Fault(409,"MODEL_ATTEMPT_TERMINAL_CONFLICT");
        }
      }
      check();db.exec("COMMIT");transaction=false;
      return {code:0,message:"ok",request_id:requestId,data:{receipt_id:id,state:completeInput?.outcome??"CLAIMED",usage_unknown:completeInput?.usage_unknown??true}};
    } catch(error) {
      if(transaction){try{db?.exec("ROLLBACK");}catch{/* fail closed */}}
      let status=503,reason="LEGACY_MODEL_ATTEMPT_UNAVAILABLE";
      if(error instanceof Fault){status=error.status;reason=error.reason;}
      else if(error instanceof z.ZodError){status=400;reason="INVALID_MODEL_ATTEMPT_REQUEST";}
      else if(error&&typeof error==="object"&&"code" in error&&error.code==="permission_denied"){status=403;reason="TEAM_ACCESS_DENIED";}
      else if(error&&typeof error==="object"&&"code" in error&&error.code==="AUTH_EPOCH_STALE"){status=409;reason="AUTH_EPOCH_STALE";}
      return {code:status,message:reason,request_id:requestId,data:null};
    }
  }]));
}
