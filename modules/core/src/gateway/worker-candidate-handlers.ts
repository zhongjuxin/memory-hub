import { drainWorkerOutbox } from "../core/state/worker-outbox.js";
import type { V2RouterDeps } from "./v2-router.js";
import type { V2AuthContext, ApiResponseEnvelope } from "./v2-schemas.js";
import { workerAuthority, readCandidate, candidateView, saveCandidate, publishCandidate } from "../core/state/worker-candidates.js";
import type { WorkerCandidate } from "../core/state/worker-candidates.js";
import { z } from "zod";
const scopeSchema=z.object({team_id:z.string().min(1)});
const schemas={list:scopeSchema.extend({agent_id:z.string().min(1).optional(),limit:z.number().int().min(1).max(100).optional(),offset:z.number().int().min(0).optional()}).strict(),get:scopeSchema.extend({candidate_id:z.string().min(1)}).strict(),review:scopeSchema.extend({candidate_id:z.string().min(1),decision:z.enum(["approve","reject"]),expected_version:z.number().int().min(1)}).strict()};

type Handler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;
export function makeWorkerCandidateRouteTable(): Record<string, Handler> {
  return Object.fromEntries(["list","get","review"].map(action => [`/v3/worker/candidate/${action}`, async (body: unknown, auth: V2AuthContext, requestId: string, raw: unknown): Promise<ApiResponseEnvelope> => {
    const deps = raw as V2RouterDeps;
    const fail = (code: number, message: string): never => { throw Object.assign(new Error(message),{code}); };
    try {
      const actor = deps.requestTrustedActor;
      if (!actor || !deps.getMetadataService) fail(401,"TRUSTED_USER_AUTH_REQUIRED");
      const parsed=schemas[action as keyof typeof schemas].safeParse(body);
      if(!parsed.success)fail(400,"WORKER_CANDIDATE_REQUEST_INVALID");
      const input = parsed.data as Record<string,unknown>;
      const teamId = typeof input.team_id === "string" ? input.team_id : "";
      if (!teamId) fail(400,"WORKER_TEAM_REQUIRED");
      await actor!.revalidate();
      const meta = await deps.getMetadataService!(auth.serviceId);
      const member = await meta.getTeamMember(teamId,actor!.userId);
      if (member?.status !== "active") fail(403,"WORKER_TEAM_DENIED");
      const authority = workerAuthority(meta);
      const canRead = async (c: WorkerCandidate) => c.context.teamId === teamId && (await meta.checkAssetPermission({ user_id: actor!.userId, asset_id: c.context.assetId, action: "read" })).allowed;
      if (action === "list") {
        const limit = input.limit === undefined ? 20 : Number(input.limit), offset = input.offset === undefined ? 0 : Number(input.offset);
        if (!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0) fail(400,"WORKER_PAGINATION_INVALID");
        const rows = authority.db.prepare("SELECT document_json FROM f2_worker_candidates WHERE team_id=? ORDER BY rowid DESC").all(teamId) as Array<{document_json:string}>;
        const accessible: Array<ReturnType<typeof candidateView>> = [];
        for(const row of rows) { const c:WorkerCandidate=JSON.parse(row.document_json); if ((!input.agent_id||c.context.agentId===input.agent_id)&&await canRead(c)) accessible.push(candidateView(c)); }
        return {code:0,message:"ok",request_id:requestId,data:{items:accessible.slice(offset,offset+limit),total:accessible.length}};
      }
      if(typeof input.candidate_id!=="string") fail(400,"WORKER_CANDIDATE_REQUIRED");
      let c = readCandidate(authority.db,input.candidate_id as string);
      if(!c||!await canRead(c)) fail(404,"WORKER_CANDIDATE_NOT_FOUND");
      if(action==="get") return {code:0,message:"ok",request_id:requestId,data:{item:candidateView(c!),summary:c!.operations.map(op=>({kind:op.label.split(".")[0],label:op.label,bytes:Buffer.byteLength(JSON.stringify(op.payload))}))}};
      if(input.decision!=="approve"&&input.decision!=="reject") fail(400,"WORKER_REVIEW_DECISION_INVALID");
      if(c!.context.actorId===actor!.userId) fail(403,"WORKER_SELF_REVIEW_DENIED");
      if(!["admin","reviewer"].includes(member!.role)) fail(403,"WORKER_REVIEW_ROLE_REQUIRED");
      if(!Number.isInteger(input.expected_version)||Number(input.expected_version)<1) fail(400,"WORKER_EXPECTED_VERSION_REQUIRED");
      const terminal=input.decision==="approve"?"approved":"rejected";
      if(c!.state===terminal) return {code:0,message:"ok",request_id:requestId,data:{item:candidateView(c!),duplicate:true}};
      if(c!.state!=="candidate") fail(409,"WORKER_CANDIDATE_TERMINAL");
      if(c!.version!==input.expected_version) fail(409,"WORKER_CANDIDATE_VERSION_CONFLICT");
      await actor!.revalidate();
      const store = deps.getStore(), storage = deps.getStorage?.();
      // Candidates that carry skill writes must publish on the connection that
      // owns the skill tables. A resource-bearing skill stages both
      // skill.appendVersion and storage.put/append, so "no memory store.*
      // operation plus at least one skill.* operation" selects the SkillCore
      // store. In standalone sqlite the request store can be a pooled second
      // connection to vectors.db, which the handle-identity guard in
      // publishCandidate would refuse even though the publication is atomic.
      const skillCore = (deps as any).getSkillCore?.();
      const ops = c!.operations;
      const skillPublish = ops.length > 0
        && ops.some((op) => op.label.startsWith("skill."))
        && !ops.some((op) => op.label.startsWith("store."));
      const publishStore = skillPublish && skillCore?.store?.getRawDb ? skillCore.store : store;
      authority.db.exec("BEGIN IMMEDIATE");
      try {
        const current=readCandidate(authority.db,c!.id);
        if(!current||current.state!=="candidate"||current.version!==input.expected_version) throw Object.assign(new Error("WORKER_CANDIDATE_VERSION_CONFLICT"),{code:409});
        c=current;
        // Same authoritative sync checker for generation and reviewer membership,
        // epoch, role, non-self-review and explicit deny.
        authority.assertCurrent({actorId:c.context.actorId,teamId:c.context.teamId,agentId:c.context.agentId,assetIds:[c.context.assetId],actions:["write"],authEpoch:c.context.epoch,operationId:c.context.operationId,requireCapture:true,reviewer:{actorId:actor!.userId,authEpoch:actor!.authEpoch}});
        if(input.decision==="reject") { c.state="rejected"; c.version++; c.updated_at=new Date().toISOString(); saveCandidate(authority.db,c); }
        authority.db.exec("COMMIT");
      }catch(e){authority.db.exec("ROLLBACK");throw e;}
      if(input.decision==="approve") {
        publishCandidate(authority,c!,{actorId:actor!.userId,authEpoch:actor!.authEpoch},publishStore,storage,skillCore);
        // Approval, not generation, unlocks the real continuation task.
        // Intent was committed with the memory publication, before approved metadata.
        // Retry/restart handoff cannot repeat model work or queue a second stable task.
        await drainWorkerOutbox((store as any).getRawDb(),meta,async(ctx,rounds)=>{
          if(!deps.notifyPipeline)throw new Error("WORKER_PIPELINE_UNAVAILABLE");
          await deps.notifyPipeline(ctx.instanceId,ctx.sessionId,rounds,ctx.teamId,ctx.agentId,ctx);
        },deps.stateBackend);
      }
      return {code:0,message:"ok",request_id:requestId,data:{item:candidateView(c!),duplicate:false}};
    } catch(error) {
      const code=Number((error as any).code); const message=error instanceof Error&&/^[A-Z_]+$/.test(error.message)?error.message:"WORKER_CANDIDATE_UNAVAILABLE";
      return {code:[400,401,403,404,409].includes(code)?code:503,message,request_id:requestId,data:{reason:message}};
    }
  }]));
}
