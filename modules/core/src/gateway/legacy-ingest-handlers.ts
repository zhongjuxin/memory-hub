import type { MetadataService } from '../metadata/service/metadata-service.js';
import type { ApiResponseEnvelope, V2AuthContext } from './v2-schemas.js';
import {
  initializeLegacyCandidates, LegacyCandidateError, submitLegacyCandidate,
  getLegacyCandidate, reviewLegacyCandidate, queryReviewedLegacy,
  type LegacyCandidateActor, type LegacyCandidateAuthority, type LegacyCandidateBinding,
} from './legacy-ingest-candidates.js';

interface Deps {
  requestTrustedService?: boolean;
  requestLegacyUserKey?: string;
  getMetadataService?: (instanceId: string) => Promise<MetadataService>;
}
type Handler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;
const prefix = '/v3/compat/legacy/ingest/';
const own = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !v.includes('\0');
function invalid(): never { throw new LegacyCandidateError(400,'INVALID_LEGACY_CANDIDATE_REQUEST'); }
function parse(body: unknown, action: string) {
  if (!own(body)) return invalid();
  const shared = ['team_id','agent_id','asset_id'];
  const fields: Record<string,string[]> = {
    submit: [...shared,'operation_id','session_id','messages'],
    get: [...shared,'candidate_id'],
    review: [...shared,'candidate_id','expected_version','action','operation_id'],
    published: [...shared,'layer','query','limit','offset'],
  };
  if (!fields[action] || Object.keys(body).some(k => !fields[action].includes(k))) return invalid();
  if (!text(body.team_id,200) || !text(body.agent_id,200) || !text(body.asset_id,300)) return invalid();
  if (action==='submit') {
    if (!text(body.operation_id,128) || !text(body.session_id,200) || !Array.isArray(body.messages) || body.messages.length<1 || body.messages.length>20 || body.messages.some(m=>!own(m) || Object.keys(m).some(k=>!['role','content'].includes(k)) || !['user','assistant','system','tool'].includes(String(m.role)) || !text(m.content,32000) || [...String(m.content)].length>8000)) return invalid();
  }
  if (['get','review'].includes(action) && (typeof body.candidate_id!=='string' || !/^lci-[a-f0-9]{64}$/.test(body.candidate_id))) return invalid();
  if (action==='review' && (!Number.isSafeInteger(body.expected_version) || Number(body.expected_version)<1 || !['approve','reject'].includes(String(body.action)) || !text(body.operation_id,128))) return invalid();
  if (action==='published' && (!['L0','L1'].includes(String(body.layer)) || (body.query!==undefined && (typeof body.query!=='string' || body.query.length>8000)) || (body.limit!==undefined && (!Number.isSafeInteger(body.limit) || Number(body.limit)<1 || Number(body.limit)>200)) || (body.offset!==undefined && (!Number.isSafeInteger(body.offset) || Number(body.offset)<0 || Number(body.offset)>1000000)))) return invalid();
  return body;
}

export function makeLegacyIngestRouteTable(): Record<string, Handler> {
  return Object.fromEntries(['submit','get','review','published'].map(action=>[prefix+action,async(body:unknown,auth:V2AuthContext,requestId:string,raw:unknown):Promise<ApiResponseEnvelope>=>{
    try {
      const deps=raw as Deps;
      if (deps.requestTrustedService!==true) throw new LegacyCandidateError(401,'TRUSTED_SERVICE_AUTH_REQUIRED');
      if (!deps.requestLegacyUserKey || !deps.getMetadataService) throw new LegacyCandidateError(401,'TRUSTED_USER_AUTH_REQUIRED');
      const input=parse(body,action);
      const meta=await deps.getMetadataService(auth.serviceId);
      const user=await meta.verifyAuth(deps.requestLegacyUserKey);
      if (!user || user.status!=='active') throw new LegacyCandidateError(401,'INVALID_CORE_KEY');
      let authority: LegacyCandidateAuthority;
      try { authority=meta.getWorkerFenceAuthority(); }
      catch { throw new LegacyCandidateError(501,'LEGACY_CANDIDATE_SQLITE_REQUIRED'); }
      const key=authority.db.prepare("SELECT key_id FROM meta_user_keys WHERE key_value=? AND user_id=? AND status='active' AND revoked_at IS NULL").get(deps.requestLegacyUserKey,user.user_id);
      if (!key || typeof key.key_id!=='string') throw new LegacyCandidateError(401,'INVALID_CORE_KEY');
      const actor: LegacyCandidateActor={userId:user.user_id,authEpoch:user.auth_epoch,keyId:key.key_id};
      const binding: LegacyCandidateBinding={instanceId:auth.serviceId,teamId:String(input.team_id),agentId:String(input.agent_id),assetId:String(input.asset_id)};
      initializeLegacyCandidates(authority.db);
      let data: unknown;
      if (action==='submit') data=submitLegacyCandidate(authority,binding,actor,{operationId:String(input.operation_id),sessionId:String(input.session_id),messages:input.messages as Array<{role:string;content:string}>});
      else if (action==='get') data=getLegacyCandidate(authority,binding,actor,String(input.candidate_id));
      else if (action==='review') data=reviewLegacyCandidate(authority,binding,actor,{candidateId:String(input.candidate_id),expectedVersion:Number(input.expected_version),action:input.action as 'approve'|'reject',operationId:String(input.operation_id)});
      else data=queryReviewedLegacy(authority,binding,actor,{layer:input.layer as 'L0'|'L1',query:input.query as string|undefined,limit:input.limit as number|undefined,offset:input.offset as number|undefined});
      return {code:0,message:'ok',request_id:requestId,data};
    } catch(error) {
      const status=error instanceof LegacyCandidateError ? error.status : error && typeof error==='object' && 'code' in error && error.code==='permission_denied' ? 403 : 503;
      const message=error instanceof LegacyCandidateError ? error.message : status===403 ? 'TEAM_ACCESS_DENIED' : 'LEGACY_CANDIDATE_AUTHORITY_UNAVAILABLE';
      return {code:status,message,request_id:requestId,data:null};
    }
  }]));
}
