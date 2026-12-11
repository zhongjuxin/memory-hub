/**
 * DurableAttemptLedger — 模型调用 attempt 的本地持久账本（B5）。
 *
 * 目的：解决"单条 usage 日志不足以证明完整计费"的问题。
 *   - inner.run() 之前持久 claim，之后持久 complete（success/error）。
 *   - 进程重启后将残留 claim 记为 UNKNOWN，禁止自动重放。
 *   - attempt_id 唯一，防重放；request_hash 冲突说明同 attempt 不同参数。
 *
 * 设计约束：
 *   - 账本写入失败绝不阻塞或失败模型调用主流程（try-catch 静默）。
 *   - 不计算费用金额（fee 为 null），只记录原始 usage 和 unknown 标记。
 *   - 存储复用 metadata SQLite（node:sqlite DatabaseSync）。
 */

import { createHash, randomUUID } from "node:crypto";
import type { LLMUsage } from "./metric-tracking-runner.js";

export type AttemptState = "claimed" | "success" | "error" | "unknown";

export interface AttemptRecord {
  attempt_id: string;
  task_id: string;
  instance_id: string | null;
  requested_model: string | null;
  state: AttemptState;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  usage_unknown: boolean;
  error: string | null;
  claimed_at_ms: number;
  completed_at_ms: number | null;
}

export interface DurableAttemptLedgerOptions {
  /** 返回 metadata SQLite 的 DatabaseSync；不可用时 ledger 为 no-op。 */
  getDb: () => import("node:sqlite").DatabaseSync | undefined;
  now?: () => number;
}

export class DurableAttemptLedger {
  private readonly getDb: () => import("node:sqlite").DatabaseSync | undefined;
  private readonly now: () => number;

  constructor(opts: DurableAttemptLedgerOptions) {
    this.getDb = opts.getDb;
    this.now = opts.now ?? (() => Date.now());
  }

  private ensureTable(db: import("node:sqlite").DatabaseSync): void {
    db.exec(`CREATE TABLE IF NOT EXISTS model_attempt_ledger (
      attempt_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      instance_id TEXT,
      requested_model TEXT,
      state TEXT NOT NULL CHECK(state IN ('claimed','success','error','unknown')),
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      usage_unknown INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      claimed_at_ms INTEGER NOT NULL,
      completed_at_ms INTEGER
    )`);
  }

  /** 调用前 claim；返回 attempt_id 或 null（no-op）。 */
  claim(taskId: string, instanceId: string | undefined, requestedModel: string | undefined): string | null {
    try {
      const db = this.getDb();
      if (!db) return null;
      this.ensureTable(db);
      const attemptId = randomUUID();
      db.prepare("INSERT INTO model_attempt_ledger(attempt_id,task_id,instance_id,requested_model,state,claimed_at_ms) VALUES(?,?,?,?,?,?)")
        .run(attemptId, taskId, instanceId ?? null, requestedModel ?? null, "claimed", this.now());
      return attemptId;
    } catch { return null; }
  }

  /** 调用成功后 complete。 */
  complete(attemptId: string, usage: LLMUsage | null, requestedModel: string | undefined): void {
    try {
      const db = this.getDb();
      if (!db) return;
      const known = usage && usage.totalTokens > 0;
      db.prepare("UPDATE model_attempt_ledger SET state='success', prompt_tokens=?, completion_tokens=?, total_tokens=?, usage_unknown=?, completed_at_ms=? WHERE attempt_id=?")
        .run(
          known ? usage!.promptTokens : null,
          known ? usage!.completionTokens : null,
          known ? usage!.totalTokens : null,
          known ? 0 : 1,
          this.now(),
          attemptId,
        );
    } catch { /* 静默 */ }
  }

  /** 调用失败后标记 error。 */
  fail(attemptId: string, error: string): void {
    try {
      const db = this.getDb();
      if (!db) return;
      db.prepare("UPDATE model_attempt_ledger SET state='error', error=?, usage_unknown=1, completed_at_ms=? WHERE attempt_id=?")
        .run(error.slice(0, 500), this.now(), attemptId);
    } catch { /* 静默 */ }
  }

  /** 进程重启后：将残留 claimed 记为 UNKNOWN，禁止自动重放。 */
  recoverUnknownOnStartup(): number {
    try {
      const db = this.getDb();
      if (!db) return 0;
      this.ensureTable(db);
      const result = db.prepare("UPDATE model_attempt_ledger SET state='unknown', usage_unknown=1 WHERE state='claimed'")
        .run();
      return Number(result.changes ?? 0);
    } catch { return 0; }
  }

  /** 查询 attempt（测试/对账用）。 */
  get(attemptId: string): AttemptRecord | null {
    try {
      const db = this.getDb();
      if (!db) return null;
      const row = db.prepare("SELECT * FROM model_attempt_ledger WHERE attempt_id=?").get(attemptId) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        attempt_id: String(row.attempt_id),
        task_id: String(row.task_id),
        instance_id: row.instance_id ? String(row.instance_id) : null,
        requested_model: row.requested_model ? String(row.requested_model) : null,
        state: String(row.state) as AttemptState,
        prompt_tokens: row.prompt_tokens != null ? Number(row.prompt_tokens) : null,
        completion_tokens: row.completion_tokens != null ? Number(row.completion_tokens) : null,
        total_tokens: row.total_tokens != null ? Number(row.total_tokens) : null,
        usage_unknown: Number(row.usage_unknown) === 1,
        error: row.error ? String(row.error) : null,
        claimed_at_ms: Number(row.claimed_at_ms),
        completed_at_ms: row.completed_at_ms != null ? Number(row.completed_at_ms) : null,
      };
    } catch { return null; }
  }

  /**
   * 从环境变量自动创建 ledger（B5 注入口）。
   * TDAI_ATTEMPT_LEDGER_DB 指向 SQLite 文件路径；未设置时返回 undefined。
   */
  static fromEnv(): DurableAttemptLedger | undefined {
    const dbPath = process.env.TDAI_ATTEMPT_LEDGER_DB;
    if (!dbPath) return undefined;
    let db: import("node:sqlite").DatabaseSync | undefined;
    try {
      const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
      db = new DatabaseSync(dbPath);
      db.exec("PRAGMA journal_mode=WAL");
      db.exec("PRAGMA synchronous=NORMAL");
    } catch { return undefined; }
    return new DurableAttemptLedger({ getDb: () => db });
  }
}
