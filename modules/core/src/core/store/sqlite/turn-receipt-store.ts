import { randomUUID } from "node:crypto";
import { initWorkerOutbox, captureWorkerOutbox } from "../../state/worker-outbox.js";
import type { TrustedWorkerContext } from "../../state/trusted-worker.js";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { tokenizeForFts } from "../tokenize.js";
import type { CaptureDecision, SessionCaptureAuthority } from "../../../gateway/session-consent.js";
export interface TurnCaptureDecision { effect: "l0"; allowed: boolean; reason: string }
export interface TurnCompletionReceipt { state: "COMPLETED" | "UNKNOWN"; receipt_id: string; accepted_ids: string[]; capture_decision: TurnCaptureDecision }

export type TurnOutcome = "success" | "http_error" | "sse_error" | "empty" | "truncated" | "cancelled" | "unknown";
export type TurnProtocol = "anthropic" | "responses" | "openai-chat";
export interface TurnScope {
  serviceId: string; teamId: string; agentId: string; userId: string; sessionId: string; taskId?: string;
}
export interface TurnClaim {
  operation_id: string; request_hash: string; protocol: TurnProtocol;
}
export interface TurnCompletion extends TurnClaim {
  outcome: TurnOutcome; upstream_status: number; usage_unknown: boolean;
  usage?: Record<string, number>;
  messages?: Array<{ role: "user" | "assistant"; content: string }>;
  tool_calls?: Array<{ id: string; name: string; arguments: string }>;
}
export class TurnReceiptError extends Error {
  constructor(public readonly status: number, public readonly reason: string) { super(reason); }
}
interface ReceiptRow {
  receipt_id: string; operation_id: string; request_hash: string; protocol: TurnProtocol;
  auth_epoch: number; state: "CLAIMED" | "COMPLETED" | "UNKNOWN";
  outcome: TurnOutcome | null; upstream_status: number | null; usage_unknown: number;
  usage_json: string | null; tool_calls_json: string | null; accepted_ids_json: string; capture_decision_json: string | null;
  claimed_at_ms: number; completed_at_ms: number | null;
}
const SCOPE_WHERE = "service_id=? AND team_id=? AND agent_id=? AND user_id=? AND session_id=? AND operation_id=?";
const VERSION = 1;

/** A co-tenant of VectorStore.getRawDb(), never a second DB or metadata-store receipt.
 * All state transitions and L0/FTS/audit writes use one synchronous SQLite transaction.
 * BEGIN IMMEDIATE and a durable scoped primary key arbitrate across processes.
 */
export class TurnReceiptStore {
  constructor(private readonly db: DatabaseSync) {
    this.transaction(() => {
      initWorkerOutbox(db);
      db.exec(`CREATE TABLE IF NOT EXISTS proxy_turn_schema (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL)`);
      const version = db.prepare("SELECT version FROM proxy_turn_schema WHERE singleton=1").get() as { version: number } | undefined;
      if (version && version.version !== VERSION) throw new TurnReceiptError(503, "TURN_SCHEMA_UNSUPPORTED");
      db.exec(`CREATE TABLE IF NOT EXISTS proxy_turn_receipts (
        service_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL, session_id TEXT NOT NULL, operation_id TEXT NOT NULL,
        receipt_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, protocol TEXT NOT NULL,
        auth_epoch INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('CLAIMED','COMPLETED','UNKNOWN')),
        outcome TEXT, upstream_status INTEGER, usage_unknown INTEGER NOT NULL DEFAULT 1,
        usage_json TEXT, tool_calls_json TEXT, accepted_ids_json TEXT NOT NULL DEFAULT '[]',
        claimed_at_ms INTEGER NOT NULL, completed_at_ms INTEGER,
        PRIMARY KEY(service_id,team_id,agent_id,user_id,session_id,operation_id)
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS proxy_turn_audit (
        audit_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL, action TEXT NOT NULL,
        outcome TEXT, request_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
        FOREIGN KEY(receipt_id) REFERENCES proxy_turn_receipts(receipt_id)
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_proxy_turn_audit_receipt ON proxy_turn_audit(receipt_id,created_at_ms)");
      // Fail closed on partially/incompatibly migrated tables; never swallow ALTER/DDL errors.
      db.prepare(`SELECT service_id,team_id,agent_id,user_id,session_id,operation_id,
        receipt_id,request_hash,protocol,auth_epoch,state,outcome,upstream_status,
        usage_unknown,usage_json,tool_calls_json,accepted_ids_json,claimed_at_ms,completed_at_ms
        FROM proxy_turn_receipts LIMIT 0`).all();
      const primaryKey = (db.prepare("PRAGMA table_info(proxy_turn_receipts)").all() as Array<{ name: string; pk: number }>)
        .filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => column.name);
      if (primaryKey.join(",") !== "service_id,team_id,agent_id,user_id,session_id,operation_id") {
        throw new TurnReceiptError(503, "TURN_SCHEMA_UNSUPPORTED");
      }
      const columns = db.prepare("PRAGMA table_info(proxy_turn_receipts)").all() as Array<{ name: string }>;
      if (!columns.some(column => column.name === "capture_decision_json")) db.exec("ALTER TABLE proxy_turn_receipts ADD COLUMN capture_decision_json TEXT");
      db.prepare("SELECT audit_id,receipt_id,action,outcome,request_id,created_at_ms FROM proxy_turn_audit LIMIT 0").all();
      db.prepare("INSERT OR IGNORE INTO proxy_turn_schema(singleton,version) VALUES(1,?)").run(VERSION);
    });
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("Async turn transaction forbidden");
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
  private key(scope: TurnScope, operationId: string): SQLInputValue[] {
    return [scope.serviceId, scope.teamId, scope.agentId, scope.userId, scope.sessionId, operationId];
  }
  private read(scope: TurnScope, operationId: string): ReceiptRow | undefined {
    return this.db.prepare(`SELECT * FROM proxy_turn_receipts WHERE ${SCOPE_WHERE}`).get(...this.key(scope, operationId)) as unknown as ReceiptRow | undefined;
  }
  private check(row: ReceiptRow, input: TurnClaim): void {
    if (row.request_hash !== input.request_hash || row.protocol !== input.protocol) throw new TurnReceiptError(409, "IDEMPOTENCY_CONFLICT");
  }
  private audit(receiptId: string, action: string, outcome: string | null, requestId: string): void {
    this.db.prepare("INSERT INTO proxy_turn_audit(audit_id,receipt_id,action,outcome,request_id,created_at_ms) VALUES(?,?,?,?,?,?)")
      .run(randomUUID(), receiptId, action, outcome, requestId, Date.now());
  }
  claim(scope: TurnScope, input: TurnClaim, authEpoch: number, requestId: string): { state: "CLAIMED"; receipt_id: string } {
    return this.transaction(() => {
      const row = this.read(scope, input.operation_id);
      if (row) {
        this.check(row, input);
        throw new TurnReceiptError(409, row.state === "COMPLETED" ? "OPERATION_ALREADY_COMPLETED" : "UNKNOWN_NO_REPLAY");
      }
      const receiptId = `turn-${randomUUID()}`;
      this.db.prepare(`INSERT INTO proxy_turn_receipts(service_id,team_id,agent_id,user_id,session_id,operation_id,
        receipt_id,request_hash,protocol,auth_epoch,state,claimed_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,'CLAIMED',?)`)
        .run(...this.key(scope, input.operation_id), receiptId, input.request_hash, input.protocol, authEpoch, Date.now());
      this.audit(receiptId, "claim", null, requestId);
      return { state: "CLAIMED", receipt_id: receiptId };
    });
  }

  complete(scope: TurnScope, input: TurnCompletion, authEpoch: number, requestId: string,
    beforeCommit?: () => void, workerContext?: TrustedWorkerContext, captureAuthority?: SessionCaptureAuthority): TurnCompletionReceipt {
    return this.transaction(() => {
      const row = this.read(scope, input.operation_id);
      if (!row) throw new TurnReceiptError(404, "TURN_RECEIPT_NOT_FOUND");
      this.check(row, input);
      if (row.state !== "CLAIMED") throw new TurnReceiptError(409, row.state === "COMPLETED" ? "OPERATION_ALREADY_COMPLETED" : "UNKNOWN_NO_REPLAY");
      if (row.auth_epoch !== authEpoch) throw new TurnReceiptError(409, "AUTH_EPOCH_STALE");
      const acceptedIds: string[] = [];
      const binding = captureAuthority?.binding;
      const matches = binding && binding.instanceId === scope.serviceId && binding.teamId === scope.teamId && binding.agentId === scope.agentId && binding.actorId === scope.userId && binding.sessionId === scope.sessionId && captureAuthority.authEpoch === authEpoch;
      const decision: CaptureDecision | undefined = matches ? captureAuthority.check("l0") : undefined;
      const captureDecision: TurnCaptureDecision = { effect: "l0", allowed: input.outcome === "success" && decision?.allowed === true,
        reason: input.outcome !== "success" ? "TURN_NOT_SUCCESSFUL" : decision?.reason ?? "CONSENT_AUTHORITY_REQUIRED" };
      if (captureDecision.allowed && !(input.messages ?? []).some(m => m.role === "assistant" && m.content.trim()) && !input.tool_calls?.length) throw new TurnReceiptError(400, "SUCCESS_REQUIRES_ASSISTANT_OR_TOOLS");
      this.db.exec("SAVEPOINT session_capture_body");
      if (captureDecision.allowed) {
        // Current-turn assistant tool output is captured only under the same explicit L0 consent.
        // Never synthesize/store it in the metadata-only denied branch.
        const messages = [...(input.messages ?? [])];
        if (input.tool_calls?.length && !messages.some(m => m.role === "assistant" && m.content.trim())) {
          messages.push({ role: "assistant", content: JSON.stringify({ tool_calls: input.tool_calls }) });
        }
        const hasFts = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='l0_fts'").get();
        const insert = this.db.prepare(`INSERT INTO l0_conversations(record_id,session_key,session_id,team_id,task_id,
          user_id,agent_id,role,message_text,recorded_at,timestamp) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
        const insertFts = hasFts ? this.db.prepare(`INSERT INTO l0_fts(message_text,message_text_original,record_id,
          session_key,session_id,team_id,task_id,user_id,agent_id,role,recorded_at,timestamp) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`) : undefined;
        const now = Date.now();
        for (const [index, message] of messages.entries()) {
          const id = `msg-${randomUUID().replace(/-/g, "")}`;
          const timestamp = now + index;
          const recordedAt = new Date(timestamp).toISOString();
          insert.run(id, scope.sessionId, scope.sessionId, scope.teamId, scope.taskId ?? "", scope.userId,
            scope.agentId, message.role, message.content, recordedAt, timestamp);
          insertFts?.run(tokenizeForFts(message.content), message.content, id, scope.sessionId, scope.sessionId,
            scope.teamId, scope.taskId ?? "", scope.userId, scope.agentId, message.role, recordedAt, timestamp);
          acceptedIds.push(id);
        }
      }
      if (acceptedIds.length && workerContext?.captureMode === "passive" && workerContext.captureConsentProof && captureAuthority?.check("skill").allowed) {
        if (workerContext.instanceId !== scope.serviceId || workerContext.teamId !== scope.teamId || workerContext.agentId !== scope.agentId || workerContext.actorId !== scope.userId || workerContext.sessionId !== scope.sessionId) throw new TurnReceiptError(403,"WORKER_CONTEXT_SCOPE_MISMATCH");
        captureWorkerOutbox(this.db,workerContext,acceptedIds,Math.max(1,(input.messages??[]).filter(m=>m.role==="user").length));
      }
      // Optional local metadata guard must be synchronous; throwing rolls back L0, FTS, receipt and audit.
      if (beforeCommit) {
        const result: unknown = beforeCommit();
        if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("Async authorization guard forbidden");
      }
      if (captureDecision.allowed && captureAuthority) {
        const current = captureAuthority.check("l0");
        if (!current.allowed || current.grant_id !== decision?.grant_id || current.version !== decision?.version) {
          // Consent expiry/revoke cancels only passive content, not the completed chat receipt.
          this.db.exec("ROLLBACK TO session_capture_body");
          acceptedIds.length = 0; captureDecision.allowed = false;
          captureDecision.reason = current.allowed ? "CONSENT_CHANGED_BEFORE_COMMIT" : current.reason;
        }
      }
      this.db.exec("RELEASE session_capture_body");
      const state = input.outcome === "unknown" ? "UNKNOWN" : "COMPLETED";
      this.db.prepare(`UPDATE proxy_turn_receipts SET state=?,outcome=?,upstream_status=?,usage_unknown=?,usage_json=?,
        tool_calls_json=?,accepted_ids_json=?,completed_at_ms=?,capture_decision_json=? WHERE ${SCOPE_WHERE}`)
        .run(state, input.outcome, input.upstream_status, input.usage_unknown ? 1 : 0,
          input.usage ? JSON.stringify(input.usage) : null, captureDecision.allowed && input.tool_calls ? JSON.stringify(input.tool_calls) : null,
          JSON.stringify(acceptedIds), Date.now(), JSON.stringify(captureDecision), ...this.key(scope, input.operation_id));
      this.audit(row.receipt_id, "complete", input.outcome, requestId);
      return { state, receipt_id: row.receipt_id, accepted_ids: acceptedIds, capture_decision: captureDecision };
    });
  }

  get(scope: TurnScope, operationId: string, requestHash?: string): { receipt: Record<string, unknown>; audit: unknown[] } {
    const row = this.read(scope, operationId);
    if (!row) throw new TurnReceiptError(404, "TURN_RECEIPT_NOT_FOUND");
    if (requestHash && row.request_hash !== requestHash) throw new TurnReceiptError(409, "IDEMPOTENCY_CONFLICT");
    return {
      receipt: {
        receipt_id: row.receipt_id, operation_id: row.operation_id, request_hash: row.request_hash,
        protocol: row.protocol, state: row.state, outcome: row.outcome, upstream_status: row.upstream_status,
        usage_unknown: !!row.usage_unknown, usage: row.usage_json ? JSON.parse(row.usage_json) : null,
        // Tools are body content: only explicitly consented L0 may retain them.
        tool_calls: row.capture_decision_json && JSON.parse(row.capture_decision_json).allowed === true && row.tool_calls_json ? JSON.parse(row.tool_calls_json) : [],
        capture_decision: row.capture_decision_json ? JSON.parse(row.capture_decision_json) : { effect: "l0", allowed: false, reason: "LEGACY_CAPTURE_DECISION_UNKNOWN" },
        accepted_ids: JSON.parse(row.accepted_ids_json), claimed_at_ms: row.claimed_at_ms, completed_at_ms: row.completed_at_ms,
      },
      audit: this.db.prepare("SELECT action,outcome,request_id,created_at_ms FROM proxy_turn_audit WHERE receipt_id=? ORDER BY created_at_ms,audit_id").all(row.receipt_id),
    };
  }
}
