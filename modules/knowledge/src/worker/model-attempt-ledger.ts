import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

/** Independent, durable accounting. UNKNOWN is deliberately never replayable. */
export class KnowledgeModelAttemptLedger {
  private readonly db: Database.Database;
  readonly path: string;

  constructor(dataDir: string, ledgerPath?: string) {
    if (!dataDir) throw new Error("KNOWLEDGE_RUNTIME_DATA_DIR_REQUIRED");
    const root = resolve(dataDir);
    this.path = resolve(ledgerPath ?? resolve(root, "worker/model-attempts.sqlite"));
    const child = relative(root, this.path);
    if (!child || child.startsWith("..") || isAbsolute(child) || this.path === ":memory:") {
      throw new Error("KNOWLEDGE_LEDGER_MUST_BE_IN_DATA_DIR");
    }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const actualParent = relative(realpathSync(root), realpathSync(dirname(this.path)));
    if (actualParent.startsWith("..") || isAbsolute(actualParent) ||
        [this.path, `${this.path}-wal`, `${this.path}-shm`].some(file => existsSync(file) && lstatSync(file).isSymbolicLink())) {
      throw new Error("KNOWLEDGE_LEDGER_SYMLINK_FORBIDDEN");
    }
    this.db = new Database(this.path);
    chmodSync(this.path, 0o600);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_trusted_tasks (
        scope_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, scope_json TEXT NOT NULL,
        operation_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('ACTIVE','COMPLETE','ISOLATED')),
        reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS knowledge_model_attempts (
        scope_key TEXT NOT NULL, attempt_no INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('UNKNOWN','RESPONSE_RECEIVED')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(scope_key, attempt_no)
      );
      CREATE TABLE IF NOT EXISTS knowledge_scheduler_call_claims (
        scope_key TEXT NOT NULL, attempt_no INTEGER NOT NULL, attempt_id TEXT NOT NULL UNIQUE,
        request_sha256 TEXT NOT NULL, model TEXT NOT NULL, input_bytes_upper_bound INTEGER NOT NULL,
        max_output_tokens INTEGER NOT NULL, claim_id TEXT, state TEXT NOT NULL CHECK(state IN ('UNKNOWN','RECEIVED','FAILED')),
        PRIMARY KEY(scope_key,attempt_no), UNIQUE(scope_key,request_sha256)
      );
      CREATE TABLE IF NOT EXISTS knowledge_task_checks (
        id INTEGER PRIMARY KEY, scope_key TEXT NOT NULL, stage TEXT NOT NULL, checked_at INTEGER NOT NULL
      );
    `);
  }

  begin(scopeKey: string, taskId: string, scopeJson: string, operationId: string): boolean {
    return this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM knowledge_trusted_tasks WHERE scope_key=?").get(scopeKey)) return false;
      const now = Date.now();
      this.db.prepare("INSERT INTO knowledge_trusted_tasks VALUES(?,?,?,?, 'ACTIVE',NULL,?,?)")
        .run(scopeKey, taskId, scopeJson, operationId, now, now);
      return true;
    }).immediate();
  }

  reserve(scopeKey: string): number {
    return this.db.transaction(() => {
      const task = this.db.prepare("SELECT state FROM knowledge_trusted_tasks WHERE scope_key=?").get(scopeKey) as { state: string } | undefined;
      if (task?.state !== "ACTIVE") throw new Error("KNOWLEDGE_TASK_NOT_ACTIVE");
      const row = this.db.prepare("SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM knowledge_model_attempts WHERE scope_key=?").get(scopeKey) as { n: number };
      const now = Date.now();
      this.db.prepare("INSERT INTO knowledge_model_attempts VALUES(?,?,'UNKNOWN',?,?)").run(scopeKey, row.n, now, now);
      return row.n;
    }).immediate();
  }

  reserveSchedulerCall(scopeKey: string, request: { sha256: string; model: string; inputBytesUpperBound: number; maxOutputTokens: number }): { attemptNo: number; attemptId: string } {
    return this.db.transaction(() => {
      if (this.hasUnknown(scopeKey)) throw new Error("KNOWLEDGE_MODEL_OUTCOME_UNKNOWN");
      if (this.db.prepare("SELECT 1 FROM knowledge_scheduler_call_claims WHERE scope_key=? AND request_sha256=?").get(scopeKey, request.sha256))
        throw new Error("KNOWLEDGE_MODEL_REQUEST_REPLAY_FORBIDDEN");
      const attemptNo = this.reserve(scopeKey);
      const attemptId = createHash("sha256").update(`${scopeKey}:${attemptNo}`).digest("hex");
      this.db.prepare(`INSERT INTO knowledge_scheduler_call_claims(scope_key,attempt_no,attempt_id,request_sha256,model,input_bytes_upper_bound,max_output_tokens,state)
        VALUES(?,?,?,?,?,?,?,'UNKNOWN')`).run(scopeKey, attemptNo, attemptId, request.sha256, request.model, request.inputBytesUpperBound, request.maxOutputTokens);
      return { attemptNo, attemptId };
    }).immediate();
  }

  schedulerClaimed(scopeKey: string, attemptNo: number, claimId: string): void {
    const changed = this.db.prepare("UPDATE knowledge_scheduler_call_claims SET claim_id=? WHERE scope_key=? AND attempt_no=? AND state='UNKNOWN' AND claim_id IS NULL")
      .run(claimId, scopeKey, attemptNo);
    if (changed.changes !== 1) throw new Error("KNOWLEDGE_MODEL_CLAIM_ALREADY_RECORDED");
  }

  schedulerCompleted(scopeKey: string, attemptNo: number, state: "RECEIVED" | "FAILED"): void {
    const changed = this.db.prepare("UPDATE knowledge_scheduler_call_claims SET state=? WHERE scope_key=? AND attempt_no=? AND state='UNKNOWN' AND claim_id IS NOT NULL")
      .run(state, scopeKey, attemptNo);
    if (changed.changes !== 1) throw new Error("KNOWLEDGE_MODEL_CLAIM_COMPLETION_INVALID");
    if (state === "RECEIVED") this.received(scopeKey, attemptNo);
  }

  checked(scopeKey: string, stage: string): void {
    this.db.prepare("INSERT INTO knowledge_task_checks(scope_key,stage,checked_at) VALUES(?,?,?)")
      .run(scopeKey, stage, Date.now());
  }

  received(scopeKey: string, attemptNo: number): void {
    this.db.prepare("UPDATE knowledge_model_attempts SET state='RESPONSE_RECEIVED',updated_at=? WHERE scope_key=? AND attempt_no=? AND state='UNKNOWN'")
      .run(Date.now(), scopeKey, attemptNo);
  }

  finish(scopeKey: string, state: "COMPLETE" | "ISOLATED", reason?: string): void {
    if (state === "COMPLETE" && this.hasUnknown(scopeKey)) throw new Error("KNOWLEDGE_MODEL_OUTCOME_UNKNOWN");
    this.db.prepare("UPDATE knowledge_trusted_tasks SET state=?,reason=?,updated_at=? WHERE scope_key=? AND state='ACTIVE'")
      .run(state, reason ?? null, Date.now(), scopeKey);
  }

  close(): void { this.db.close(); }

  hasUnknown(scopeKey: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM knowledge_model_attempts WHERE scope_key=? AND state='UNKNOWN' LIMIT 1").get(scopeKey);
  }
}
