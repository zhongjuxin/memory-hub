import type {Hono} from 'hono';
import {z} from 'zod';
import type {PanelDeps} from '../../../panel-deps.js';
import {validatePanelMetaHeaders} from '../../middleware/validate-panel-headers.js';
import {respondControlError} from '../../envelope.js';
import {buildCtx,requireKnowledgeRead,runKs} from './common.js';
const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),versions={expected_version:z.number().int().nonnegative(),expected_asset_version:z.number().int().positive()};
const base={wiki_id:id,stage_id:id};
const stage=z.object({wiki_id:id,...versions,expected_parent_ref:z.string().nullable(),pages:z.array(z.object({ref:z.string().min(1),content:z.string().max(512*1024)}).strict()).min(1).max(20)}).strict();
const submit=z.object({...base,...versions,submit:z.literal(true)}).strict();
const get=z.object({...base,revision_id:id}).strict();
const review=z.object({...base,revision_id:id,...versions,action:z.enum(['approve','reject']),approve_opt_in:z.literal(true).optional(),note:z.string().max(2000).optional()}).strict();
const ownerApply=z.object({...base,revision_id:id,...versions,owner_apply:z.literal(true)}).strict();
const recover=z.object({...base,operation_id:z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/)}).strict();
const initialStage=stage.extend({initial_owner_publish:z.literal(true)}).strict();
const initialSubmit=submit.extend({initial_owner_publish:z.literal(true)}).strict();
const initialPublish=z.object({...base,revision_id:id,...versions,initial_owner_publish:z.literal(true)}).strict();
export function registerKnowledgePageRevisionRoutes(api:Hono,deps:PanelDeps){api.post('/knowledge/wiki/page/revision/:operation',validatePanelMetaHeaders(deps),async c=>{
 if(!/^[A-Za-z0-9._:-]{8,200}$/.test(c.req.header('x-tdai-operation-id')??''))return respondControlError(c,400,'STABLE_OPERATION_ID_REQUIRED');
 let raw:unknown;try{raw=await c.req.json();}catch{return respondControlError(c,400,'JSON_OBJECT_REQUIRED');}
 const op=c.req.param('operation');
 try{
  const data=op==='initial-stage'?initialStage.parse(raw):op==='initial-submit'?initialSubmit.parse(raw):op==='initial-owner-publish'?initialPublish.parse(raw):op==='initial-get'?get.parse(raw):op==='initial-owner-recover'?recover.parse(raw):op==='stage'?stage.parse(raw):op==='submit'?submit.parse(raw):op==='get'?get.parse(raw):op==='review'?review.parse(raw):op==='owner-apply'?ownerApply.parse(raw):(op==='recover'||op==='owner-recover')?recover.parse(raw):null;
  if(!data)return respondControlError(c,404,'REVISION_OPERATION_NOT_FOUND');
  const ctx=buildCtx(c),gate=await requireKnowledgeRead(deps,c,ctx,data.wiki_id,{action:(op==='get'||op==='initial-get')?'read':'write'});if('error'in gate)return gate.error;
  // Native Knowledge repeats current owner/reviewer/self/epoch/deny rules; BFF
  // never supplies caller identity, status, content_ref or credentials in JSON.
  return runKs(c,()=>deps.knowledgeClientFactory(ctx.instanceId).wikiRevision(op as 'stage'|'submit'|'get'|'review'|'recover'|'owner-apply'|'owner-recover'|'initial-stage'|'initial-submit'|'initial-get'|'initial-owner-publish'|'initial-owner-recover',data));
 }catch(error){if(error instanceof z.ZodError)return respondControlError(c,400,'INVALID_REVISION_FIELDS');throw error;}
 });}
