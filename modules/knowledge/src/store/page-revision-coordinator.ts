import { CoreAclError, type CoreAclClient } from '../middleware/core-acl.js';
import { DurablePageRevisionStore, type CandidateHead, type PageEdit, type PromotionIntent, type PublishedAsset } from './page-revision-store.js';
interface CoreRevision {revision_id:string;asset_id:string;base_version:number;submitter_id:string;status:'candidate'|'approved'|'rejected'|'owner_applied'|'initial_intent'|'owner_published';snapshot_json:string;reviewed_by?:string|null;owner_binding_json?:string|null;owner_operation_id?:string|null;applied_by?:string|null;applied_asset_version?:number|null}
export interface PageRevisionContext {serviceId:string;core:CoreAclClient;actorId:string}
export interface StagePageRevision {wiki_id:string;expected_version:number;expected_asset_version:number;expected_parent_ref:string|null;pages:PageEdit[]}
export interface SubmitPageRevision {wiki_id:string;stage_id:string;expected_version:number;expected_asset_version:number;submit:true}
export interface ReviewPageRevision {wiki_id:string;stage_id:string;revision_id:string;expected_version:number;expected_asset_version:number;action:'approve'|'reject';approve_opt_in?:true;note?:string}
export class PageRevisionCoordinator {
 constructor(private readonly store:DurablePageRevisionStore){}
 private async authorized(c:PageRevisionContext,id:string,mode:'owner'|'reviewer'|'inspect'){
  this.store.bindService(c.serviceId,id);const actor=await c.core.actor();if(actor.user_id!==c.actorId)throw new CoreAclError(403,'SUBJECT_SELECTOR_MISMATCH');
  const asset=await c.core.post<PublishedAsset>('asset/get',{asset_id:id});if(asset.asset_type!=='llm_wiki'||!['approved','active'].includes(asset.status))throw new CoreAclError(409,'PUBLISHED_WIKI_REQUIRED');if(asset.visibility==='private'&&(mode==='reviewer'||actor.user_id!==asset.owner_user_id))throw new CoreAclError(403,'PRIVATE_OWNER_ONLY');
  await c.core.asset(actor,id,asset.team_id,'llm_wiki','read');
  if(mode==='owner'||asset.visibility==='private'){if(actor.user_id!==asset.owner_user_id)throw new CoreAclError(403,'ASSET_OWNER_REQUIRED');await c.core.asset(actor,id,asset.team_id,'llm_wiki','write');}
  else if(mode==='reviewer'||actor.user_id!==asset.owner_user_id){const m=await c.core.post<{role:string}>('team-member/get',{team_id:asset.team_id,user_id:actor.user_id});if(!['reviewer','admin'].includes(m.role))throw new CoreAclError(403,'REVIEWER_REQUIRED');await c.core.asset(actor,id,asset.team_id,'llm_wiki','write');}
  const after=await c.core.actor();if(after.user_id!==actor.user_id||after.auth_epoch!==actor.auth_epoch)throw new CoreAclError(403,'AUTH_EPOCH_STALE');return{actor,asset};
 }
 private async initialAuthorized(c:PageRevisionContext,id:string){
  this.store.bindService(c.serviceId,id);const actor=await c.core.actor();if(actor.user_id!==c.actorId)throw new CoreAclError(403,'SUBJECT_SELECTOR_MISMATCH');
  const asset=await c.core.post<PublishedAsset>('asset/get',{asset_id:id});if(asset.asset_type!=='llm_wiki'||!['draft','active'].includes(asset.status))throw new CoreAclError(409,'INITIAL_PRIVATE_WIKI_REQUIRED');if(asset.visibility!=='private'||actor.user_id!==asset.owner_user_id)throw new CoreAclError(403,'PRIVATE_OWNER_ONLY');
  // Initial publication and recovery have one authority: current owner read+write.
  // There is no reviewer/admin mode or fallback in this private-only path.
  await c.core.asset(actor,id,asset.team_id,'llm_wiki','read');
  await c.core.asset(actor,id,asset.team_id,'llm_wiki','write');
  const after=await c.core.actor();if(after.user_id!==actor.user_id||after.auth_epoch!==actor.auth_epoch)throw new CoreAclError(403,'AUTH_EPOCH_STALE');return{actor,asset};
 }
 private base(h:CandidateHead,a:PublishedAsset,v:number,av:number){if(h.base_asset_version!==a.version||av!==a.version||h.base_wiki_version!==v||this.store.wikiVersion(a)!==v||h.parent_ref!==(a.content_ref??null))throw new CoreAclError(409,'REVISION_BASE_CONFLICT');}
 async stage(c:PageRevisionContext,input:StagePageRevision,operationId:string){return this.store.lock(input.wiki_id,async()=>{const{asset}=await this.authorized(c,input.wiki_id,'owner');if(asset.version!==input.expected_asset_version||this.store.wikiVersion(asset)!==input.expected_version||(asset.content_ref??null)!==input.expected_parent_ref)throw new CoreAclError(409,'REVISION_BASE_CONFLICT');this.store.assertActiveProjection(asset);return this.store.snapshotCandidate(asset,input.expected_version,input.pages,operationId);});}
 async submit(c:PageRevisionContext,input:SubmitPageRevision,operationId:string){if(input.submit!==true)throw new CoreAclError(400,'EXPLICIT_SUBMIT_REQUIRED');return this.store.lock(input.wiki_id,async()=>{const{actor,asset}=await this.authorized(c,input.wiki_id,'owner'),head=this.store.candidate(asset,input.stage_id);this.base(head,asset,input.expected_version,input.expected_asset_version);this.store.assertActiveProjection(asset);this.store.verifyCandidateObjects(head);const list=await c.core.post<CoreRevision[]>('asset/revision/list',{asset_id:asset.asset_id});const matches=list.filter(r=>r.submitter_id===actor.user_id&&Number(r.base_version)===asset.version&&JSON.parse(r.snapshot_json).content_ref===head.content_ref&&(asset.visibility!=='private'||r.owner_binding_json===JSON.stringify(this.ownerBinding(head))));if(matches.length>1)throw new CoreAclError(409,'REVISION_SUBMISSION_AMBIGUOUS');let revision=matches[0];if(!revision){if(head.submit_unknown)throw new CoreAclError(503,'REVISION_SUBMIT_UNKNOWN_RECONCILE_REQUIRED');head.submit_operation=operationId;head.submit_unknown=true;this.store.saveCandidate(head);revision=asset.visibility==='private'?await c.core.post<CoreRevision>('asset/revision/private-owner-submit',this.ownerBinding(head)):await c.core.post<CoreRevision>('asset/revision/submit',{asset_id:asset.asset_id,expected_version:asset.version,patch:{content_ref:head.content_ref}});}if(revision.asset_id!==asset.asset_id||revision.submitter_id!==actor.user_id||JSON.parse(revision.snapshot_json).content_ref!==head.content_ref)throw new CoreAclError(503,'REVISION_SUBMIT_ACK_INVALID');head.core_revision_id=revision.revision_id;head.submit_unknown=false;this.store.saveCandidate(head);return{head,revision};});}
 async inspect(c:PageRevisionContext,input:{wiki_id:string;stage_id:string;revision_id:string}){const{asset}=await this.authorized(c,input.wiki_id,'inspect'),head=this.store.candidate(asset,input.stage_id);const list=await c.core.post<CoreRevision[]>('asset/revision/list',{asset_id:asset.asset_id});const revision=list.find(r=>r.revision_id===input.revision_id);if(!revision||head.core_revision_id!==revision.revision_id||JSON.parse(revision.snapshot_json).content_ref!==head.content_ref)throw new CoreAclError(403,'REVISION_SCOPE_MISMATCH');await this.authorized(c,input.wiki_id,'inspect');return{head,revision,pages:this.store.readCandidatePages(head)};}
 private ownerBinding(head:CandidateHead){return{asset_id:head.asset_id,expected_version:head.base_asset_version,expected_wiki_version:head.base_wiki_version,expected_parent_ref:head.parent_ref,stage_id:head.stage_id,head_sha256:head.head_sha256,content_ref:head.content_ref};}
 private ownerCandidate(head:CandidateHead,asset:PublishedAsset){
  if(asset.visibility!=='private'||head.policy!=='private_owner_apply'||asset.status!==head.published_status)throw new CoreAclError(403,'PRIVATE_OWNER_CANDIDATE_REQUIRED');
 }
 private ownerRevision(head:CandidateHead,revision:CoreRevision|undefined){
  if(!revision||revision.revision_id!==head.core_revision_id||revision.asset_id!==head.asset_id||revision.submitter_id!==head.owner_user_id||Number(revision.base_version)!==head.base_asset_version||revision.owner_binding_json!==JSON.stringify(this.ownerBinding(head))||JSON.parse(revision.snapshot_json).content_ref!==head.content_ref)throw new CoreAclError(403,'OWNER_REVISION_BINDING_MISMATCH');
  return revision;
 }
 async ownerApply(c:PageRevisionContext,input:{wiki_id:string;stage_id:string;revision_id:string;expected_version:number;expected_asset_version:number;owner_apply:true},operationId:string){
  if(input.owner_apply!==true)throw new CoreAclError(400,'EXPLICIT_OWNER_APPLY_REQUIRED');
  return this.store.lock(input.wiki_id,async()=>{
   const{actor,asset}=await this.authorized(c,input.wiki_id,'owner'),head=this.store.candidate(asset,input.stage_id);
   this.ownerCandidate(head,asset);this.base(head,asset,input.expected_version,input.expected_asset_version);
   const list=await c.core.post<CoreRevision[]>('asset/revision/list',{asset_id:asset.asset_id});
   const revision=this.ownerRevision(head,list.find(r=>r.revision_id===input.revision_id));
   if(revision.status!=='candidate')throw new CoreAclError(409,'OWNER_CANDIDATE_REQUIRED');
   this.store.assertActiveProjection(asset);this.store.verifyCandidateObjects(head);
   const intent:PromotionIntent={operation_id:operationId,revision_id:revision.revision_id,stage_id:head.stage_id,asset_id:asset.asset_id,team_id:asset.team_id,owner_user_id:asset.owner_user_id,head_sha256:head.head_sha256,actor_id:actor.user_id,auth_epoch:actor.auth_epoch,expected_asset_version:asset.version,expected_wiki_version:input.expected_version,expected_parent_ref:head.parent_ref,action:'approve',policy:'private_owner_apply',phase:'decision_prepared'};
   this.store.prepareDecision(intent);this.store.beginFence(intent);
   // Persist fence before Core dispatch: lost ACK must never expose stale files/index.
   await c.core.post('asset/revision/owner-apply',{...this.ownerBinding(head),revision_id:revision.revision_id,operation_id:operationId,owner_apply:true});
   return this.ownerRollforward(c,head,intent);
  });
 }
 private async ownerRollforward(c:PageRevisionContext,head:CandidateHead,intent:PromotionIntent){
  const{actor,asset}=await this.authorized(c,head.asset_id,'owner');this.ownerCandidate(head,asset);
  const list=await c.core.post<CoreRevision[]>('asset/revision/list',{asset_id:head.asset_id});
  const revision=this.ownerRevision(head,list.find(r=>r.revision_id===intent.revision_id));
  if(intent.policy!=='private_owner_apply'||intent.stage_id!==head.stage_id||intent.head_sha256!==head.head_sha256||intent.actor_id!==actor.user_id||intent.owner_user_id!==actor.user_id||intent.asset_id!==head.asset_id||intent.team_id!==head.team_id||intent.expected_asset_version!==head.base_asset_version||intent.expected_wiki_version!==head.base_wiki_version||intent.expected_parent_ref!==head.parent_ref||revision.status!=='owner_applied'||revision.reviewed_by!=null||revision.applied_by!==actor.user_id||revision.owner_operation_id!==intent.operation_id||Number(revision.applied_asset_version)!==head.base_asset_version+1||asset.version!==head.base_asset_version+1||asset.content_ref!==head.content_ref)throw new CoreAclError(409,'COMMITTED_OWNER_DECISION_REQUIRED');
  // Recheck original key/current ACL immediately before the synchronous projection.
  const current=(await this.authorized(c,head.asset_id,'owner')).asset;this.ownerCandidate(head,current);
  if(current.version!==asset.version||current.content_ref!==head.content_ref)throw new CoreAclError(409,'PROMOTION_AUTHORITY_CHANGED');
  const done=this.store.receipt(current,intent.operation_id);
  if(done&&(done.operation_id!==intent.operation_id||done.asset_id!==head.asset_id||done.head_sha256!==head.head_sha256||done.revision_id!==intent.revision_id||done.content_ref!==head.content_ref||done.asset_version!==current.version||done.wiki_version!==head.base_wiki_version+1||done.index_state!=='synced'))throw new CoreAclError(409,'OWNER_RECEIPT_BINDING_MISMATCH');
  // A durable receipt is not completion: a crash may precede fence clearing or
  // the applied journal mark. Re-prove Core above, then replay local projection
  // and finalization even when the matching receipt is already durable.
  this.store.mark(intent,'core_approved',asset.version);this.store.install(head,intent);this.store.sync(head,intent);
  const after=(await this.authorized(c,head.asset_id,'owner')).asset;this.ownerCandidate(head,after);
  return this.store.finish(head,after,intent);
 }
 async ownerRecover(c:PageRevisionContext,input:{wiki_id:string;stage_id:string;operation_id:string}){
  return this.store.lock(input.wiki_id,async()=>{
   const{actor,asset}=await this.authorized(c,input.wiki_id,'owner'),head=this.store.candidate(asset,input.stage_id);this.ownerCandidate(head,asset);
   let intent=this.store.decision(asset,input.operation_id);
   if(!intent){
    const list=await c.core.post<CoreRevision[]>('asset/revision/list',{asset_id:head.asset_id}),revision=this.ownerRevision(head,list.find(r=>r.revision_id===head.core_revision_id));
    if(revision.status!=='owner_applied'||revision.owner_operation_id!==input.operation_id||revision.applied_by!==actor.user_id)throw new CoreAclError(409,'COMMITTED_OWNER_DECISION_REQUIRED');
    intent={operation_id:input.operation_id,revision_id:revision.revision_id,stage_id:head.stage_id,asset_id:head.asset_id,team_id:head.team_id,owner_user_id:head.owner_user_id,head_sha256:head.head_sha256,actor_id:actor.user_id,auth_epoch:actor.auth_epoch,expected_asset_version:head.base_asset_version,expected_wiki_version:head.base_wiki_version,expected_parent_ref:head.parent_ref,action:'approve',policy:'private_owner_apply',phase:'core_approved',asset_version:asset.version};
    this.store.prepareDecision(intent);
   }
   return this.ownerRollforward(c,head,intent);
  });
 }
 async initialStage(c:PageRevisionContext,input:StagePageRevision&{initial_owner_publish:true},operationId:string){
  if(input.initial_owner_publish!==true)throw new CoreAclError(400,'EXPLICIT_INITIAL_OPT_IN_REQUIRED');
  return this.store.lock(input.wiki_id,async()=>{const{asset}=await this.initialAuthorized(c,input.wiki_id);
   if(asset.status!=='draft')throw new CoreAclError(409,'INITIAL_DRAFT_REQUIRED');
   if(asset.version!==input.expected_asset_version||this.store.wikiVersion(asset)!==input.expected_version||(asset.content_ref??null)!==input.expected_parent_ref)throw new CoreAclError(409,'REVISION_BASE_CONFLICT');
   this.store.assertActiveProjection(asset);return this.store.snapshotCandidate(asset,input.expected_version,input.pages,operationId,true);
  });
 }
 async initialSubmit(c:PageRevisionContext,input:SubmitPageRevision&{initial_owner_publish:true},operationId:string){
  if(input.submit!==true||input.initial_owner_publish!==true)throw new CoreAclError(400,'EXPLICIT_INITIAL_OPT_IN_REQUIRED');
  return this.store.lock(input.wiki_id,async()=>{const{actor,asset}=await this.initialAuthorized(c,input.wiki_id),head=this.store.candidate(asset,input.stage_id);
   if(asset.status!=='draft')throw new CoreAclError(409,'INITIAL_DRAFT_REQUIRED');this.initialCandidate(head,asset);this.base(head,asset,input.expected_version,input.expected_asset_version);
   this.store.assertActiveProjection(asset);this.store.verifyCandidateObjects(head);
   const list=await c.core.post<CoreRevision[]>('asset/revision/initial-owner-list',{asset_id:asset.asset_id});
   const matches=list.filter(r=>r.owner_binding_json===JSON.stringify(this.initialBinding(head))&&r.submitter_id===actor.user_id);
   if(matches.length>1)throw new CoreAclError(409,'INITIAL_INTENT_AMBIGUOUS');let revision=matches[0];
   if(!revision){if(head.submit_unknown)throw new CoreAclError(503,'INITIAL_SUBMIT_UNKNOWN_NO_REDISPATCH');head.submit_operation??=operationId;this.store.saveCandidate(head);
    this.base(head,asset,input.expected_version,input.expected_asset_version);
    // Local proof/configuration failures are known pre-dispatch: retain the stable
    // selector, but do not strand the stage behind an UNKNOWN dispatch fence.
    const proof=this.store.attestInitial(head,actor,c.core.originalKeySha256(),'staged',head.submit_operation);
    const request={...this.initialBinding(head),reservation_nonce:head.reservation_nonce,submit_operation_id:head.submit_operation,native_proof:proof};
    head.submit_unknown=true;this.store.saveCandidate(head);
    // From this boundary onward any error remains UNKNOWN; never clear/retry it.
    revision=await c.core.post<CoreRevision>('asset/revision/initial-owner-submit',request);}
   if(revision.status!=='initial_intent'||revision.asset_id!==head.asset_id||revision.submitter_id!==actor.user_id||JSON.parse(revision.snapshot_json).content_ref!==head.content_ref)throw new CoreAclError(503,'INITIAL_INTENT_ACK_INVALID');
   head.core_revision_id=revision.revision_id;head.submit_unknown=false;this.store.saveCandidate(head);return{head,revision};
  });
 }
 async initialInspect(c:PageRevisionContext,input:{wiki_id:string;stage_id:string;revision_id:string}){
  const{asset}=await this.initialAuthorized(c,input.wiki_id),head=this.store.candidate(asset,input.stage_id);this.initialCandidate(head,asset);
  const list=await c.core.post<CoreRevision[]>('asset/revision/initial-owner-list',{asset_id:asset.asset_id}),revision=this.initialRevision(head,list.find(r=>r.revision_id===input.revision_id));
  await this.initialAuthorized(c,input.wiki_id);return{head,revision,pages:this.store.readCandidatePages(head)};
 }
 private initialBinding(head:CandidateHead){return{asset_id:head.asset_id,expected_version:head.base_asset_version,expected_wiki_version:head.base_wiki_version,expected_parent_ref:head.parent_ref,stage_id:head.stage_id,head_sha256:head.head_sha256,content_ref:head.content_ref,initial_owner_publish:true as const};}
 private initialCandidate(head:CandidateHead,asset:PublishedAsset){
  if(asset.visibility!=='private'||head.policy!=='private_owner_initial_publication'||head.published_status!=='draft'||!['draft','active'].includes(asset.status))throw new CoreAclError(403,'PRIVATE_OWNER_CANDIDATE_REQUIRED');
 }
 private initialRevision(head:CandidateHead,revision:CoreRevision|undefined){
  if(!revision||revision.revision_id!==head.core_revision_id||revision.asset_id!==head.asset_id||revision.submitter_id!==head.owner_user_id||Number(revision.base_version)!==head.base_asset_version||revision.owner_binding_json!==JSON.stringify(this.initialBinding(head))||JSON.parse(revision.snapshot_json).content_ref!==head.content_ref)throw new CoreAclError(403,'OWNER_REVISION_BINDING_MISMATCH');
  return revision;
 }
 async initialPublish(c:PageRevisionContext,input:{wiki_id:string;stage_id:string;revision_id:string;expected_version:number;expected_asset_version:number;initial_owner_publish:true},operationId:string){
  if(input.initial_owner_publish!==true)throw new CoreAclError(400,'EXPLICIT_OWNER_APPLY_REQUIRED');
  return this.store.lock(input.wiki_id,async()=>{
   const{actor,asset}=await this.initialAuthorized(c,input.wiki_id),head=this.store.candidate(asset,input.stage_id);
   if(asset.status!=='draft')throw new CoreAclError(409,'INITIAL_DRAFT_REQUIRED');
   if(this.store.decision(asset,operationId))throw new CoreAclError(503,'INITIAL_RECOVERY_REQUIRED_NO_REDISPATCH');
   this.initialCandidate(head,asset);this.base(head,asset,input.expected_version,input.expected_asset_version);
   const list=await c.core.post<CoreRevision[]>('asset/revision/initial-owner-list',{asset_id:asset.asset_id});
   const revision=this.initialRevision(head,list.find(r=>r.revision_id===input.revision_id));
   if(revision.status!=='initial_intent')throw new CoreAclError(409,'OWNER_CANDIDATE_REQUIRED');
   this.store.assertActiveProjection(asset);this.store.verifyCandidateObjects(head);
   const intent:PromotionIntent={operation_id:operationId,revision_id:revision.revision_id,stage_id:head.stage_id,asset_id:asset.asset_id,team_id:asset.team_id,owner_user_id:asset.owner_user_id,head_sha256:head.head_sha256,actor_id:actor.user_id,auth_epoch:actor.auth_epoch,expected_asset_version:asset.version,expected_wiki_version:input.expected_version,expected_parent_ref:head.parent_ref,action:'owner-publish',policy:'private_owner_initial_publication',phase:'decision_prepared'};
   this.base(head,asset,input.expected_version,input.expected_asset_version);
   this.store.prepareDecision(intent);this.store.beginFence(intent);
   // Persist fence before Core dispatch: lost ACK must never expose stale files/index.
   const nativeProof=this.store.attestInitial(head,actor,c.core.originalKeySha256(),'fenced',operationId);
   await c.core.post('asset/revision/initial-owner-publish',{...this.initialBinding(head),revision_id:revision.revision_id,operation_id:operationId,initial_owner_publish:true,native_proof:nativeProof});
   return this.initialRollforward(c,head,intent);
  });
 }
 private async initialRollforward(c:PageRevisionContext,head:CandidateHead,intent:PromotionIntent){
  const{actor,asset}=await this.initialAuthorized(c,head.asset_id);this.initialCandidate(head,asset);
  const list=await c.core.post<CoreRevision[]>('asset/revision/initial-owner-list',{asset_id:head.asset_id});
  const revision=this.initialRevision(head,list.find(r=>r.revision_id===intent.revision_id));
  if(asset.status!=='active'||intent.policy!=='private_owner_initial_publication'||intent.stage_id!==head.stage_id||intent.head_sha256!==head.head_sha256||intent.actor_id!==actor.user_id||intent.owner_user_id!==actor.user_id||intent.asset_id!==head.asset_id||intent.team_id!==head.team_id||intent.expected_asset_version!==head.base_asset_version||intent.expected_wiki_version!==head.base_wiki_version||intent.expected_parent_ref!==head.parent_ref||revision.status!=='owner_published'||revision.reviewed_by!=null||revision.applied_by!==actor.user_id||revision.owner_operation_id!==intent.operation_id||Number(revision.applied_asset_version)!==head.base_asset_version+1||asset.version!==head.base_asset_version+1||asset.content_ref!==head.content_ref)throw new CoreAclError(409,'COMMITTED_OWNER_DECISION_REQUIRED');
  // Recheck original key/current ACL immediately before the synchronous projection.
  const current=(await this.initialAuthorized(c,head.asset_id)).asset;this.initialCandidate(head,current);
  if(current.version!==asset.version||current.content_ref!==head.content_ref)throw new CoreAclError(409,'PROMOTION_AUTHORITY_CHANGED');
  const done=this.store.receipt(current,intent.operation_id);
  if(done&&(done.operation_id!==intent.operation_id||done.asset_id!==head.asset_id||done.head_sha256!==head.head_sha256||done.revision_id!==intent.revision_id||done.content_ref!==head.content_ref||done.asset_version!==current.version||done.wiki_version!==head.base_wiki_version+1||done.index_state!=='synced'))throw new CoreAclError(409,'OWNER_RECEIPT_BINDING_MISMATCH');
  // A durable receipt is not completion: a crash may precede fence clearing or
  // the applied journal mark. Re-prove Core above, then replay local projection
  // and finalization even when the matching receipt is already durable.
  this.store.mark(intent,'core_committed',asset.version);this.store.install(head,intent);this.store.sync(head,intent);
  const after=(await this.initialAuthorized(c,head.asset_id)).asset;this.initialCandidate(head,after);
  return this.store.finish(head,after,intent);
 }
 async initialRecover(c:PageRevisionContext,input:{wiki_id:string;stage_id:string;operation_id:string}){
  return this.store.lock(input.wiki_id,async()=>{
   const{actor,asset}=await this.initialAuthorized(c,input.wiki_id),head=this.store.candidate(asset,input.stage_id);this.initialCandidate(head,asset);
   let intent=this.store.decision(asset,input.operation_id);
   if(!intent){
    const list=await c.core.post<CoreRevision[]>('asset/revision/initial-owner-list',{asset_id:head.asset_id}),revision=this.initialRevision(head,list.find(r=>r.revision_id===head.core_revision_id));
    if(revision.status!=='owner_published'||revision.owner_operation_id!==input.operation_id||revision.applied_by!==actor.user_id)throw new CoreAclError(409,'COMMITTED_OWNER_DECISION_REQUIRED');
    intent={operation_id:input.operation_id,revision_id:revision.revision_id,stage_id:head.stage_id,asset_id:head.asset_id,team_id:head.team_id,owner_user_id:head.owner_user_id,head_sha256:head.head_sha256,actor_id:actor.user_id,auth_epoch:actor.auth_epoch,expected_asset_version:head.base_asset_version,expected_wiki_version:head.base_wiki_version,expected_parent_ref:head.parent_ref,action:'owner-publish',policy:'private_owner_initial_publication',phase:'core_committed',asset_version:asset.version};
    this.store.prepareDecision(intent);
   }
   return this.initialRollforward(c,head,intent);
  });
 }
 async review(c:PageRevisionContext,input:ReviewPageRevision,operationId:string){return this.store.lock(input.wiki_id,async()=>{const{actor,asset}=await this.authorized(c,input.wiki_id,'reviewer'),head=this.store.candidate(asset,input.stage_id);this.base(head,asset,input.expected_version,input.expected_asset_version);const list=await c.core.post<CoreRevision[]>('asset/revision/list',{asset_id:asset.asset_id}),revision=list.find(r=>r.revision_id===input.revision_id);if(!revision||head.core_revision_id!==revision.revision_id||revision.submitter_id===actor.user_id||revision.status!=='candidate'||JSON.parse(revision.snapshot_json).content_ref!==head.content_ref)throw new CoreAclError(403,'INDEPENDENT_REVIEW_REQUIRED');if(input.action==='approve'&&input.approve_opt_in!==true)throw new CoreAclError(400,'EXPLICIT_PROMOTION_REQUIRED');this.store.verifyCandidateObjects(head);const intent:PromotionIntent={operation_id:operationId,revision_id:revision.revision_id,stage_id:head.stage_id,asset_id:asset.asset_id,team_id:asset.team_id,owner_user_id:asset.owner_user_id,head_sha256:head.head_sha256,actor_id:actor.user_id,auth_epoch:actor.auth_epoch,expected_asset_version:asset.version,expected_wiki_version:input.expected_version,expected_parent_ref:head.parent_ref,action:input.action,phase:'decision_prepared'};this.store.prepareDecision(intent);if(input.action==='approve')this.store.beginFence(intent);const decision=await c.core.post<{revision:CoreRevision;asset:PublishedAsset}>('asset/revision/review',{revision_id:revision.revision_id,expected_version:asset.version,action:input.action,...(input.note?{note:input.note}:{})});if(input.action==='reject'){if(decision.revision.status!=='rejected'||decision.asset.content_ref!==asset.content_ref)throw new CoreAclError(503,'REJECT_ACK_INVALID');this.store.reject(intent);return{rejected:true,revision_id:revision.revision_id};}return this.rollforward(c,head,intent,decision);});}
 private async rollforward(c:PageRevisionContext,head:CandidateHead,intent:PromotionIntent,decision:{revision:CoreRevision;asset:PublishedAsset}){if(decision.revision.status!=='approved'||decision.revision.revision_id!==intent.revision_id||decision.revision.reviewed_by!==intent.actor_id||decision.asset.content_ref!==head.content_ref||decision.asset.version!==intent.expected_asset_version+1)throw new CoreAclError(409,'APPROVED_DECISION_BINDING_MISMATCH');const{actor}=await this.authorized(c,head.asset_id,'reviewer');if(actor.user_id===head.owner_user_id)throw new CoreAclError(403,'INDEPENDENT_RECOVERY_REQUIRED');this.store.mark(intent,'core_approved',decision.asset.version);this.store.install(head,intent);this.store.sync(head,intent);const current=(await this.authorized(c,head.asset_id,'reviewer')).asset;return this.store.finish(head,current,intent);}
 async recover(c:PageRevisionContext,input:{wiki_id:string;stage_id:string;operation_id:string}){return this.store.lock(input.wiki_id,async()=>{const{asset}=await this.authorized(c,input.wiki_id,'reviewer'),head=this.store.candidate(asset,input.stage_id);const done=this.store.receipt(asset,input.operation_id);if(done)return done;const list=await c.core.post<CoreRevision[]>('asset/revision/list',{asset_id:asset.asset_id});let intent=this.store.decision(asset,input.operation_id);const revision=list.find(r=>r.revision_id===(intent?.revision_id??head.core_revision_id));if(!revision||revision.status!=='approved'||JSON.parse(revision.snapshot_json).content_ref!==head.content_ref||!revision.reviewed_by)throw new CoreAclError(409,'APPROVED_DECISION_REQUIRED');if(!intent){intent={operation_id:input.operation_id,revision_id:revision.revision_id,stage_id:head.stage_id,asset_id:head.asset_id,team_id:head.team_id,owner_user_id:head.owner_user_id,head_sha256:head.head_sha256,actor_id:revision.reviewed_by,auth_epoch:0,expected_asset_version:head.base_asset_version,expected_wiki_version:head.base_wiki_version,expected_parent_ref:head.parent_ref,action:'approve',phase:'core_approved',asset_version:asset.version};this.store.prepareDecision(intent);}return this.rollforward(c,head,intent,{revision,asset});});}
}
