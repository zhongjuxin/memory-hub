import { currentWorker, stageWorkerWrite, WorkerAuthorizationError } from "./trusted-worker.js";
import { taskStorage } from "./worker-staging.js";
import { SkillCore } from "../skill/skill-core.js";
import { SkillResourceStore } from "../skill/skill-resource-store.js";
import { SkillVersioning } from "../skill/skill-versioning.js";

/** Fork the real SkillCore facade, not mock its business rules. Its version
 * store writes to a task-local row overlay until reviewer-authorized commit. */
export function taskSkillCore(core: SkillCore): SkillCore {
  if (!currentWorker()) return core;
  const original = core as any;
  const versioning = original.versioning as any;
  const store = original.store as any;
  if (!store?.getRawDb || !store.appendVersionSync) throw new WorkerAuthorizationError("WORKER_SKILL_SQLITE_REQUIRED");
  const storage = taskStorage(versioning.storage);
  const overlay = new Map<string, any>();
  const view = new Proxy(store,{get(target,property) {
    const name=String(property), fn=target[property];
    if(name==="appendVersion") return async (input:any) => {
      const head=overlay.get(input.skill_id) ?? await target.getHead(input.skill_id,input.team_id);
      if(head && input.skill_id!==currentWorker()!.context.assetId) throw new WorkerAuthorizationError("WORKER_SKILL_ASSET_GRANT_REQUIRED");
      const row={...input,row_id:`staged-${input.skill_id}-${(head?.version??0)+1}`,version:(head?.version??0)+1,is_head:true,owner_agent_id:input.owner_agent_id??input.agent_id,manifest:input.manifest??[],status:"active",metadata_json:input.metadata_json??"{}",created_at_ms:Date.now(),updated_at_ms:Date.now()};
      overlay.set(input.skill_id,row);
      await stageWorkerWrite("skill.appendVersion",{input,expectedVersion:head?.version??0},async()=>target.appendVersion(input));
      return row;
    };
    if(name==="getHead"||name==="getHeadIncludingArchived") return async (id:string,team:string) => {const row=overlay.get(id);return row&&row.team_id===team?row:fn.call(target,id,team);};
    if(name==="getByVersion") return async (id:string,version:number,team:string) => {const row=overlay.get(id);return row&&row.version===version&&row.team_id===team?row:fn.call(target,id,version,team);};
    if (/^(delete|archive|update|cleanup)/.test(name)) return async()=>0;
    return typeof fn==="function"?fn.bind(target):fn;
  }});
  const resources = new SkillResourceStore({storage,maxResourceSizeBytes:original.resources?.maxResourceSizeBytes??10*1024*1024});
  const stagedVersioning = new SkillVersioning({store:view,resources,storage});
  return new SkillCore({store:view,resources,versioning:stagedVersioning,versionTtlSeconds:0,maxNonHeadVersions:0});
}
