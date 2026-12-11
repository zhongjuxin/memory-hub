import { Hono } from 'hono';
import { z } from 'zod';
import { CoreAclError, type CoreAclClient } from '../middleware/core-acl.js';
import { PageRevisionCoordinator } from '../store/page-revision-coordinator.js';
const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),versions={expected_version:z.number().int().nonnegative(),expected_asset_version:z.number().int().positive()};
const stage=z.object({wiki_id:id,...versions,expected_parent_ref:z.string().nullable(),pages:z.array(z.object({ref:z.string().min(1),content:z.string().max(512*1024)}).strict()).min(1).max(20)}).strict();
const submit=z.object({wiki_id:id,stage_id:id,...versions,submit:z.literal(true)}).strict();
const get=z.object({wiki_id:id,stage_id:id,revision_id:id}).strict();
const review=z.object({wiki_id:id,stage_id:id,revision_id:id,...versions,action:z.enum(['approve','reject']),approve_opt_in:z.literal(true).optional(),note:z.string().max(2000).optional()}).strict();
const ownerApply=z.object({wiki_id:id,stage_id:id,revision_id:id,...versions,owner_apply:z.literal(true)}).strict();
const recover=z.object({wiki_id:id,stage_id:id,operation_id:z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/)}).strict();
const initialStage=stage.extend({initial_owner_publish:z.literal(true)}).strict();
const initialSubmit=submit.extend({initial_owner_publish:z.literal(true)}).strict();
const initialPublish=z.object({wiki_id:id,stage_id:id,revision_id:id,...versions,initial_owner_publish:z.literal(true)}).strict();
export function createPageRevisionRoutes(coordinator:PageRevisionCoordinator){const app=new Hono();app.post('/:operation',async c=>{
 const reply=(status:number,message:string,data:unknown=null)=>new Response(JSON.stringify({code:status===200?0:status,message,data}),{status,headers:{'content-type':'application/json'}});
 const context=c as unknown as{get(name:string):unknown},actor=context.get('knowledgeVerifiedActor')as{user_id?:string}|undefined,core=context.get('knowledgeCoreAclClient')as CoreAclClient|undefined;
 if(!actor?.user_id||!core)return reply(503,'TRUSTED_REVISION_CONTEXT_REQUIRED');const serviceId=c.req.header('x-tdai-service-id'),operationId=c.req.header('x-tdai-operation-id');if(!serviceId||!operationId||!/^[A-Za-z0-9._:-]{8,200}$/.test(operationId))return reply(400,'STABLE_OPERATION_ID_REQUIRED');
 let body:unknown;try{body=await c.req.json();}catch{return reply(400,'JSON_OBJECT_REQUIRED');}
 const ctx={serviceId,core,actorId:actor.user_id};try{let data:unknown;switch(c.req.param('operation')){case'initial-stage':data=await coordinator.initialStage(ctx,initialStage.parse(body),operationId);break;case'initial-submit':data=await coordinator.initialSubmit(ctx,initialSubmit.parse(body),operationId);break;case'initial-get':data=await coordinator.initialInspect(ctx,get.parse(body));break;case'initial-owner-publish':data=await coordinator.initialPublish(ctx,initialPublish.parse(body),operationId);break;case'initial-owner-recover':data=await coordinator.initialRecover(ctx,recover.parse(body));break;case'stage':data=await coordinator.stage(ctx,stage.parse(body),operationId);break;case'submit':data=await coordinator.submit(ctx,submit.parse(body),operationId);break;case'get':data=await coordinator.inspect(ctx,get.parse(body));break;case'owner-apply':data=await coordinator.ownerApply(ctx,ownerApply.parse(body),operationId);break;case'owner-recover':data=await coordinator.ownerRecover(ctx,recover.parse(body));break;case'review':data=await coordinator.review(ctx,review.parse(body),operationId);break;case'recover':data=await coordinator.recover(ctx,recover.parse(body));break;default:return reply(404,'REVISION_OPERATION_NOT_FOUND');}return reply(200,'ok',data);}catch(error){if(error instanceof z.ZodError)return reply(400,'INVALID_REVISION_FIELDS');if(error instanceof CoreAclError)return reply(error.status,error.message);return reply(503,'REVISION_INCOMPLETE_RECOVERY_REQUIRED');}
 });return app;}
