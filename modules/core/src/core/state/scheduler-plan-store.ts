import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MetadataService } from "../../metadata/service/metadata-service.js";
import type { KnowledgeWorkerGrant } from "../../gateway/worker-grant-handlers.js";

export class SchedulerPlanError extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason); }
}
export interface SchedulerPlanActor {
  userId: string;
  authEpoch: number;
  /** Original validated request user key identity, never taken from JSON. */
  keyId: string;
  revalidate: () => Promise<{ userId: string; authEpoch: number }>;
}
export interface SchedulerExecutionLimits {
  max_runs: number;
  max_model_calls_total: number;
  max_model_calls_per_run: number;
  max_input_tokens_per_call: number;
  max_output_tokens_per_call: number;
  allowed_models: string[];
}
export interface SchedulerPlanCreate {
  /** Missing purpose is legacy raw refresh; never infer model consent. */
  purpose?: "raw_refresh" | "refresh_ingest";
  expected_asset_version?: number;
  execution_limits?: SchedulerExecutionLimits;
  team_id: string; asset_id: string; operation_id: string;
  source: "knowledge"; actions: ["write"];
  consent_scope: "team_knowledge_autosync";
  expires_at: string; interval_ms: number;
  source_attributes: { kind: "wiki" | "code-graph"; resource_id: string };
}
export interface SchedulerPlanPublic extends Omit<SchedulerPlanCreate, "operation_id"> {
  plan_id: string; instance_id: string; created_at: string; revoked_at: string | null;
}
interface Plan extends SchedulerPlanPublic { actorId: string; authEpoch: number; keyId: string }
export interface SchedulerPlanScope { plan_id: string; team_id: string; asset_id: string }
export interface SchedulerPlanIssue extends SchedulerPlanScope {
  source: "knowledge"; source_version: string; operation_id: string;
}
export interface SchedulerKnowledgeGrant extends KnowledgeWorkerGrant {
  planId: string;
  /** Fixed by source kind; raw refresh never authorizes model calls/publication. */
  schedulerAction: "raw_refresh" | "code_sync" | "refresh_ingest";
  expectedAssetVersion?: number;
  executionLimits?: SchedulerExecutionLimits;
}
export type SchedulerModelCall = {
  action: "claim"; attempt_id: string; model: string; input_tokens: number;
  max_output_tokens: number; request_sha256: string;
} | {
  action: "complete"; attempt_id: string; claim_id: string;
  outcome: "received" | "failed" | "unknown";
};
export interface SchedulerCallReceipt {
  claim_id: string; attempt_id: string; state: "UNKNOWN" | "RECEIVED" | "FAILED";
  dispatch_allowed: boolean;
}
function fail(status: number, reason: string): never { throw new SchedulerPlanError(status, reason); }
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function schedulerAction(plan: Pick<SchedulerPlanCreate, "purpose" | "source_attributes">): SchedulerKnowledgeGrant["schedulerAction"] {
  return plan.purpose === "refresh_ingest" ? "refresh_ingest" : plan.source_attributes.kind === "wiki" ? "raw_refresh" : "code_sync";
}
export function validateSchedulerLimits(limits: SchedulerExecutionLimits | undefined): void {
  if (!limits || ![limits.max_runs, limits.max_model_calls_total, limits.max_model_calls_per_run,
    limits.max_input_tokens_per_call, limits.max_output_tokens_per_call].every(n=>Number.isSafeInteger(n)&&n>0) ||
    limits.max_runs>10000 || limits.max_model_calls_total>100000 || limits.max_model_calls_per_run>1000 ||
    limits.max_input_tokens_per_call>1000000 || limits.max_output_tokens_per_call>100000 ||
    !Array.isArray(limits.allowed_models) || !limits.allowed_models.length || limits.allowed_models.length>32 ||
    limits.allowed_models.some(m=>typeof m!=="string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(m)) ||
    new Set(limits.allowed_models).size!==limits.allowed_models.length) fail(400,"SCHEDULER_EXECUTION_LIMITS_INVALID");
}
function publicPlan(plan: Plan): SchedulerPlanPublic {
  const { actorId: _a, authEpoch: _e, keyId: _k, ...view } = plan;
  return view;
}
function checkKey(db: DatabaseSync, actorId: string, keyId: string): void {
  // Deliberately never select key_value; raw secrets cannot enter plans/receipts.
  const row = db.prepare("SELECT user_id,status,expires_at,revoked_at FROM meta_user_keys WHERE key_id=?").get(keyId);
  if (!row || row.user_id !== actorId || row.status !== "active" || row.revoked_at !== null) fail(403, "SCHEDULER_ORIGINAL_KEY_REVOKED");
  if (row.expires_at !== null && (!Number.isFinite(Date.parse(String(row.expires_at))) || Date.parse(String(row.expires_at)) <= Date.now())) fail(403, "SCHEDULER_ORIGINAL_KEY_EXPIRED");
}
/** Active admin-team role is a distinct boundary; an asset write grant never implies it. */
function assertTeamAdmin(db: DatabaseSync, teamId: string, userId: string): void {
  const member = db.prepare("SELECT role,status FROM meta_team_members WHERE team_id=? AND user_id=?").get(teamId, userId);
  if (!member || member.status !== "active" || member.role !== "admin") fail(403, "SCHEDULER_TEAM_ADMIN_REQUIRED");
}
function authorityFor(meta: MetadataService) {
  if (typeof meta.rawStore.getRawDb !== "function" || typeof meta.rawStore.runGovernanceTransaction !== "function") fail(501, "SCHEDULER_PLAN_BACKEND_UNSUPPORTED");
  const authority = meta.getWorkerFenceAuthority();
  if (authority.db !== meta.rawStore.getRawDb!()) fail(503, "SCHEDULER_PLAN_AUTHORITY_MISMATCH");
  return authority;
}
function assertPlanCurrent(meta: MetadataService, plan: Plan, operationId: string): void {
  const authority = authorityFor(meta);
  if (plan.revoked_at !== null) fail(403, "SCHEDULER_PLAN_REVOKED");
  if (!Number.isFinite(Date.parse(plan.expires_at)) || Date.parse(plan.expires_at) <= Date.now()) fail(403, "SCHEDULER_PLAN_EXPIRED");
  checkKey(authority.db, plan.actorId, plan.keyId);
  assertTeamAdmin(authority.db, plan.team_id, plan.actorId);
  authority.assertCurrent({ actorId: plan.actorId, teamId: plan.team_id, assetIds: [plan.asset_id], actions: ["write"],
    authEpoch: plan.authEpoch, operationId, requireCapture: false });
  assertSource(authority.db, plan);
  if (plan.purpose === "refresh_ingest") {
    validateSchedulerLimits(plan.execution_limits);
    const asset=authority.db.prepare("SELECT version,status FROM meta_assets WHERE asset_id=? AND team_id=?").get(plan.asset_id,plan.team_id);
    if (!asset || !Number.isSafeInteger(plan.expected_asset_version) || Number(asset.version)!==plan.expected_asset_version) fail(409,"SCHEDULER_ASSET_VERSION_STALE");
    if (!['approved','active'].includes(String(asset.status))) fail(403,"SCHEDULER_ASSET_NOT_PUBLISHED");
  }
}
function assertSource(db: DatabaseSync, plan: Pick<SchedulerPlanCreate, "asset_id" | "team_id" | "source_attributes">): void {
  const asset = db.prepare("SELECT asset_type,visibility,expires_at FROM meta_assets WHERE asset_id=? AND team_id=?").get(plan.asset_id, plan.team_id);
  if (!asset || !["team", "restricted"].includes(String(asset.visibility)) ||
      asset.asset_type !== (plan.source_attributes.kind === "wiki" ? "llm_wiki" : "code_graph") ||
      plan.source_attributes.resource_id !== plan.asset_id) fail(403, "TEAM_KNOWLEDGE_SOURCE_REQUIRED");
  if (asset.expires_at !== null && (!Number.isFinite(Date.parse(String(asset.expires_at))) || Date.parse(String(asset.expires_at)) <= Date.now())) fail(403, "SCHEDULER_ASSET_EXPIRED");
}

/** All writes and authorization checks use the authoritative metadata connection. */
export class SchedulerPlanStore {
  private readonly db: DatabaseSync;
  constructor(private readonly meta: MetadataService, private readonly instanceId: string) {
    this.db = authorityFor(meta).db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS f2_scheduler_plans (
      plan_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, create_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL, plan_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS f2_scheduler_plan_issues (
      plan_id TEXT NOT NULL, operation_id TEXT NOT NULL, source_version TEXT NOT NULL,
      grant_id TEXT NOT NULL UNIQUE, grant_json TEXT NOT NULL,
      PRIMARY KEY(plan_id,operation_id), UNIQUE(plan_id,source_version));
      CREATE TABLE IF NOT EXISTS f2_scheduler_model_calls (
      claim_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, grant_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL, request_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('UNKNOWN','RECEIVED','FAILED')),
      created_at TEXT NOT NULL, completed_at TEXT,
      UNIQUE(grant_id,attempt_id));`);
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private user(actor: SchedulerPlanActor, teamId: string, assetId: string, operationId: string): void {
    checkKey(this.db, actor.userId, actor.keyId);
    assertTeamAdmin(this.db, teamId, actor.userId);
    authorityFor(this.meta).assertCurrent({ actorId: actor.userId, authEpoch: actor.authEpoch, teamId,
      assetIds: [assetId], actions: ["write"], operationId, requireCapture: false });
  }
  private load(scope: SchedulerPlanScope): Plan {
    const row = this.db.prepare("SELECT plan_json FROM f2_scheduler_plans WHERE plan_id=? AND instance_id=?").get(scope.plan_id, this.instanceId);
    if (!row) return fail(403, "SCHEDULER_PLAN_NOT_FOUND");
    const plan = JSON.parse(String(row.plan_json)) as Plan;
    if (plan.team_id !== scope.team_id || plan.asset_id !== scope.asset_id) fail(403, "SCHEDULER_PLAN_SCOPE_MISMATCH");
    return plan;
  }
  create(actor: SchedulerPlanActor, input: SchedulerPlanCreate): SchedulerPlanPublic {
    return this.transaction(() => {
      this.user(actor, input.team_id, input.asset_id, input.operation_id);
      assertSource(this.db, input);
      if (input.purpose === "refresh_ingest") {
        if (input.source_attributes.kind !== "wiki") fail(400,"SCHEDULER_REFRESH_INGEST_WIKI_REQUIRED");
        validateSchedulerLimits(input.execution_limits);
        if (!Number.isSafeInteger(input.expected_asset_version) || input.expected_asset_version!<1) fail(400,"SCHEDULER_ASSET_VERSION_REQUIRED");
        const current=this.db.prepare("SELECT version,status FROM meta_assets WHERE asset_id=? AND team_id=?").get(input.asset_id,input.team_id);
        if (!current || Number(current.version)!==input.expected_asset_version) fail(409,"SCHEDULER_ASSET_VERSION_STALE");
        if (!['active','approved'].includes(String(current.status))) fail(403,"SCHEDULER_ASSET_NOT_PUBLISHED");
      } else if (input.expected_asset_version!==undefined || input.execution_limits!==undefined) fail(400,"SCHEDULER_MODEL_CONSENT_REQUIRED");
      const createKey = hash([this.instanceId, actor.userId, actor.keyId, input.operation_id]);
      const identity: unknown[]=[input.team_id,input.asset_id,input.source,input.actions,input.consent_scope,input.expires_at,input.interval_ms,input.source_attributes.kind,input.source_attributes.resource_id,actor.authEpoch];
      if (input.purpose!==undefined) identity.push(input.purpose,input.expected_asset_version??null,input.execution_limits??null);
      const digest = hash(identity);
      const existing = this.db.prepare("SELECT request_hash,plan_json FROM f2_scheduler_plans WHERE create_key=?").get(createKey);
      if (existing) {
        if (existing.request_hash !== digest) fail(409, "SCHEDULER_IDEMPOTENCY_CONFLICT");
        return publicPlan(JSON.parse(String(existing.plan_json)) as Plan);
      }
      if (!Number.isFinite(Date.parse(input.expires_at)) || Date.parse(input.expires_at) <= Date.now()) fail(400, "SCHEDULER_PLAN_FINITE_FUTURE_EXPIRY_REQUIRED");
      const { operation_id: _op, ...fields } = input;
      const plan: Plan = { ...fields, plan_id: randomUUID(), instance_id: this.instanceId, created_at: new Date().toISOString(),
        revoked_at: null, actorId: actor.userId, authEpoch: actor.authEpoch, keyId: actor.keyId };
      this.db.prepare("INSERT INTO f2_scheduler_plans VALUES(?,?,?,?,?)").run(plan.plan_id, this.instanceId, createKey, digest, JSON.stringify(plan));
      return publicPlan(plan);
    });
  }
  get(actor: SchedulerPlanActor, scope: SchedulerPlanScope): SchedulerPlanPublic {
    return this.transaction(() => {
      this.user(actor, scope.team_id, scope.asset_id, `scheduler-plan-get:${scope.plan_id}`);
      const plan = this.load(scope); assertSource(this.db, plan); return publicPlan(plan);
    });
  }
  revoke(actor: SchedulerPlanActor, scope: SchedulerPlanScope): SchedulerPlanPublic {
    return this.transaction(() => {
      this.user(actor, scope.team_id, scope.asset_id, `scheduler-plan-revoke:${scope.plan_id}`);
      const plan = this.load(scope); assertSource(this.db, plan);
      plan.revoked_at ??= new Date().toISOString();
      this.db.prepare("UPDATE f2_scheduler_plans SET plan_json=? WHERE plan_id=?").run(JSON.stringify(plan), plan.plan_id);
      return publicPlan(plan);
    });
  }
  inspect(scope: SchedulerPlanScope): {
    kind:"scheduler_source_preflight"; plan_id:string; team_id:string; asset_id:string;
    actor_id:string; auth_epoch:number;
    purpose:SchedulerKnowledgeGrant['schedulerAction']; expected_asset_version?:number;
    execution_limits?:SchedulerExecutionLimits; source_attributes:SchedulerPlanCreate['source_attributes']; expires_at:string;
  } {
    return this.transaction(()=>{
      const plan=this.load(scope);assertPlanCurrent(this.meta,plan,`scheduler-inspect:${plan.plan_id}`);
      return {kind:"scheduler_source_preflight",plan_id:plan.plan_id,team_id:plan.team_id,asset_id:plan.asset_id,
        actor_id:plan.actorId,auth_epoch:plan.authEpoch,
        purpose:schedulerAction(plan),...(plan.purpose==='refresh_ingest'?{expected_asset_version:plan.expected_asset_version,execution_limits:plan.execution_limits}:{}),
        source_attributes:plan.source_attributes,expires_at:plan.expires_at};
    });
  }
  issue(input: SchedulerPlanIssue): SchedulerKnowledgeGrant {
    return this.transaction(() => {
      const plan = this.load(input);
      assertPlanCurrent(this.meta, plan, input.operation_id);
      const existing = this.db.prepare("SELECT source_version,grant_json FROM f2_scheduler_plan_issues WHERE plan_id=? AND operation_id=?").get(plan.plan_id,input.operation_id);
      if (existing) {
        if (existing.source_version !== input.source_version) fail(409, "SCHEDULER_IDEMPOTENCY_CONFLICT");
        const grant = JSON.parse(String(existing.grant_json)) as SchedulerKnowledgeGrant;
        assertSchedulerPlanGrantCurrent(this.meta, grant);
        return grant;
      }
      if (this.db.prepare("SELECT 1 FROM f2_scheduler_plan_issues WHERE plan_id=? AND source_version=?").get(plan.plan_id,input.source_version)) fail(409, "SCHEDULER_GENERATION_ALREADY_ISSUED");
      if (plan.purpose === "refresh_ingest") {
        const usage=this.db.prepare("SELECT COUNT(*) n FROM f2_scheduler_plan_issues WHERE plan_id=?").get(plan.plan_id)!;
        if (Number(usage.n)>=plan.execution_limits!.max_runs) fail(429,"SCHEDULER_RUN_BUDGET_EXHAUSTED");
        if (this.db.prepare("SELECT 1 FROM f2_scheduler_model_calls WHERE plan_id=? AND state!='RECEIVED' LIMIT 1").get(plan.plan_id)) fail(409,"SCHEDULER_MODEL_OUTCOME_UNKNOWN_OR_FAILED");
      }
      const grant: SchedulerKnowledgeGrant = { version: 1, grantId: randomUUID(), actorId: plan.actorId,
        instanceId: this.instanceId, teamId: plan.team_id, assetId: plan.asset_id, actions: ["write"], epoch: plan.authEpoch,
        authEpoch: plan.authEpoch, operationId: input.operation_id, sourceVersion: input.source_version, source: "knowledge", planId: plan.plan_id,
        schedulerAction: schedulerAction(plan),
        ...(plan.purpose === "refresh_ingest" ? { expectedAssetVersion: plan.expected_asset_version, executionLimits: plan.execution_limits } : {}) };
      const json = JSON.stringify(grant);
      this.db.prepare("INSERT INTO f2_operation_receipts(operation_id,response_json,created_at) VALUES(?,?,?)")
        .run(`knowledge-worker-grant:${grant.grantId}`,json,new Date().toISOString());
      this.db.prepare("INSERT INTO f2_scheduler_plan_issues VALUES(?,?,?,?,?)").run(plan.plan_id,input.operation_id,input.source_version,grant.grantId,json);
      assertSchedulerPlanGrantCurrent(this.meta, grant);
      return grant;
    });
  }
}

/** Caller holds the same metadata write transaction through verification and claim.
 * UNKNOWN is charged before dispatch. A replay never receives another dispatch permit.
 */
export function schedulerModelCall(meta: MetadataService, grant: KnowledgeWorkerGrant, input: SchedulerModelCall): SchedulerCallReceipt {
  const current=grant as SchedulerKnowledgeGrant;
  assertSchedulerPlanGrantCurrent(meta,current);
  if (current.schedulerAction!=="refresh_ingest" || !current.planId || !current.executionLimits) fail(403,"SCHEDULER_MODEL_PURPOSE_REQUIRED");
  const db=authorityFor(meta).db,limits=current.executionLimits;
  const previous=db.prepare("SELECT * FROM f2_scheduler_model_calls WHERE grant_id=? AND attempt_id=?").get(grant.grantId,input.attempt_id);
  if(input.action==="complete") {
    if(!previous || previous.claim_id!==input.claim_id) fail(403,"SCHEDULER_CALL_CLAIM_NOT_FOUND");
    const state=input.outcome==="received"?"RECEIVED":input.outcome==="failed"?"FAILED":"UNKNOWN";
    if((previous.state!=="UNKNOWN" || previous.completed_at!==null) && previous.state!==state) fail(409,"SCHEDULER_CALL_OUTCOME_CONFLICT");
    if(previous.state==="UNKNOWN" && previous.completed_at===null) db.prepare("UPDATE f2_scheduler_model_calls SET state=?,completed_at=? WHERE claim_id=? AND state='UNKNOWN' AND completed_at IS NULL").run(state,new Date().toISOString(),input.claim_id);
    return {claim_id:String(previous.claim_id),attempt_id:input.attempt_id,state,dispatch_allowed:false};
  }
  if(!limits.allowed_models.includes(input.model) || !Number.isSafeInteger(input.input_tokens) || input.input_tokens<1 || input.input_tokens>limits.max_input_tokens_per_call ||
      !Number.isSafeInteger(input.max_output_tokens) || input.max_output_tokens<1 || input.max_output_tokens>limits.max_output_tokens_per_call || !/^[a-f0-9]{64}$/.test(input.request_sha256)) fail(403,"SCHEDULER_MODEL_BOUND_EXCEEDED");
  const request=JSON.stringify({model:input.model,input_tokens:input.input_tokens,max_output_tokens:input.max_output_tokens,request_sha256:input.request_sha256});
  if(previous) {
    if(previous.request_json!==request) fail(409,"SCHEDULER_CALL_IDEMPOTENCY_CONFLICT");
    return {claim_id:String(previous.claim_id),attempt_id:input.attempt_id,state:previous.state as SchedulerCallReceipt['state'],dispatch_allowed:false};
  }
  if(db.prepare("SELECT 1 FROM f2_scheduler_model_calls WHERE grant_id=? AND request_json=? LIMIT 1").get(grant.grantId,request)) fail(409,"SCHEDULER_MODEL_REQUEST_REPLAY_FORBIDDEN");
  if(db.prepare("SELECT 1 FROM f2_scheduler_model_calls WHERE plan_id=? AND state!='RECEIVED' LIMIT 1").get(current.planId)) fail(409,"SCHEDULER_MODEL_OUTCOME_UNKNOWN_OR_FAILED");
  const total=Number(db.prepare("SELECT COUNT(*) n FROM f2_scheduler_model_calls WHERE plan_id=?").get(current.planId)!.n);
  const run=Number(db.prepare("SELECT COUNT(*) n FROM f2_scheduler_model_calls WHERE grant_id=?").get(grant.grantId)!.n);
  if(total>=limits.max_model_calls_total || run>=limits.max_model_calls_per_run) fail(429,"SCHEDULER_MODEL_BUDGET_EXHAUSTED");
  const id=randomUUID();
  db.prepare("INSERT INTO f2_scheduler_model_calls VALUES(?,?,?,?,?,'UNKNOWN',?,NULL)").run(id,current.planId,grant.grantId,input.attempt_id,request,new Date().toISOString());
  return {claim_id:id,attempt_id:input.attempt_id,state:"UNKNOWN",dispatch_allowed:true};
}
export function assertSchedulerPublicationReady(meta: MetadataService, grant: KnowledgeWorkerGrant): void {
  const current=grant as SchedulerKnowledgeGrant;
  assertSchedulerPlanGrantCurrent(meta,current);
  if(current.schedulerAction!=="refresh_ingest") return;
  const db=authorityFor(meta).db;
  const rows=db.prepare("SELECT state FROM f2_scheduler_model_calls WHERE grant_id=?").all(grant.grantId);
  if(!rows.length || rows.some(row=>row.state!=="RECEIVED")) fail(409,"SCHEDULER_PUBLICATION_MODEL_OUTCOME_UNPROVEN");
}

/** Synchronous hook: caller MUST hold metadata BEGIN IMMEDIATE through verify/publish.
 * Legacy non-plan grants are unchanged; issued plan grants cannot strip planId to bypass. */
export function assertSchedulerPlanGrantCurrent(meta: MetadataService, grant: KnowledgeWorkerGrant & { planId?: string; schedulerAction?: string; expectedAssetVersion?: number; executionLimits?: SchedulerExecutionLimits }): void {
  const db = authorityFor(meta).db;
  const hasTables = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='f2_scheduler_plan_issues'").get();
  const issue = hasTables ? db.prepare("SELECT plan_id,grant_json FROM f2_scheduler_plan_issues WHERE grant_id=?").get(grant.grantId) : undefined;
  if (grant.planId === undefined && !issue) return;
  if (!issue || issue.plan_id !== grant.planId || issue.grant_json !== JSON.stringify(grant)) fail(403, "SCHEDULER_GRANT_SCOPE_MISMATCH");
  const saved = db.prepare("SELECT plan_json FROM f2_scheduler_plans WHERE plan_id=? AND instance_id=?").get(grant.planId!,grant.instanceId);
  if (!saved) fail(403, "SCHEDULER_PLAN_NOT_FOUND");
  const plan = JSON.parse(String(saved.plan_json)) as Plan;
  if (plan.actorId !== grant.actorId || plan.authEpoch !== grant.epoch || grant.authEpoch !== grant.epoch ||
      plan.team_id !== grant.teamId || plan.asset_id !== grant.assetId || grant.source !== "knowledge" ||
      grant.version !== 1 || grant.actions.length !== 1 || grant.actions[0] !== "write" ||
      grant.schedulerAction !== schedulerAction(plan) ||
      (plan.purpose === "refresh_ingest" && (grant.expectedAssetVersion!==plan.expected_asset_version || hash(grant.executionLimits)!==hash(plan.execution_limits)))) fail(403, "SCHEDULER_GRANT_SCOPE_MISMATCH");
  const receipt = db.prepare("SELECT response_json FROM f2_operation_receipts WHERE operation_id=?").get(`knowledge-worker-grant:${grant.grantId}`);
  if (!receipt || receipt.response_json !== issue.grant_json) fail(503, "SCHEDULER_GRANT_NOT_DURABLE");
  assertPlanCurrent(meta, plan, grant.operationId);
}
