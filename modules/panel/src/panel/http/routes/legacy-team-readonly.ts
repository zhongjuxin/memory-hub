import type { Hono } from 'hono';
import type {} from '../middleware/request-logger.js';
import { z } from 'zod';
import type { PanelDeps } from '../../panel-deps.js';
import { readCookie } from '../../auth/cookies.js';
import type { MetaEnvelope } from '../../kernel/envelope.js';
import { executeMetaFetch, KernelFetchError } from '../../kernel/transport-fetch.js';
import type { MetaCallContext } from '../../kernel/types.js';
import { respondControlError, respondEnvelope } from '../envelope.js';

const scopeSchema = z.object({
  team_id: z.string().min(1).max(200), asset_id: z.string().min(1).max(300),
  user_id: z.string().min(1).max(200).optional(),
  block_id: z.string().min(1).max(300).optional(),
  layer: z.enum(['L0', 'L1']).optional(), query: z.string().max(8000).optional(),
  session_id: z.string().min(1).max(1000).optional(),
  limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).max(1000000).optional(),
}).strict();
const actions = new Set(['team-list', 'team-get', 'members', 'team-assets', 'layer', 'search', 'owner-layer']);
const ownerAssetSchema = z.object({asset_id:z.string(),team_id:z.string(),owner_user_id:z.string(),asset_type:z.literal('chat_memory'),status:z.string(),version:z.number().int().nonnegative().optional(),visibility:z.enum(['private','team','restricted']),expires_at:z.string().nullable().optional()});
const ownerAgentSchema = z.object({agent_id:z.string(),team_id:z.string(),owner_user_id:z.string(),status:z.string(),visibility:z.string()});
const ownerMessagesSchema = z.object({messages:z.array(z.object({id:z.string(),team_id:z.string(),agent_id:z.string(),user_id:z.string(),session_id:z.string(),role:z.string(),content:z.string(),timestamp:z.string()})),total:z.number().int().nonnegative()});
class OwnerReadFault extends Error { constructor(readonly code:number,readonly reason:string){super(reason);} }
interface PublishedItem { id: string; layer: string; content: string; state: string; created_at: string; }
interface PublishedPage { items: PublishedItem[]; total: number; limit: number; offset: number; publishedOnly: boolean; }
function isPublishedPage(value: unknown): value is PublishedPage {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return p.publishedOnly === true && Number.isSafeInteger(p.total) && Number(p.total) >= 0 &&
    Array.isArray(p.items) && p.items.every((r: unknown) => r !== null && typeof r === 'object' &&
      'id' in r && typeof r.id === 'string' && 'content' in r && typeof r.content === 'string' &&
      'state' in r && r.state === 'PUBLISHED' && 'created_at' in r && typeof r.created_at === 'string');
}

/** Cookie-only read facade. Original session user key always reaches Core; no owner impersonation.
 * The adapter fixes team/asset; Core remains authoritative for every target selector, ACL and epoch.
 * Deliberately separate from native owner-scoped chat-memory/layer and all mutation routes.
 */
export function registerLegacyTeamReadonlyRoutes(api: Hono, deps: PanelDeps): void {
  api.post('/legacy-team/:action', async (c) => {
    c.header('cache-control', 'no-store');
    const action = c.req.param('action');
    if (!actions.has(action)) return respondControlError(c, 404, 'LEGACY_TEAM_READONLY');
    // This cookie facade never accepts a header-only identity or caller-supplied service credential.
    if (c.req.header('x-tdai-user-key') || c.req.header('authorization')) return respondControlError(c, 403, 'COOKIE_SESSION_ONLY');
    if (c.req.header('origin') !== new URL(c.req.url).origin) return respondControlError(c, 403, 'CSRF_ORIGIN_MISMATCH');
    if (new URL(c.req.url).search) return respondControlError(c, 400, 'QUERY_PARAM_FORBIDDEN');
    const token = readCookie(c.req.header('cookie'), deps.config.auth.sessionCookieName);
    const candidate = deps.auth.getSession(token);
    const session = candidate ? await deps.auth.verifySession(candidate.instanceId, token, c.get('reqId')) : null;
    if (!session?.userKey || !session.coreUserId) return respondControlError(c, 401, 'SESSION_REQUIRED');
    const suppliedInstance = c.req.header('x-tdai-service-id');
    if (suppliedInstance && suppliedInstance !== session.instanceId) return respondControlError(c, 403, 'INSTANCE_ROUTE_FORBIDDEN');
    const parsed = scopeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return respondControlError(c, 400, 'INVALID_LEGACY_TEAM_REQUEST');
    const p = parsed.data;
    if (p.user_id !== undefined && p.user_id !== session.coreUserId) return respondControlError(c, 403, 'INSTANCE_ROUTE_FORBIDDEN');
    if (p.block_id !== undefined && p.block_id !== p.asset_id) return respondControlError(c, 403, 'TEAM_ACCESS_DENIED');
    const entry = deps.instanceRegistry.resolve(session.instanceId);
    const ctx: MetaCallContext = { instanceId: session.instanceId, gatewayEndpoint: entry.gateway_endpoint,
      gatewayApiKey: entry.api_key, userKey: session.userKey, reqId: c.get('reqId') };
    const callPublished = (limit: number, offset: number, query = '') => executeMetaFetch<MetaEnvelope<unknown>>({
      endpoint: ctx.gatewayEndpoint, apiKey: ctx.gatewayApiKey, serviceId: ctx.instanceId,
      userKey: session.userKey, requestId: ctx.reqId,
    }, '/v3/compat/legacy/published/query', { team_id: p.team_id, asset_id: p.asset_id,
      layer: 'L1', query, limit, offset }, 'envelope');
    const ok = (data: unknown) => respondEnvelope(c, { code: 0, message: 'ok', request_id: c.get('reqId') ?? '', data });
    try {
      if(action==='owner-layer') {
        if(p.layer!=='L0') return respondControlError(c,400,'OWNER_L0_ONLY');
        const prefix=`chat_memory-${p.team_id}-`;
        if(!p.asset_id.startsWith(prefix)) return respondControlError(c,403,'TEAM_ACCESS_DENIED');
        const agentId=p.asset_id.slice(prefix.length);
        const requireMeta=async(actionName:'asset/get'|'agent/get'|'team/get'|'team-member/get'|'acl/check',body:Record<string,unknown>)=>{
          const env=await deps.metaKernel.invoke(actionName,body,ctx);
          if(env.code!==0) throw new OwnerReadFault(env.code,env.code===404?'OWNER_ASSET_NOT_FOUND':env.code===403?'OWNER_ACCESS_DENIED':'OWNER_AUTHORITY_UNAVAILABLE');
          return env.data;
        };
        // Two full current authorization fences bracket the owner query. Never publish/cache the raw result.
        const fence=async()=>{
          const current=await deps.auth.verifySession(session.instanceId,token,c.get('reqId'));
          if(!current || current.coreUserId!==session.coreUserId || current.coreAuthEpoch!==session.coreAuthEpoch || current.revocationEpoch!==session.revocationEpoch) throw new OwnerReadFault(401,'SESSION_REQUIRED');
          const rawAsset=await requireMeta('asset/get',{asset_id:p.asset_id});
          const asset=ownerAssetSchema.safeParse(rawAsset);
          if(!asset.success) throw new OwnerReadFault(503,'INVALID_OWNER_ASSET_RESPONSE');
          const a=asset.data;
          if(a.asset_id!==p.asset_id || a.team_id!==p.team_id || a.owner_user_id!==session.coreUserId) throw new OwnerReadFault(403,'OWNER_ONLY');
          if(!['active','approved'].includes(a.status) || (a.expires_at && (!Number.isFinite(Date.parse(a.expires_at))||Date.parse(a.expires_at)<=Date.now()))) throw new OwnerReadFault(403,'OWNER_ASSET_UNAVAILABLE');
          const agent=ownerAgentSchema.safeParse(await requireMeta('agent/get',{agent_id:agentId}));
          if(!agent.success) throw new OwnerReadFault(503,'INVALID_OWNER_AGENT_RESPONSE');
          if(agent.data.team_id!==p.team_id || agent.data.agent_id!==agentId || agent.data.owner_user_id!==session.coreUserId || agent.data.status!=='active') throw new OwnerReadFault(403,'OWNER_ONLY');
          const team=await requireMeta('team/get',{team_id:p.team_id});
          const member=await requireMeta('team-member/get',{team_id:p.team_id,user_id:session.coreUserId});
          if(!team||typeof team!=='object'||!('status' in team)||team.status!=='active'||!member||typeof member!=='object'||!('status' in member)||member.status!=='active')throw new OwnerReadFault(401,'OWNER_MEMBERSHIP_REVOKED');
          const acl=await requireMeta('acl/check',{asset_id:p.asset_id,user_id:session.coreUserId,agent_id:agentId,action:'read'});
          if(!acl||typeof acl!=='object'||!('allowed' in acl)||acl.allowed!==true)throw new OwnerReadFault(403,'OWNER_ACCESS_DENIED');
          const after=await deps.auth.verifySession(session.instanceId,token,c.get('reqId'));
          if(!after||after.coreUserId!==session.coreUserId||after.coreAuthEpoch!==current.coreAuthEpoch||after.revocationEpoch!==current.revocationEpoch)throw new OwnerReadFault(401,'SESSION_REQUIRED');
          return {epoch:current.coreAuthEpoch,revocation:current.revocationEpoch,assetVersion:a.version??null,owner:a.owner_user_id,assetStatus:a.status,visibility:a.visibility,agentVisibility:agent.data.visibility};
        };
        const before=await fence();
        const result=await executeMetaFetch<MetaEnvelope<unknown>>({endpoint:ctx.gatewayEndpoint,apiKey:ctx.gatewayApiKey,serviceId:ctx.instanceId,userKey:session.userKey,requestId:ctx.reqId,
          extraHeaders:{'x-tdai-auth-epoch':String(before.epoch)}},'/v3/conversation/query',{
          team_id:p.team_id,agent_id:agentId,user_id:session.coreUserId,...(p.session_id!==undefined?{session_id:p.session_id}:{}),limit:p.limit??20,offset:p.offset??0},'envelope');
        if(result.code!==0)return respondEnvelope(c,result);
        const messages=ownerMessagesSchema.safeParse(result.data);
        if(!messages.success)throw new OwnerReadFault(503,'INVALID_OWNER_L0_RESPONSE');
        if(messages.data.messages.some(r=>r.user_id!==session.coreUserId||r.team_id!==p.team_id||r.agent_id!==agentId||(p.session_id!==undefined&&r.session_id!==p.session_id)))throw new OwnerReadFault(503,'FOREIGN_OWNER_L0_RESPONSE');
        const after=await fence();
        if(JSON.stringify(before)!==JSON.stringify(after))throw new OwnerReadFault(409,'OWNER_AUTHORIZATION_CHANGED');
        c.header('x-legacy-owner-read-fence','current-before-and-after');
        return ok({layer:'L0',items:messages.data.messages.map(r=>({id:r.id,role:r.role,title:`${r.role} @ ${r.session_id}`,body:r.content,tags:[r.role],refs:[],created_at:r.timestamp})),total:messages.data.total,limit:p.limit??20,offset:p.offset??0,
          ownerOnly:true,publishedOnly:false,sessionScope:p.session_id===undefined?'owner-team-agent-cross-session':'exact-session'});
      }
      // Even metadata is bounded to an approved shared chat asset readable by the current actor.
      // This is not a session/auth-only shortcut around the publication or explicit-deny gate.
      const gate = await callPublished(action === 'layer' || action === 'search' ? p.limit ?? (action === 'search' ? 30 : 50) : 1,
        action === 'layer' || action === 'search' ? p.offset ?? 0 : 0, action === 'search' ? p.query?.trim() ?? '' : '');
      if (gate.code !== 0) return respondEnvelope(c, gate);
      if (!isPublishedPage(gate.data)) return respondControlError(c, 503, 'LEGACY_PUBLISHED_INVALID_RESPONSE');
      if (action === 'layer' || action === 'search') {
        if (p.layer === 'L0') return respondControlError(c, 501, 'LEGACY_L0_PUBLICATION_AUTHORITY_REQUIRED');
        if (action === 'search' && !p.query?.trim()) return respondControlError(c, 400, 'QUERY_REQUIRED');
        const items = gate.data.items.map(r => ({ id: r.id, title: '团队记忆', body: r.content,
          refs: [], tags: [], created_at: r.created_at, ...(action === 'search' ? { score: 1.0 } : {}) }));
        return ok(action === 'search' ? { items, total: gate.data.total, limit: p.limit ?? 30, offset: p.offset ?? 0 } :
          { layer: 'L1', items, total: gate.data.total, limit: p.limit ?? 50, offset: p.offset ?? 0 });
      }
      if (action === 'members') return respondEnvelope(c, await deps.metaKernel.invoke('team-member/list',
        { team_id: p.team_id, limit: p.limit ?? 20, offset: p.offset ?? 0 }, ctx));
      if (action === 'team-get' || action === 'team-list') {
        const team = await deps.metaKernel.invoke('team/get', { team_id: p.team_id }, ctx);
        if (team.code !== 0 || action === 'team-get') return respondEnvelope(c, team);
        return ok({ items: (p.offset ?? 0) === 0 ? [team.data] : [], total: 1, limit: p.limit ?? 20, offset: p.offset ?? 0 });
      }
      const asset = await deps.metaKernel.invoke('asset/get', { asset_id: p.asset_id }, ctx);
      if (asset.code !== 0) return respondEnvelope(c, asset);
      if (!asset.data || typeof asset.data !== 'object') return respondControlError(c, 503, 'INVALID_ASSET_RESPONSE');
      const a = asset.data as Record<string, unknown>;
      return ok({ items: [{ id: p.asset_id, title: typeof a.name === 'string' ? a.name : '团队记忆',
        summary: typeof a.description === 'string' ? a.description : '', uploaded_by_user_id: a.owner_user_id,
        updated_at_ms: typeof a.updated_at === 'string' ? Date.parse(a.updated_at) : null,
        layer_counts: { L0_messages: null, L1: gate.data.total, L2: null, L3: null },
        layer_status: { L0: 'PUBLICATION_AUTHORITY_REQUIRED', L1: 'PUBLISHED_ONLY' }, bound_agent_count: 0, scope: 'team' }], total: 1 });
    } catch (error) {
      return respondControlError(c, error instanceof OwnerReadFault ? error.code : error instanceof KernelFetchError ? error.httpStatus : 503,
        error instanceof OwnerReadFault ? error.reason : 'LEGACY_TEAM_READ_UNAVAILABLE');
    }
  });
}
