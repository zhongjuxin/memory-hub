import { LocalStorageBackend } from "../storage/local-backend.js";
import { validateL0Cursor, type L0Cursor, type L0SessionGroup } from "../store/types.js";
import { createHash } from "node:crypto";
import { StorageAdapter } from "../storage/adapter.js";
import type { IStorageBackend, StorageObject, ListObjectsOptions, ListResult, PutObjectOptions } from "../storage/types.js";
import type { DatabaseSync } from "node:sqlite";
import type { IMemoryStore, L0QueryRow, L1QueryFilter, L1ReplacementState, ReplaceL1AtomicInput } from "../store/types.js";
import { currentWorker, stageWorkerWrite, WorkerAuthorizationError } from "./trusted-worker.js";
import { l1StableJson } from "../store/sqlite/memory-store.js";

/** A task-private read-your-writes view. Model tools never receive the live backend. */
class TaskStagingBackend implements IStorageBackend {
  readonly type = "local" as const;
  private overlay = new Map<string, Buffer | null>();
  constructor(private base: IStorageBackend) {}
  private key(key: string): string {
    if (!key || key.startsWith("/") || key.includes("\\") || key.includes("\0") || key.split("/").some(part => !part || part === "." || part === "..")) throw new WorkerAuthorizationError("WORKER_STAGING_PATH_INVALID");
    return key;
  }
  private async preimageHash(key: string, old: StorageObject | null): Promise<string | null> {
    // Later operations chain against staged bytes, never re-read the physical
    // before-image. A withheld physical object contributes only its CAS digest.
    if (!this.overlay.has(key) && this.base instanceof LocalStorageBackend) return this.base.getPublicationPreimageHash(key);
    return old ? createHash("sha256").update(old.content).digest("hex") : null;
  }
  /** Internal digest-only publication capability; never returns withheld bytes. */
  async getPublicationPreimageHash(key: string): Promise<string | null> {
    key = this.key(key); return this.preimageHash(key, await this.getObject(key));
  }
  async putObject(key: string, value: string | Buffer, options?: PutObjectOptions): Promise<void> {
    key = this.key(key); const old=await this.getObject(key); const expectedHash=await this.preimageHash(key,old); const bytes = Buffer.from(value); this.overlay.set(key, bytes);
    await stageWorkerWrite(`storage.put:${key}`, { key, contentBase64: bytes.toString("base64"), options, expectedHash }, () => this.base.putObject(key, bytes, options));
  }
  async appendObject(key: string, value: string | Buffer): Promise<void> {
    key = this.key(key); const bytes = Buffer.from(value); const old = await this.getObject(key); const expectedHash=await this.preimageHash(key,old);
    if (old === null && expectedHash !== null) throw new WorkerAuthorizationError("WORKER_APPEND_WITHHELD");
    this.overlay.set(key, Buffer.concat([old?.content ?? Buffer.alloc(0), bytes]));
    await stageWorkerWrite(`storage.append:${key}`, { key, contentBase64: bytes.toString("base64"), expectedHash }, () => this.base.appendObject(key, bytes));
  }
  async getObject(key: string): Promise<StorageObject | null> {
    key = this.key(key);
    if (this.overlay.has(key)) { const content = this.overlay.get(key); return content === null ? null : { key, content: content!, size: content!.length, lastModified: new Date() }; }
    return this.base.getObject(key);
  }
  async exists(key: string): Promise<boolean> { return (await this.getObject(key)) !== null; }
  async listObjects(prefix: string, options?: ListObjectsOptions): Promise<ListResult> {
    const result = await this.base.listObjects(prefix, options);
    const entries = new Map(result.entries.map(e => [e.key, e]));
    for (const [key, bytes] of this.overlay) if (key.startsWith(prefix)) {
      if (bytes === null) entries.delete(key);
      else entries.set(key, { key, size: bytes.length, lastModified: new Date(), isDirectory: false });
    }
    return { ...result, entries: [...entries.values()] };
  }
  async deleteObject(key: string): Promise<void> {
    key = this.key(key); const old=await this.getObject(key);const expectedHash=await this.preimageHash(key,old);this.overlay.set(key, null);
    await stageWorkerWrite(`storage.delete:${key}`, { key, expectedHash }, () => this.base.deleteObject(key));
  }
  async deleteByPrefix(prefix: string): Promise<number> {
    const result = await this.listObjects(prefix, { recursive: true, maxKeys: 10000 });
    for (const entry of result.entries) if (!entry.isDirectory) await this.deleteObject(entry.key);
    return result.entries.length;
  }
}
export function taskStorage(storage: StorageAdapter): StorageAdapter {
  if (!currentWorker()) return storage;
  // A rowfs backend requires isolation rebinding and same-DB atomic publish;
  // never downgrade it to an unbound row view.
  if (storage.type === "rowfs") throw new WorkerAuthorizationError("WORKER_ROWFS_STAGING_UNSUPPORTED");
  return new StorageAdapter(new TaskStagingBackend(storage.getBackend()));
}
const mutations = new Set(["upsertL1", "replaceL1Atomic", "rollbackL1Replacement", "completeL1Replacement", "deleteL1", "deleteL1Batch", "syncProfiles", "deleteProfiles", "upsertMemoryGenerationRefs", "appendAudit"]);
export function taskStore(store: IMemoryStore): IMemoryStore {
  if (!currentWorker()) return store;
  const runtime = currentWorker()!;
  if ((runtime.task.type === "L1" || runtime.task.type === "flush") && runtime.task.data?.workerKind !== "Skill") {
    const db = (store as IMemoryStore & {getRawDb?:()=>DatabaseSync}).getRawDb?.();
    if (!db) throw new WorkerAuthorizationError("WORKER_SCOPED_SOURCE_QUERY_REQUIRED");
    const scopes = db.prepare(`SELECT DISTINCT task_id,session_key FROM l0_conversations
      WHERE team_id=? AND user_id=? AND agent_id=? AND session_id=?
        AND record_id IN (SELECT value FROM json_each(?))`)
      .all(runtime.context.teamId,runtime.context.actorId,runtime.context.agentId,runtime.context.sessionId,
        JSON.stringify([...runtime.sourceIds])) as Array<{task_id:string;session_key:string}>;
    if (scopes.length !== 1 || typeof scopes[0].task_id !== "string" || !scopes[0].session_key) {
      throw new WorkerAuthorizationError("WORKER_L0_SEALED_SOURCE_SCOPE_AMBIGUOUS");
    }
    const scope = {taskId:scopes[0].task_id,sessionKey:scopes[0].session_key};
    if (runtime.task.data?.taskId !== undefined && runtime.task.data.taskId !== scope.taskId ||
        runtime.task.data?.sessionKey !== undefined && runtime.task.data.sessionKey !== scope.sessionKey) {
      throw new WorkerAuthorizationError("WORKER_L0_SEALED_SOURCE_SCOPE_MISMATCH");
    }
    runtime.l1SourceScope = scope;
  }
  const replacements = new Map<string, L1ReplacementState>();
  const stagedRecords = new Map<string, ReplaceL1AtomicInput["record"] | null>();
  const forbiddenCapabilities = new Set(["getRawDb", "db", "getL1OfflineOperation", "queryL1RecordsForMutation"]);
  return new Proxy(store, { get(target, property) {
    if (forbiddenCapabilities.has(String(property))) {
      throw new WorkerAuthorizationError(`WORKER_GOVERNANCE_CAPABILITY_FORBIDDEN:${String(property)}`);
    }
    const value = Reflect.get(target, property);
    // Optional profile read/sync methods are absent on local stores. Preserve feature detection
    // without exposing any additional private capability or unstaged mutation.
    if ((property === "pullProfiles" || property === "syncProfiles" || property === "deleteProfiles") && value === undefined) return undefined;
    if (typeof value !== "function") {
      if (property === "supportsDeferredEmbedding") return value;
      throw new WorkerAuthorizationError(`WORKER_PRIVATE_CAPABILITY_FORBIDDEN:${String(property)}`);
    }
    if (property === "getL1Replacement") return async (operationId: string) => replacements.get(operationId) ?? target.getL1Replacement?.(operationId) ?? null;
    if (property === "replaceL1Atomic") return async (input: ReplaceL1AtomicInput) => {
      const r = currentWorker()!;
      if (input.filter.teamId !== r.context.teamId || input.filter.userId !== r.context.actorId || input.filter.agentId !== r.context.agentId || input.filter.sessionId !== r.context.sessionId || (typeof r.task.data?.sessionKey === "string" && input.filter.sessionKey !== r.task.data.sessionKey) || (typeof r.task.data?.taskId === "string" && (input.filter.taskId ?? "") !== r.task.data.taskId)) throw new WorkerAuthorizationError("WORKER_REPLACEMENT_SCOPE_MISMATCH");
      if (replacements.has(input.operationId)) throw new WorkerAuthorizationError("WORKER_REPLACEMENT_DUPLICATE");
      const copy = structuredClone(input);
      await stageWorkerWrite("store.replaceL1Atomic", [copy], () => Promise.resolve(target.replaceL1Atomic!(copy)));
      const digest=createHash("sha256").update(l1StableJson({...input,embedding:input.embedding?Buffer.from(input.embedding.buffer,input.embedding.byteOffset,input.embedding.byteLength).toString("base64"):undefined})).digest("hex");
      replacements.set(input.operationId, {status: "APPLIED", digest, recordId: input.record.id});
      stagedRecords.set(input.record.id, copy.record);
      for (const t of input.targets) stagedRecords.set(t.recordId, null);
      return true;
    };
    if (property === "completeL1Replacement" || property === "rollbackL1Replacement") return async (operationId: string) => {
      const state = replacements.get(operationId);
      if (!state) throw new WorkerAuthorizationError("WORKER_REPLACEMENT_OPERATION_NOT_STAGED");
      if (property === "rollbackL1Replacement" && state.status === "COMMITTED") return false;
      if (property === "completeL1Replacement" && state.status === "ROLLED_BACK") return false;
      await stageWorkerWrite(`store.${property}`, [operationId], () => Promise.resolve(value.call(target, operationId)));
      state.status = property === "completeL1Replacement" ? "COMMITTED" : "ROLLED_BACK";
      if (state.status === "ROLLED_BACK") {
        stagedRecords.delete(state.recordId);
        for (const op of currentWorker()!.stage) if (op.label === "store.replaceL1Atomic") {
          const args = op.payload as [ReplaceL1AtomicInput];
          if (args[0].operationId === operationId) for (const t of args[0].targets) stagedRecords.delete(t.recordId);
        }
      }
      return true;
    };
    if(property==="queryL1Records") return async (filter:L1QueryFilter={})=>{
      const ctx=currentWorker()!.context;
      const rows = await target.queryL1Records({...filter,teamId:ctx.teamId,userId:ctx.actorId,agentId:ctx.agentId,sessionId:ctx.sessionId});
      const result = rows.filter(row => !stagedRecords.has(row.record_id));
      for (const record of stagedRecords.values()) if (record && (!filter.recordIds || filter.recordIds.includes(record.id)) && (!filter.sessionKey || record.sessionKey === filter.sessionKey) && (filter.taskId === undefined || record.taskId === filter.taskId)) result.push({record_id:record.id,content:record.content,type:record.type,priority:record.priority,scene_name:record.scene_name,session_key:record.sessionKey,session_id:record.sessionId,team_id:record.teamId!,task_id:record.taskId??"",user_id:record.userId!,agent_id:record.agentId!,version:record.version??0,timestamp_str:record.timestamps[0]??"",timestamp_start:[...record.timestamps].sort()[0]??"",timestamp_end:[...record.timestamps].sort().at(-1)??"",created_time:record.createdAt,updated_time:record.updatedAt,metadata_json:JSON.stringify({...record.metadata,source_message_ids:record.source_message_ids})});
      return result;
    };
    if (property === "queryL0ForL1" || property === "queryL0GroupedBySessionId") return async (
      session: string, after?: number | L0Cursor, limit = 20,
    ) => {
      const r = currentWorker()!;
      if (typeof r.task.data?.sessionKey === "string" && session !== r.task.data.sessionKey) {
        throw new WorkerAuthorizationError("WORKER_L0_SESSION_KEY_MISMATCH");
      }
      if (r.task.data?.taskId !== undefined && typeof r.task.data.taskId !== "string") {
        throw new WorkerAuthorizationError("WORKER_L0_TASK_SCOPE_INVALID");
      }
      if (!Number.isSafeInteger(limit) || limit < 1) throw new WorkerAuthorizationError("WORKER_L0_LIMIT_INVALID");
      const scope = r.l1SourceScope;
      if (!scope || session !== scope.sessionKey) throw new WorkerAuthorizationError("WORKER_L0_SESSION_KEY_MISMATCH");
      const taskId = scope.taskId;
      const db = (target as IMemoryStore & { getRawDb?: () => DatabaseSync }).getRawDb?.();
      if (!db) throw new WorkerAuthorizationError("WORKER_SCOPED_SOURCE_QUERY_REQUIRED");
      if (!r.sourceIds.size) return [];
      const params: Array<string | number> = [
        session, r.context.teamId, taskId, r.context.actorId, r.context.agentId, r.context.sessionId,
        JSON.stringify([...r.sourceIds]),
      ];
      let cursorSql = "";
      if (typeof after === "object") {
        validateL0Cursor(after);
        const iso = new Date(after.recordedAtMs).toISOString();
        cursorSql = " AND (recorded_at > ? OR (recorded_at = ? AND record_id COLLATE BINARY > ?))";
        params.push(iso, iso, after.recordId);
      } else if (after !== undefined) {
        if (!Number.isSafeInteger(after) || after < 0) throw new WorkerAuthorizationError("WORKER_L0_CURSOR_INVALID");
        if (after > 0) { cursorSql = " AND recorded_at > ?"; params.push(new Date(after).toISOString()); }
      }
      params.push(limit);
      // Sealed source membership, ALL isolation dimensions and keyset predicate
      // precede ORDER BY/LIMIT. No global prefix can starve this grant's inputs.
      // json_each avoids a bind-variable explosion for a large sealed source set.
      const rows = db.prepare(`SELECT record_id,session_key,session_id,team_id,task_id,user_id,agent_id,role,message_text,recorded_at,timestamp
        FROM l0_conversations
        WHERE session_key=? AND team_id=? AND task_id=? AND user_id=? AND agent_id=? AND session_id=?
          AND record_id IN (SELECT value FROM json_each(?))${cursorSql}
        ORDER BY recorded_at ASC, record_id COLLATE BINARY ASC LIMIT ?`).all(...params) as unknown as L0QueryRow[];
      if (property === "queryL0ForL1") return rows;
      const group: L0SessionGroup = {
        sessionId: r.context.sessionId, teamId: r.context.teamId, taskId,
        userId: r.context.actorId, agentId: r.context.agentId,
        messages: rows.map(row => ({ id: row.record_id, role: row.role, content: row.message_text,
          timestamp: row.timestamp, recordedAtMs: Date.parse(row.recorded_at) })),
      };
      return rows.length ? [group] : [];
    };
    if (mutations.has(String(property))) return async (...args: unknown[]) => {
      await stageWorkerWrite(`store.${String(property)}`, args, () => value.apply(target, args));
      return true;
    };
    if (/^(upsert|insert|delete|offline|clear|update|create|sync|reindex|restore|replace|rollback|complete)/.test(String(property))) return () => { throw new WorkerAuthorizationError(`WORKER_UNSTAGED_MUTATION:${String(property)}`); };
    return value.bind(target);
  }, getOwnPropertyDescriptor(target, property) {
    if (forbiddenCapabilities.has(String(property))) {
      throw new WorkerAuthorizationError(`WORKER_GOVERNANCE_CAPABILITY_FORBIDDEN:${String(property)}`);
    }
    if (property !== "supportsDeferredEmbedding") {
      throw new WorkerAuthorizationError(`WORKER_PRIVATE_CAPABILITY_FORBIDDEN:${String(property)}`);
    }
    return Reflect.getOwnPropertyDescriptor(target, property);
  } });
}
