/** Explicit, asset-scoped opt-in references. No user/service keys are persisted here.
 * Separate SQLite file: does not alter the frozen Knowledge publication schema.
 */
import Database from "better-sqlite3";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export interface AutoSyncExecutionLimits {
  max_runs: number; max_model_calls_total: number; max_model_calls_per_run: number;
  max_input_tokens_per_call: number; max_output_tokens_per_call: number; allowed_models: string[];
}
export function validAutoSyncExecutionLimits(limits: AutoSyncExecutionLimits | undefined): limits is AutoSyncExecutionLimits {
  return !!limits && [limits.max_runs, limits.max_model_calls_total, limits.max_model_calls_per_run,
    limits.max_input_tokens_per_call, limits.max_output_tokens_per_call].every(n => Number.isSafeInteger(n) && n > 0) &&
    limits.max_runs <= 10000 && limits.max_model_calls_total <= 100000 && limits.max_model_calls_per_run <= 1000 &&
    limits.max_input_tokens_per_call <= 1000000 && limits.max_output_tokens_per_call <= 100000 &&
    Array.isArray(limits.allowed_models) && limits.allowed_models.length > 0 && limits.allowed_models.length <= 32 &&
    limits.allowed_models.every(m => typeof m === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(m)) &&
    new Set(limits.allowed_models).size === limits.allowed_models.length;
}
export interface AutoSyncPlan {
  plan_id: string;
  instance_id: string;
  team_id: string;
  asset_id: string;
  source: "knowledge";
  actions: string[];
  consent_scope: "team_knowledge_autosync";
  source_attributes: { kind: "wiki" | "code-graph"; resource_id: string };
  interval_ms: number;
  expires_at: string;
  revoked_at?: string | null;
  purpose?: "raw_refresh" | "refresh_ingest";
  expected_asset_version?: number;
  execution_limits?: AutoSyncExecutionLimits;
}
export interface AutoSyncAttempt {
  attemptId: string; planId: string; instanceId: string; teamId: string; assetId: string;
  kind: "wiki" | "code-graph"; operationId: string; sourceVersion: string;
  purpose?: "raw_refresh" | "refresh_ingest";
  expectedAssetVersion?: number; executionLimits?: AutoSyncExecutionLimits;
}
export interface AutoSyncGrantContext {
  grantId: string; actorId: string; instanceId: string; teamId: string; assetId: string;
  operationId: string; sourceVersion: string; source: "knowledge"; planId: string;
  schedulerAction: "raw_refresh" | "code_sync" | "refresh_ingest";
  epoch: number; authEpoch: number; actions: string[];
  expectedAssetVersion?: number; executionLimits?: AutoSyncExecutionLimits;
}
export interface AutoSyncInspection {
  kind: "scheduler_source_preflight"; plan_id: string; team_id: string; asset_id: string;
  purpose?: "raw_refresh" | "refresh_ingest"; expected_asset_version?: number; execution_limits?: AutoSyncExecutionLimits;
  source_attributes: { kind: "wiki" | "code-graph"; resource_id: string }; expires_at: string;
  actor_id: string; auth_epoch: number;
}
export interface AutoSyncPreflight {
  attempt: AutoSyncAttempt; inspection: Readonly<AutoSyncInspection>;
  assertCurrent(): Promise<void>;
}
export interface AutoSyncAuthorization {
  grantId: string; actorId: string; attempt: AutoSyncAttempt;
  assertCurrent(): Promise<void>;
  context?: Readonly<AutoSyncGrantContext>;
}
export class AutoSyncPlanStore {
  private db: Database.Database;
  constructor(dataRoot: string) {
    if (!dataRoot) throw new Error("AUTO_SYNC_PLAN_ROOT_REQUIRED");
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    this.db = new Database(join(dataRoot, "auto-sync-plans.sqlite"));
    chmodSync(join(dataRoot, "auto-sync-plans.sqlite"), 0o600);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS sync_plans (
      plan_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, team_id TEXT NOT NULL,
      asset_id TEXT NOT NULL, kind TEXT NOT NULL, interval_ms INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      next_at INTEGER NOT NULL DEFAULT 0, last_generation INTEGER NOT NULL DEFAULT 0,
      UNIQUE(instance_id,asset_id));
      CREATE TABLE IF NOT EXISTS sync_attempts (
      attempt_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, source_version TEXT NOT NULL,
      operation_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, grant_id TEXT,
      created_at INTEGER NOT NULL, finished_at INTEGER, error_code TEXT,
      UNIQUE(plan_id,source_version));
      CREATE TABLE IF NOT EXISTS sync_plan_consent (
        plan_id TEXT PRIMARY KEY, purpose TEXT NOT NULL, expected_asset_version INTEGER, execution_limits_json TEXT);`);
    this.db.pragma("synchronous = FULL");
    // A prior process may have sent external work. Never replay an ambiguous dispatch.
    this.db.prepare("UPDATE sync_attempts SET state='UNKNOWN',error_code='PROCESS_RESTART' WHERE state IN ('RESERVED','DISPATCHING')").run();
  }
  register(plan: AutoSyncPlan): void {
    if (!/^[0-9a-f-]{36}$/i.test(plan.plan_id) || plan.source !== "knowledge" ||
        plan.consent_scope !== "team_knowledge_autosync" || !plan.actions.includes("write") ||
        !["wiki", "code-graph"].includes(plan.source_attributes.kind) ||
        plan.source_attributes.resource_id !== plan.asset_id || !Number.isSafeInteger(plan.interval_ms) ||
        plan.interval_ms < 1 || plan.interval_ms > 30 * 86400000 ||
        !Number.isFinite(Date.parse(plan.expires_at)) || Date.parse(plan.expires_at) <= Date.now() || plan.revoked_at) {
      throw new Error("AUTO_SYNC_PLAN_SCOPE_INVALID");
    }
    if (plan.purpose === "refresh_ingest") {
      if (plan.source_attributes.kind !== "wiki" || !Number.isSafeInteger(plan.expected_asset_version) ||
          plan.expected_asset_version! < 1 || !validAutoSyncExecutionLimits(plan.execution_limits)) throw new Error("AUTO_SYNC_INGEST_CONSENT_INVALID");
    } else if ((plan.purpose !== undefined && plan.purpose !== "raw_refresh") || plan.execution_limits !== undefined || plan.expected_asset_version !== undefined) {
      throw new Error("AUTO_SYNC_EXPLICIT_MODEL_CONSENT_REQUIRED");
    }
    const blocked = this.db.prepare(`SELECT 1 FROM sync_attempts a JOIN sync_plans p ON p.plan_id=a.plan_id
      WHERE p.instance_id=? AND p.asset_id=? AND a.state IN ('RESERVED','DISPATCHING','UNKNOWN')`).get(plan.instance_id, plan.asset_id);
    const prior = this.db.prepare("SELECT plan_id FROM sync_plans WHERE instance_id=? AND asset_id=?").get(plan.instance_id, plan.asset_id) as { plan_id: string } | undefined;
    if (blocked && prior?.plan_id !== plan.plan_id) throw new Error("AUTO_SYNC_UNKNOWN_REPLACEMENT_FORBIDDEN");
    this.db.transaction(() => {
    this.db.prepare(`INSERT INTO sync_plans(plan_id,instance_id,team_id,asset_id,kind,interval_ms,expires_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(instance_id,asset_id) DO UPDATE SET
      plan_id=excluded.plan_id,team_id=excluded.team_id,kind=excluded.kind,interval_ms=excluded.interval_ms,
      expires_at=excluded.expires_at,enabled=1`)
      .run(plan.plan_id, plan.instance_id, plan.team_id, plan.asset_id, plan.source_attributes.kind,
        plan.interval_ms, Date.parse(plan.expires_at));
    this.db.prepare(`INSERT INTO sync_plan_consent(plan_id,purpose,expected_asset_version,execution_limits_json)
      VALUES(?,?,?,?) ON CONFLICT(plan_id) DO UPDATE SET purpose=excluded.purpose,
      expected_asset_version=excluded.expected_asset_version,execution_limits_json=excluded.execution_limits_json`)
      .run(plan.plan_id, plan.purpose ?? "raw_refresh", plan.expected_asset_version ?? null,
        plan.execution_limits ? JSON.stringify(plan.execution_limits) : null);
    }).immediate();
  }
  disable(planId: string): void { this.db.prepare("UPDATE sync_plans SET enabled=0 WHERE plan_id=?").run(planId); }
  has(instanceId: string, teamId: string, assetId: string, kind: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM sync_plans p WHERE instance_id=? AND team_id=? AND asset_id=?
      AND kind=? AND enabled=1 AND expires_at>? AND next_at<=?
      AND NOT EXISTS(SELECT 1 FROM sync_attempts a WHERE a.plan_id=p.plan_id AND a.state IN ('RESERVED','DISPATCHING','UNKNOWN'))`)
      .get(instanceId, teamId, assetId, kind, Date.now(), Date.now());
  }
  reserve(instanceId: string, teamId: string, assetId: string, kind: "wiki" | "code-graph", rowVersion: number): AutoSyncAttempt | null {
    return this.db.transaction(() => {
      if (!this.has(instanceId, teamId, assetId, kind)) return null;
      const plan = this.db.prepare("SELECT plan_id,last_generation,interval_ms FROM sync_plans WHERE instance_id=? AND asset_id=?")
        .get(instanceId, assetId) as { plan_id: string; last_generation: number; interval_ms: number };
      const generation = Math.max(Number(rowVersion), plan.last_generation) + 1;
      if (!Number.isSafeInteger(generation) || generation < 1) throw new Error("AUTO_SYNC_GENERATION_INVALID");
      const attemptId = randomUUID(), operationId = `autosync-${attemptId}`;
      this.db.prepare("INSERT INTO sync_attempts(attempt_id,plan_id,source_version,operation_id,state,created_at) VALUES(?,?,?,?,'RESERVED',?)")
        .run(attemptId, plan.plan_id, String(generation), operationId, Date.now());
      this.db.prepare("UPDATE sync_plans SET last_generation=?,next_at=? WHERE plan_id=?")
        .run(generation, Date.now() + plan.interval_ms, plan.plan_id);
      const consent = this.db.prepare("SELECT purpose,expected_asset_version,execution_limits_json FROM sync_plan_consent WHERE plan_id=?")
        .get(plan.plan_id) as { purpose: "raw_refresh" | "refresh_ingest"; expected_asset_version: number | null; execution_limits_json: string | null } | undefined;
      return { attemptId, planId: plan.plan_id, instanceId, teamId, assetId, kind, operationId, sourceVersion: String(generation),
        purpose: consent?.purpose ?? "raw_refresh", ...(consent?.purpose === "refresh_ingest" ? {
          expectedAssetVersion: consent.expected_asset_version!, executionLimits: JSON.parse(consent.execution_limits_json!) as AutoSyncExecutionLimits } : {}) };

    }).immediate();
  }
  bindGeneration(a: AutoSyncAttempt, sourceVersion: string): AutoSyncAttempt {
    if (!/^(0|[1-9]\d{0,14})$/.test(sourceVersion)) throw new Error("AUTO_SYNC_GENERATION_INVALID");
    return this.db.transaction(() => {
      const changed = this.db.prepare("UPDATE sync_attempts SET source_version=? WHERE attempt_id=? AND state IN ('RESERVED','DISPATCHING') AND grant_id IS NULL")
        .run(sourceVersion, a.attemptId);
      if (changed.changes !== 1) throw new Error("AUTO_SYNC_GENERATION_ALREADY_BOUND");
      this.db.prepare("UPDATE sync_plans SET last_generation=MAX(last_generation,?) WHERE plan_id=?").run(Number(sourceVersion), a.planId);
      return { ...a, sourceVersion };
    }).immediate();
  }
  preflightDispatched(a: AutoSyncAttempt): void {
    const changed = this.db.prepare("UPDATE sync_attempts SET state='DISPATCHING' WHERE attempt_id=? AND state='RESERVED' AND grant_id IS NULL").run(a.attemptId);
    if (changed.changes !== 1) throw new Error("AUTO_SYNC_ATTEMPT_REPLAY_FORBIDDEN");
  }
  attachGrant(a: AutoSyncAttempt, grantId: string): void {
    const changed = this.db.prepare("UPDATE sync_attempts SET grant_id=? WHERE attempt_id=? AND state='DISPATCHING' AND grant_id IS NULL AND source_version=?")
      .run(grantId, a.attemptId, a.sourceVersion);
    if (changed.changes !== 1) throw new Error("AUTO_SYNC_GRANT_ALREADY_ATTACHED");
  }
  dispatched(a: AutoSyncAttempt, grantId: string): void {
    const r = this.db.prepare("UPDATE sync_attempts SET state='DISPATCHING',grant_id=? WHERE attempt_id=? AND state='RESERVED'").run(grantId, a.attemptId);
    if (r.changes !== 1) throw new Error("AUTO_SYNC_ATTEMPT_REPLAY_FORBIDDEN");
  }
  finish(a: AutoSyncAttempt, state: "COMPLETE" | "ISOLATED" | "UNKNOWN", errorCode?: string): void {
    this.db.prepare("UPDATE sync_attempts SET state=?,finished_at=?,error_code=? WHERE attempt_id=? AND state IN ('RESERVED','DISPATCHING')")
      .run(state, Date.now(), errorCode ?? null, a.attemptId);
  }
  localActive(a: AutoSyncAttempt): boolean {
    return !!this.db.prepare("SELECT 1 FROM sync_plans WHERE plan_id=? AND instance_id=? AND team_id=? AND asset_id=? AND enabled=1 AND expires_at>?")
      .get(a.planId, a.instanceId, a.teamId, a.assetId, Date.now());
  }
  close(): void { this.db.close(); }
}

/** Server-only endpoint and credential. Never supplied by plan source attributes. */
export class AutoSyncPlanAuthority {
  constructor(private plans: AutoSyncPlanStore, private options: { endpoint: string; serviceToken: string; fetch?: typeof fetch }) {
    const u = new URL(options.endpoint);
    if (u.username || u.password || u.search || u.hash ||
        !(u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))) ||
        !options.serviceToken) throw new Error("AUTO_SYNC_AUTHORITY_CONFIGURATION_REQUIRED");
  }
  private async post<T>(a: AutoSyncAttempt, route: string, body: unknown): Promise<T> {
    const r = await (this.options.fetch ?? globalThis.fetch)(`${this.options.endpoint.replace(/\/$/, "")}/v3/worker/${route}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", authorization: `Bearer ${this.options.serviceToken}`, "x-tdai-service-id": a.instanceId },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`AUTO_SYNC_AUTHORITY_REJECTED_${r.status}`);
    const env = await r.json() as { code: number; data?: T };
    if (env.code !== 0 || !env.data) throw new Error("AUTO_SYNC_AUTHORITY_UNAVAILABLE");
    return env.data;
  }
  async inspect(a: AutoSyncAttempt): Promise<AutoSyncPreflight> {
    if (a.purpose !== "refresh_ingest" || a.kind !== "wiki") throw new Error("AUTO_SYNC_INGEST_PURPOSE_REQUIRED");
    const read = async () => {
      if (!this.plans.localActive(a)) throw new Error("AUTO_SYNC_PLAN_REVOKED");
      const env = await this.post<{ inspection: AutoSyncInspection }>(a, "schedule/issue", {
        action: "inspect", plan_id: a.planId, team_id: a.teamId, asset_id: a.assetId, source: "knowledge" });
      const p = env.inspection;
      if (!p || p.kind !== "scheduler_source_preflight" || p.plan_id !== a.planId || p.team_id !== a.teamId || p.asset_id !== a.assetId ||
          p.purpose !== "refresh_ingest" || p.source_attributes.kind !== "wiki" || p.source_attributes.resource_id !== a.assetId ||
          !p.actor_id || !Number.isSafeInteger(p.auth_epoch) || p.auth_epoch < 1 ||
          p.expected_asset_version !== a.expectedAssetVersion || !validAutoSyncExecutionLimits(p.execution_limits) ||
          JSON.stringify(p.execution_limits) !== JSON.stringify(a.executionLimits) || !Number.isFinite(Date.parse(p.expires_at)) || Date.parse(p.expires_at) <= Date.now())
        throw new Error("AUTO_SYNC_PREFLIGHT_SCOPE_MISMATCH");
      return p;
    };
    const inspection = await read();
    return { attempt: a, inspection: Object.freeze({ ...inspection }), assertCurrent: async () => {
      const latest = await read(); if (JSON.stringify(latest) !== JSON.stringify(inspection)) throw new Error("AUTO_SYNC_PREFLIGHT_CHANGED"); } };
  }
  async issue(a: AutoSyncAttempt): Promise<AutoSyncAuthorization> {
    const issued = await this.post<{ grant_id: string; context: AutoSyncGrantContext }>(a, "schedule/issue", {
      plan_id: a.planId, team_id: a.teamId, asset_id: a.assetId, source: "knowledge",
      source_version: a.sourceVersion, operation_id: a.operationId,
    });
    const validContext = (g?: AutoSyncGrantContext) => !!g && g.grantId === issued.grant_id && g.planId === a.planId &&
      g.instanceId === a.instanceId && g.teamId === a.teamId && g.assetId === a.assetId &&
      g.source === "knowledge" && g.sourceVersion === a.sourceVersion && g.operationId === a.operationId && !!g.actorId &&
      g.schedulerAction === (a.purpose === "refresh_ingest" ? "refresh_ingest" : a.kind === "wiki" ? "raw_refresh" : "code_sync") &&
      (a.purpose !== "refresh_ingest" || g.expectedAssetVersion === a.expectedAssetVersion &&
        validAutoSyncExecutionLimits(g.executionLimits) && JSON.stringify(g.executionLimits) === JSON.stringify(a.executionLimits));
    if (!validContext(issued.context)) throw new Error("AUTO_SYNC_GRANT_SCOPE_MISMATCH");
    const assertCurrent = async () => {
      if (!this.plans.localActive(a)) throw new Error("AUTO_SYNC_PLAN_REVOKED");
      const checked = await this.post<{ valid: boolean; grant_id: string; context: AutoSyncGrantContext }>(a, "grant/verify", {
        grant_id: issued.grant_id, team_id: a.teamId, asset_id: a.assetId,
        source_version: a.sourceVersion, operation_id: a.operationId,
      });
      if (!checked.valid || checked.grant_id !== issued.grant_id || !validContext(checked.context) ||
          checked.context.actorId !== issued.context.actorId) throw new Error("AUTO_SYNC_GRANT_SCOPE_MISMATCH");
    };
    await assertCurrent();
    return { grantId: issued.grant_id, actorId: issued.context.actorId, attempt: a, assertCurrent, context: Object.freeze({ ...issued.context }) };
  }
}
