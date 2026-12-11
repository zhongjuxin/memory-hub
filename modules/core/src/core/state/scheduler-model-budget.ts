import { createHash, randomUUID } from "node:crypto";
import type { SchedulerCallReceipt, SchedulerModelCall } from "./scheduler-plan-store.js";

/** Service transport options are server configuration, never model/plan JSON. */
export interface SchedulerModelBudgetOptions {
  coreUrl: string;
  serviceBearer: string;
  instanceId: string;
  grantId: string;
  teamId: string;
  assetId: string;
  sourceVersion: string;
  operationId: string;
  coreFetch?: typeof fetch;
  /** Real provider SDK fetch, including deterministic fake HTTP in F2. No retry is installed. */
  modelFetch?: typeof fetch;
}
export class SchedulerModelBudgetError extends Error {
  constructor(readonly code: string) { super(code); }
}
/** One guarded fetch instance is scoped to one issued generation. */
export function createSchedulerGuardedModelFetch(options: SchedulerModelBudgetOptions): typeof fetch {
  const coreUrl=new URL(options.coreUrl);
  if(coreUrl.username || coreUrl.password || coreUrl.search || coreUrl.hash ||
    !(coreUrl.protocol==='https:' || (coreUrl.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(coreUrl.hostname))) ||
    !options.serviceBearer) throw new SchedulerModelBudgetError('SCHEDULER_BUDGET_TRANSPORT_REQUIRED');
  const coreFetch=options.coreFetch??globalThis.fetch.bind(globalThis),modelFetch=options.modelFetch??globalThis.fetch.bind(globalThis);
  let isolated=false;
  const seenRequests=new Set<string>();
  const verify=async(model_call?:SchedulerModelCall):Promise<SchedulerCallReceipt|undefined>=>{
    const response=await coreFetch(options.coreUrl.replace(/\/$/,'')+'/v3/worker/grant/verify',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{'content-type':'application/json',authorization:'Bearer '+options.serviceBearer,'x-tdai-service-id':options.instanceId},
      body:JSON.stringify({grant_id:options.grantId,team_id:options.teamId,asset_id:options.assetId,source_version:options.sourceVersion,operation_id:options.operationId,...(model_call?{model_call}:{})}),
    });
    const value=await response.json() as {code?:number;message?:string;data?:{valid?:boolean;model_call?:SchedulerCallReceipt}};
    if(!response.ok || value.code!==0 || value.data?.valid!==true)throw new SchedulerModelBudgetError(value.message??'SCHEDULER_BUDGET_AUTHORITY_UNAVAILABLE');
    return value.data.model_call;
  };
  return async(input,init)=>{
    if(isolated)throw new SchedulerModelBudgetError('SCHEDULER_MODEL_TASK_ISOLATED');
    // Construct the exact outgoing request first. Bounds apply to actual SDK JSON,
    // not caller-reported token metadata. UTF-8 bytes are a conservative input upper
    // bound for supported text JSON; multimodal/opaque bodies are not supported.
    const request=new Request(input,init),text=await request.clone().text();
    let payload:Record<string,unknown>;try{payload=JSON.parse(text);}catch{throw new SchedulerModelBudgetError('SCHEDULER_MODEL_JSON_REQUIRED');}
    if(!payload || Array.isArray(payload) || typeof payload.model!=='string' || (!Array.isArray(payload.messages)&&typeof payload.input!=='string'&&!Array.isArray(payload.input)))throw new SchedulerModelBudgetError('SCHEDULER_MODEL_TEXT_REQUEST_REQUIRED');
    const bounds=[payload.max_output_tokens,payload.max_completion_tokens,payload.max_tokens].filter(v=>v!==undefined);
    if(!bounds.length||bounds.some(v=>!Number.isSafeInteger(v)||Number(v)<1))throw new SchedulerModelBudgetError('SCHEDULER_MODEL_OUTPUT_BOUND_REQUIRED');
    const output=Math.max(...bounds.map(Number));
    const textOnly=(value:unknown):boolean=>typeof value==='string'||value===null||(Array.isArray(value)&&value.every(part=>part&&typeof part==='object'&&['text','input_text','output_text'].includes(String((part as Record<string,unknown>).type))&&typeof (part as Record<string,unknown>).text==='string'));
    if(Array.isArray(payload.messages)&&payload.messages.some(m=>!m||typeof m!=='object'||!textOnly((m as Record<string,unknown>).content)))throw new SchedulerModelBudgetError('SCHEDULER_MODEL_MULTIMODAL_UNSUPPORTED');
    if(Array.isArray(payload.input)&&payload.input.some(m=>!m||typeof m!=='object'||!textOnly((m as Record<string,unknown>).content)))throw new SchedulerModelBudgetError('SCHEDULER_MODEL_MULTIMODAL_UNSUPPORTED');
    const requestHash=createHash('sha256').update(JSON.stringify({url:request.url,method:request.method,body:text})).digest('hex');
    if(seenRequests.has(requestHash))throw new SchedulerModelBudgetError('SCHEDULER_MODEL_REQUEST_REPLAY_FORBIDDEN');
    seenRequests.add(requestHash);
    const attempt=randomUUID();let claim:SchedulerCallReceipt|undefined;
    try{
      claim=await verify({action:'claim',attempt_id:attempt,model:payload.model,input_tokens:Math.max(1,Buffer.byteLength(text,'utf8')),max_output_tokens:Number(output),request_sha256:requestHash});
      if(!claim?.dispatch_allowed || claim.state!=='UNKNOWN')throw new SchedulerModelBudgetError('SCHEDULER_MODEL_DISPATCH_ALREADY_CLAIMED');
      // UNKNOWN is durable before the irreversible provider request. A lost claim ACK
      // never dispatches; a lost completion ACK never causes model replay.
      const response=await modelFetch(request,{redirect:'error'});
      const bytes=await response.arrayBuffer();
      const completed=await verify({action:'complete',attempt_id:attempt,claim_id:claim.claim_id,outcome:response.ok?'received':'failed'});
      if(!response.ok || completed?.state!=='RECEIVED')throw new SchedulerModelBudgetError('SCHEDULER_MODEL_RESPONSE_FAILED');
      return new Response([204,205,304].includes(response.status)?null:bytes,{status:response.status,statusText:response.statusText,headers:response.headers});
    }catch(error){
      isolated=true;
      // Do not claim completion on transport ambiguity. UNKNOWN remains charged and
      // the authoritative plan refuses any new automatic attempt/run.
      throw error;
    }
  };
}
