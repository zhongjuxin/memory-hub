/**
 * SqliteKnowledgeStore — SQLite/Drizzle implementation of IKnowledgeStore.
 *
 * Responsibilities:
 *   - code-graph / wiki asset CRUD (hard delete; soft-delete markers via deleted_at)
 *   - Multi-tenant isolation (001, phase 5): EVERY read/write is scoped by
 *     `service_id` (first parameter), then `team_id` where applicable. id-only
 *     accessors also filter service_id so a foreign tenant can never read/mutate
 *     another tenant's row (returns null/false → 404).
 *   - Global ID generation (wiki-/cg-) + idempotency: same
 *     (service_id, team_id, repo_url, branch) or (service_id, team_id, name)
 *     duplicate create returns existing.
 *   - Status state machine + restart recovery.
 */

import { eq, and, isNull, desc, sql, inArray, type SQL } from "drizzle-orm";
import { createHash } from 'node:crypto';
import type { StatusCallbackPayload, IngestProgressCallback } from '../callback.js';
import type { CallbackOutboxRecord, VerifiedCallbackEvent } from './types.js';
import type { Db } from "../db/client.js";
import {
  knowledgeCodeGraph,
  knowledgeCallbackOutbox,
  knowledgeWiki,
  knowledgeWikiAudit,
  knowledgeCodeGraphAudit,
  CODE_DATA_VERSION,
  WIKI_DATA_VERSION,
} from "../db/schema.js";
import { genCodeGraphId, genWikiId } from "./ids.js";
import type {
  IKnowledgeStore,
  SyncStatus,
  CodeGraphRow,
  CreateCodeGraphInput,
  CodeGraphStatusPatch,
  CodeGraphMetaPatch,
  WikiRow,
  CreateWikiInput,
  WikiStatusPatch,
  WikiMetaPatch,
  AuditLogInput,
  AuditLogRow,
  CreateResult,
  ListOpts,
  CountOpts,
  SyncedCodeGraphRef,
  SyncedWikiRef,
} from "./types.js";

const ID_RETRY = 5;

function nowIso(): string {
  return new Date().toISOString();
}

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(msg);
}

// ───────────────────────── Store ─────────────────────────

export class SqliteKnowledgeStore implements IKnowledgeStore {
  constructor(private readonly db: Db) {}

  compareAndSetStatus(type: 'wiki' | 'code-graph', serviceId: string, id: string, version: number,
    expectedStatuses: string[], patch: WikiStatusPatch | CodeGraphStatusPatch): boolean {
    const table = type === 'wiki' ? knowledgeWiki : knowledgeCodeGraph;
    const idColumn = type === 'wiki' ? knowledgeWiki.wikiId : knowledgeCodeGraph.codeGraphId;
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    const fields: Record<string, string> = { status: 'status', internal_status: 'internalStatus', sync_error: 'syncError',
      page_count: 'pageCount', last_sync_at: 'lastSyncAt', service_url: 'serviceUrl', summary: 'summary',
      version: 'version', task_grant_id: 'taskGrantId', commit_hash: 'commitHash', stats_json: 'statsJson' };
    for (const [key, value] of Object.entries(patch)) if (value !== undefined && fields[key]) set[fields[key]] = value;
    return this.db.update(table).set(set).where(and(eq(idColumn, id), eq(table.serviceId, serviceId),
      eq(table.version, version), isNull(table.deletedAt), inArray(table.status, expectedStatuses))).run().changes === 1;
  }

  commitBuild(type: 'wiki' | 'code-graph', serviceId: string, id: string, version: number,
    patch: WikiStatusPatch | CodeGraphStatusPatch, callbackUrl?: string, runId?: string, trustedGrantId?: string): boolean {
    if (patch.status !== 'ready' && patch.status !== 'failed') throw new Error('TERMINAL_STATUS_REQUIRED');
    return this.db.transaction(() => {
      if (!this.compareAndSetStatus(type, serviceId, id, version, ['processing'], patch)) return false;
      const row = type === 'wiki' ? this.getWikiById(serviceId, id)! : this.getCodeGraphById(serviceId, id)!;
      trustedGrantId = trustedGrantId ?? row.task_grant_id ?? undefined;
      const payload: StatusCallbackPayload = { knowledge_id: id, service_id: serviceId, team_id: row.team_id,
        version: String(version), type, status: patch.status as 'ready' | 'failed', summary: row.summary,
        sync_error: row.sync_error, timestamp: nowIso(), ...(runId ? { run_id: runId } : {}) };
      const eventId = callbackUrl ? this.enqueueCallback(callbackUrl, payload) : null;
      if (eventId) {
        const snapshot = { ...(trustedGrantId ? { grant_id: trustedGrantId } : {}), ...(type === 'wiki' ? { wiki_id: id, name: 'name' in row ? row.name : '' } : {
          code_graph_id: id, repo_name: 'repo_name' in row ? row.repo_name : '', repo_url: 'repo_url' in row ? row.repo_url : '', branch: 'branch' in row ? row.branch : '' }),
          team_id: row.team_id, version: row.version, status: row.status,
          service_url: row.service_url, owner_user_id: row.owner_user_id, summary: row.summary };
        this.db.update(knowledgeCallbackOutbox).set({ snapshot: JSON.stringify(snapshot) }).where(eq(knowledgeCallbackOutbox.eventId, eventId)).run();
      }
      const audit = { service_id: serviceId, asset_id: id, version, action: patch.status as 'ready' | 'failed',
        user_id: row.user_id, agent_id: row.agent_id, detail: JSON.stringify({ callback_event_id: eventId, status: patch.status }) };
      if (type === 'wiki') this.appendWikiAudit(audit); else this.appendCodeGraphAudit(audit);
      return true;
    }, { behavior: 'immediate' });
  }

  enqueueCallback(targetUrl: string, payload: StatusCallbackPayload | IngestProgressCallback): string {
    const body = JSON.stringify(payload);
    const eventId = createHash('sha256').update(body).digest('hex');
    const progress = 'event' in payload;
    this.db.insert(knowledgeCallbackOutbox).values({ eventId, serviceId: payload.service_id!,
      resourceType: progress ? 'wiki' : payload.type, resourceId: progress ? payload.wiki_id : payload.knowledge_id,
      version: Number(payload.version), targetUrl, body, createdAt: nowIso() }).onConflictDoNothing().run();
    return eventId;
  }

  readCallbackEvent(serviceId: string, eventId: string): VerifiedCallbackEvent | null {
    const record = this.db.select().from(knowledgeCallbackOutbox).where(and(eq(knowledgeCallbackOutbox.eventId, eventId),
      eq(knowledgeCallbackOutbox.serviceId, serviceId))).get();
    if (!record || createHash('sha256').update(record.body).digest('hex') !== eventId) return null;
    try {
      const p = JSON.parse(record.body) as StatusCallbackPayload | IngestProgressCallback;
      const progress = 'event' in p;
      const type = progress ? 'wiki' : p.type;
      const id = progress ? p.wiki_id : p.knowledge_id;
      if (p.service_id !== serviceId || record.resourceId !== id || record.resourceType !== type ||
        String(record.version) !== p.version) return null;
      const status = progress ? 'processing' : p.status;
      if (!p.team_id || !['processing', 'ready', 'failed'].includes(status)) return null;
      const snapshot = record.snapshot ? JSON.parse(record.snapshot) : undefined;
      // Terminal publication requires the transaction-captured snapshot. Legacy
      // manually enqueued callbacks can never publish a fabricated summary.
      if (!progress && !snapshot) return null;
      return { type, knowledge_id: id, team_id: p.team_id, version: p.version!,
        status: progress ? 'processing' : p.status, ...(snapshot ? { snapshot } : {}) };
    } catch { return null; }
  }

  verifyEventScope(serviceId: string, eventId: string): VerifiedCallbackEvent | null {
    const proof = this.readCallbackEvent(serviceId, eventId);
    if (!proof) return null;
    const row = proof.type === 'wiki' ? this.getWikiById(serviceId, proof.knowledge_id) : this.getCodeGraphById(serviceId, proof.knowledge_id);
    if (!row || row.deleted_at || row.team_id !== proof.team_id || String(row.version) !== proof.version || row.status !== proof.status) return null;
    return proof;
  }

  getDeliveredReadyEvent(serviceId: string, wikiId: string, version: string): { eventId: string; event: VerifiedCallbackEvent } | undefined {
    if (!/^(0|[1-9]\d{0,14})$/.test(version)) return;
    const row = this.getWikiById(serviceId, wikiId);
    if (!row || row.deleted_at || row.status !== 'ready' || String(row.version) !== version || !row.task_grant_id) return;
    const records = this.db.select().from(knowledgeCallbackOutbox).where(and(
      eq(knowledgeCallbackOutbox.serviceId, serviceId), eq(knowledgeCallbackOutbox.resourceType, 'wiki'),
      eq(knowledgeCallbackOutbox.resourceId, wikiId), eq(knowledgeCallbackOutbox.version, Number(version)),
      eq(knowledgeCallbackOutbox.state, 'delivered'),
    )).orderBy(desc(knowledgeCallbackOutbox.createdAt), desc(knowledgeCallbackOutbox.eventId)).all();
    for (const record of records) {
      if (!record.deliveredAt || record.leaseToken || record.leaseUntil > 0) continue;
      const event = this.verifyEventScope(serviceId, record.eventId);
      const snapshot = event?.snapshot;
      if (!event || event.type !== 'wiki' || event.status !== 'ready' || event.knowledge_id !== wikiId ||
          event.team_id !== row.team_id || event.version !== version || !snapshot ||
          snapshot.wiki_id !== wikiId || snapshot.team_id !== row.team_id || String(snapshot.version) !== version ||
          snapshot.status !== 'ready' || snapshot.grant_id !== row.task_grant_id ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(snapshot.grant_id)) continue;
      return { eventId: record.eventId, event };
    }
    return;
  }

  callbackOutboxStats(): Record<string, number> {
    const result: Record<string, number> = { pending: 0, waiting_approval: 0, delivered: 0, rejected: 0 };
    for (const row of this.db.select({ state: knowledgeCallbackOutbox.state, total: sql<number>`count(*)` })
      .from(knowledgeCallbackOutbox).groupBy(knowledgeCallbackOutbox.state).all()) result[row.state] = row.total;
    return result;
  }

  /** Resumes the same immutable event after authorized approval; never a worker retry. */
  resumeApprovalCallbacks(serviceId: string, resourceId: string): number {
    const table = knowledgeCallbackOutbox;
    return this.db.update(table).set({ state: 'pending', nextAttemptAt: 0 }).where(and(eq(table.serviceId, serviceId),
      eq(table.resourceId, resourceId), eq(table.state, 'waiting_approval'))).run().changes;
  }

  claimCallbacks(now: number, leaseToken: string, limit = 20): CallbackOutboxRecord[] {
    return this.db.transaction(() => {
      const eligible = sql`state IN ('pending','waiting_approval') AND next_attempt_at <= ${now} AND lease_until <= ${now}`;
      const rows = this.db.select().from(knowledgeCallbackOutbox).where(eligible).limit(limit).all();
      for (const row of rows) this.db.update(knowledgeCallbackOutbox).set({ leaseToken, leaseUntil: now + 30000,
        attempts: row.attempts + 1 }).where(eq(knowledgeCallbackOutbox.eventId, row.eventId)).run();
      return rows.map((r) => ({ ...r, leaseToken, leaseUntil: now + 30000, attempts: r.attempts + 1 }));
    }, { behavior: 'immediate' });
  }

  settleCallback(eventId: string, leaseToken: string, state: 'delivered' | 'pending' | 'rejected' | 'waiting_approval', error?: string): void {
    const table = knowledgeCallbackOutbox;
    const row = this.db.select({ attempts: table.attempts }).from(table).where(eq(table.eventId, eventId)).get();
    const backoff = state === 'waiting_approval' ? 60000 : Math.min(300000, 1000 * 2 ** Math.min(row?.attempts ?? 0, 8));
    this.db.update(table).set({ state, leaseToken: null, leaseUntil: 0,
      nextAttemptAt: Date.now() + backoff, lastError: error?.slice(0, 100) ?? null,
      deliveredAt: state === 'delivered' ? nowIso() : null }).where(and(eq(table.eventId, eventId), eq(table.leaseToken, leaseToken))).run();
  }

  // ═══════════════════════ Code-Graph ═══════════════════════

  /**
   * Idempotent create: hit (service_id, team_id, repo_url, branch) returns existing
   * (existed=true); otherwise generate cg- id and insert (PK conflict auto-retry).
   */
  createCodeGraph(input: CreateCodeGraphInput): CreateResult<CodeGraphRow> {
    const existing = this.db
      .select()
      .from(knowledgeCodeGraph)
      .where(
        and(
          eq(knowledgeCodeGraph.serviceId, input.service_id),
          eq(knowledgeCodeGraph.teamId, input.team_id),
          eq(knowledgeCodeGraph.repoUrl, input.repo_url),
          eq(knowledgeCodeGraph.branch, input.branch),
          isNull(knowledgeCodeGraph.deletedAt),
        ),
      )
      .get();
    if (existing) return { row: this.mapCgRow(existing), existed: true };

    const ts = nowIso();
    for (let attempt = 0; attempt < ID_RETRY; attempt++) {
      const id = genCodeGraphId();
      try {
        this.db
          .insert(knowledgeCodeGraph)
          .values({
            codeGraphId: id,
            serviceId: input.service_id,
            teamId: input.team_id,
            repoName: input.repo_name ?? "",
            repoUrl: input.repo_url,
            branch: input.branch,
            ownerUserId: input.owner_user_id ?? null,
            userId: input.user_id ?? null,
            agentId: input.agent_id ?? null,
            taskId: input.task_id ?? null,
            visibility: input.visibility ?? "team",
            status: "draft",
            serviceUrl: input.service_url ?? null,
            version: CODE_DATA_VERSION,
            createdAt: ts,
            updatedAt: ts,
          })
          .run();

        const row = this.db
          .select()
          .from(knowledgeCodeGraph)
          .where(eq(knowledgeCodeGraph.codeGraphId, id))
          .get();
        return { row: this.mapCgRow(row!), existed: false };
      } catch (err) {
        // PK conflict → retry with new id; unique(memory,team,repo,branch) conflict → race, return existing
        const raced = this.db
          .select()
          .from(knowledgeCodeGraph)
          .where(
            and(
              eq(knowledgeCodeGraph.serviceId, input.service_id),
              eq(knowledgeCodeGraph.teamId, input.team_id),
              eq(knowledgeCodeGraph.repoUrl, input.repo_url),
              eq(knowledgeCodeGraph.branch, input.branch),
              isNull(knowledgeCodeGraph.deletedAt),
            ),
          )
          .get();
        if (raced) return { row: this.mapCgRow(raced), existed: true };
        if (!isUniqueViolation(err) || attempt === ID_RETRY - 1) throw err;
      }
    }
    throw new Error("createCodeGraph: failed to allocate unique id");
  }

  getCodeGraph(serviceId: string, teamId: string, codeGraphId: string): CodeGraphRow | null {
    const row = this.db
      .select()
      .from(knowledgeCodeGraph)
      .where(
        and(
          eq(knowledgeCodeGraph.codeGraphId, codeGraphId),
          eq(knowledgeCodeGraph.serviceId, serviceId),
          eq(knowledgeCodeGraph.teamId, teamId),
        ),
      )
      .get();
    return row ? this.mapCgRow(row) : null;
  }

  /** id-only accessor — STILL scoped by service_id (cross-Memory leak guard, 001 §2.4). */
  getCodeGraphById(serviceId: string, codeGraphId: string): CodeGraphRow | null {
    const row = this.db
      .select()
      .from(knowledgeCodeGraph)
      .where(
        and(
          eq(knowledgeCodeGraph.codeGraphId, codeGraphId),
          eq(knowledgeCodeGraph.serviceId, serviceId),
        ),
      )
      .get();
    return row ? this.mapCgRow(row) : null;
  }

  listCodeGraphs(serviceId: string, teamId: string, opts?: ListOpts): CodeGraphRow[] {
    const conditions: SQL[] = [
      eq(knowledgeCodeGraph.serviceId, serviceId),
      eq(knowledgeCodeGraph.teamId, teamId),
    ];
    if (opts?.syncStatus) {
      conditions.push(eq(knowledgeCodeGraph.status, opts.syncStatus));
    }
    const rows = this.db
      .select()
      .from(knowledgeCodeGraph)
      .where(and(...conditions))
      .orderBy(desc(knowledgeCodeGraph.updatedAt))
      .limit(opts?.limit ?? 20)
      .offset(opts?.offset ?? 0)
      .all();
    return rows.map((r) => this.mapCgRow(r));
  }

  countCodeGraphs(serviceId: string, teamId: string, opts?: CountOpts): number {
    const conditions: SQL[] = [
      eq(knowledgeCodeGraph.serviceId, serviceId),
      eq(knowledgeCodeGraph.teamId, teamId),
    ];
    if (opts?.syncStatus) {
      conditions.push(eq(knowledgeCodeGraph.status, opts.syncStatus));
    }
    const result = this.db
      .select({ total: sql<number>`count(*)` })
      .from(knowledgeCodeGraph)
      .where(and(...conditions))
      .get();
    return result?.total ?? 0;
  }

  /** id-only mutation — scoped by service_id so a foreign tenant cannot mutate. */
  updateCodeGraphStatus(serviceId: string, codeGraphId: string, patch: CodeGraphStatusPatch): void {
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.internal_status !== undefined) set.internalStatus = patch.internal_status;
    if (patch.sync_error !== undefined) set.syncError = patch.sync_error;
    if (patch.commit_hash !== undefined) set.commitHash = patch.commit_hash;
    if (patch.stats_json !== undefined) set.statsJson = patch.stats_json;
    if (patch.last_sync_at !== undefined) set.lastSyncAt = patch.last_sync_at;
    if (patch.service_url !== undefined) set.serviceUrl = patch.service_url;
    if (patch.summary !== undefined) set.summary = patch.summary;
    if (patch.version !== undefined) set.version = patch.version;

    this.db
      .update(knowledgeCodeGraph)
      .set(set)
      .where(
        and(
          eq(knowledgeCodeGraph.codeGraphId, codeGraphId),
          eq(knowledgeCodeGraph.serviceId, serviceId),
        ),
      )
      .run();
  }

  /** Hard delete; memory/team mismatch returns false. */
  deleteCodeGraph(serviceId: string, teamId: string, codeGraphId: string): boolean {
    const result = this.db
      .delete(knowledgeCodeGraph)
      .where(
        and(
          eq(knowledgeCodeGraph.codeGraphId, codeGraphId),
          eq(knowledgeCodeGraph.serviceId, serviceId),
          eq(knowledgeCodeGraph.teamId, teamId),
        ),
      )
      .run();
    return result.changes > 0;
  }

  /** Update code-graph metadata (repo_name, summary). memory mismatch → null. */
  updateCodeGraphMeta(serviceId: string, codeGraphId: string, patch: CodeGraphMetaPatch): CodeGraphRow | null {
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.repo_name !== undefined) set.repoName = patch.repo_name;
    if (patch.summary !== undefined) set.summary = patch.summary;
    this.db
      .update(knowledgeCodeGraph)
      .set(set)
      .where(
        and(
          eq(knowledgeCodeGraph.codeGraphId, codeGraphId),
          eq(knowledgeCodeGraph.serviceId, serviceId),
        ),
      )
      .run();
    return this.getCodeGraphById(serviceId, codeGraphId);
  }

  // ═══════════════════════ Wiki ═══════════════════════

  createWiki(input: CreateWikiInput): CreateResult<WikiRow> {
    const existing = this.db
      .select()
      .from(knowledgeWiki)
      .where(
        and(
          eq(knowledgeWiki.serviceId, input.service_id),
          eq(knowledgeWiki.teamId, input.team_id),
          eq(knowledgeWiki.name, input.name),
          isNull(knowledgeWiki.deletedAt),
        ),
      )
      .get();
    if (existing) return { row: this.mapWikiRow(existing), existed: true };

    const ts = nowIso();
    for (let attempt = 0; attempt < ID_RETRY; attempt++) {
      const id = genWikiId();
      try {
        this.db
          .insert(knowledgeWiki)
          .values({
            wikiId: id,
            serviceId: input.service_id,
            teamId: input.team_id,
            name: input.name,
            sourceType: input.source_type ?? null,
            sourceUrl: input.source_url ?? null,
            ownerUserId: input.owner_user_id ?? null,
            userId: input.user_id ?? null,
            agentId: input.agent_id ?? null,
            taskId: input.task_id ?? null,
            visibility: input.visibility ?? "team",
            status: "draft",
            serviceUrl: input.service_url ?? null,
            version: WIKI_DATA_VERSION,
            createdAt: ts,
            updatedAt: ts,
          })
          .run();

        const row = this.db
          .select()
          .from(knowledgeWiki)
          .where(eq(knowledgeWiki.wikiId, id))
          .get();
        return { row: this.mapWikiRow(row!), existed: false };
      } catch (err) {
        const raced = this.db
          .select()
          .from(knowledgeWiki)
          .where(
            and(
              eq(knowledgeWiki.serviceId, input.service_id),
              eq(knowledgeWiki.teamId, input.team_id),
              eq(knowledgeWiki.name, input.name),
              isNull(knowledgeWiki.deletedAt),
            ),
          )
          .get();
        if (raced) return { row: this.mapWikiRow(raced), existed: true };
        if (!isUniqueViolation(err) || attempt === ID_RETRY - 1) throw err;
      }
    }
    throw new Error("createWiki: failed to allocate unique id");
  }

  getWiki(serviceId: string, teamId: string, wikiId: string): WikiRow | null {
    const row = this.db
      .select()
      .from(knowledgeWiki)
      .where(
        and(
          eq(knowledgeWiki.wikiId, wikiId),
          eq(knowledgeWiki.serviceId, serviceId),
          eq(knowledgeWiki.teamId, teamId),
        ),
      )
      .get();
    return row ? this.mapWikiRow(row) : null;
  }

  /** id-only accessor — STILL scoped by service_id (cross-Memory leak guard, 001 §2.4). */
  getWikiById(serviceId: string, wikiId: string): WikiRow | null {
    const row = this.db
      .select()
      .from(knowledgeWiki)
      .where(
        and(
          eq(knowledgeWiki.wikiId, wikiId),
          eq(knowledgeWiki.serviceId, serviceId),
        ),
      )
      .get();
    return row ? this.mapWikiRow(row) : null;
  }

  listWikis(serviceId: string, teamId: string, opts?: ListOpts): WikiRow[] {
    const conditions: SQL[] = [
      eq(knowledgeWiki.serviceId, serviceId),
      eq(knowledgeWiki.teamId, teamId),
    ];
    if (opts?.syncStatus) {
      conditions.push(eq(knowledgeWiki.status, opts.syncStatus));
    }
    const rows = this.db
      .select()
      .from(knowledgeWiki)
      .where(and(...conditions))
      .orderBy(desc(knowledgeWiki.updatedAt))
      .limit(opts?.limit ?? 20)
      .offset(opts?.offset ?? 0)
      .all();
    return rows.map((r) => this.mapWikiRow(r));
  }

  countWikis(serviceId: string, teamId: string, opts?: CountOpts): number {
    const conditions: SQL[] = [
      eq(knowledgeWiki.serviceId, serviceId),
      eq(knowledgeWiki.teamId, teamId),
    ];
    if (opts?.syncStatus) {
      conditions.push(eq(knowledgeWiki.status, opts.syncStatus));
    }
    const result = this.db
      .select({ total: sql<number>`count(*)` })
      .from(knowledgeWiki)
      .where(and(...conditions))
      .get();
    return result?.total ?? 0;
  }

  /** id-only mutation — scoped by service_id so a foreign tenant cannot mutate. */
  updateWikiStatus(serviceId: string, wikiId: string, patch: WikiStatusPatch): void {
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.internal_status !== undefined) set.internalStatus = patch.internal_status;
    if (patch.sync_error !== undefined) set.syncError = patch.sync_error;
    if (patch.page_count !== undefined) set.pageCount = patch.page_count;
    if (patch.last_sync_at !== undefined) set.lastSyncAt = patch.last_sync_at;
    if (patch.service_url !== undefined) set.serviceUrl = patch.service_url;
    if (patch.summary !== undefined) set.summary = patch.summary;
    if (patch.version !== undefined) set.version = patch.version;

    this.db
      .update(knowledgeWiki)
      .set(set)
      .where(
        and(
          eq(knowledgeWiki.wikiId, wikiId),
          eq(knowledgeWiki.serviceId, serviceId),
        ),
      )
      .run();
  }

  deleteWiki(serviceId: string, teamId: string, wikiId: string): boolean {
    const result = this.db
      .delete(knowledgeWiki)
      .where(
        and(
          eq(knowledgeWiki.wikiId, wikiId),
          eq(knowledgeWiki.serviceId, serviceId),
          eq(knowledgeWiki.teamId, teamId),
        ),
      )
      .run();
    return result.changes > 0;
  }

  /** Update wiki metadata (name, summary). memory mismatch → null. */
  updateWikiMeta(serviceId: string, wikiId: string, patch: WikiMetaPatch): WikiRow | null {
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.summary !== undefined) set.summary = patch.summary;
    this.db
      .update(knowledgeWiki)
      .set(set)
      .where(
        and(
          eq(knowledgeWiki.wikiId, wikiId),
          eq(knowledgeWiki.serviceId, serviceId),
        ),
      )
      .run();
    return this.getWikiById(serviceId, wikiId);
  }

  // ═══════════════════════ Audit ═══════════════════════

  appendWikiAudit(input: AuditLogInput): void {
    this.db
      .insert(knowledgeWikiAudit)
      .values({
        wikiId: input.asset_id,
        serviceId: input.service_id ?? null,
        version: input.version,
        action: input.action,
        userId: input.user_id ?? null,
        agentId: input.agent_id ?? null,
        detail: input.detail ?? null,
        createdAt: nowIso(),
      })
      .run();
  }

  appendCodeGraphAudit(input: AuditLogInput): void {
    this.db
      .insert(knowledgeCodeGraphAudit)
      .values({
        codeGraphId: input.asset_id,
        serviceId: input.service_id ?? null,
        version: input.version,
        action: input.action,
        userId: input.user_id ?? null,
        agentId: input.agent_id ?? null,
        detail: input.detail ?? null,
        createdAt: nowIso(),
      })
      .run();
  }

  listWikiAudit(serviceId: string, wikiId: string, limit = 20, offset = 0): AuditLogRow[] {
    const rows = this.db
      .select()
      .from(knowledgeWikiAudit)
      .where(
        and(
          eq(knowledgeWikiAudit.wikiId, wikiId),
          eq(knowledgeWikiAudit.serviceId, serviceId),
        ),
      )
      .orderBy(desc(knowledgeWikiAudit.version), desc(knowledgeWikiAudit.id))
      .limit(limit)
      .offset(offset)
      .all();
    return rows.map((r) => ({
      id: r.id,
      service_id: r.serviceId ?? null,
      asset_id: r.wikiId,
      version: r.version,
      action: r.action as AuditLogRow["action"],
      user_id: r.userId,
      agent_id: r.agentId,
      detail: r.detail,
      created_at: r.createdAt,
    }));
  }

  listCodeGraphAudit(serviceId: string, codeGraphId: string, limit = 20, offset = 0): AuditLogRow[] {
    const rows = this.db
      .select()
      .from(knowledgeCodeGraphAudit)
      .where(
        and(
          eq(knowledgeCodeGraphAudit.codeGraphId, codeGraphId),
          eq(knowledgeCodeGraphAudit.serviceId, serviceId),
        ),
      )
      .orderBy(desc(knowledgeCodeGraphAudit.version), desc(knowledgeCodeGraphAudit.id))
      .limit(limit)
      .offset(offset)
      .all();
    return rows.map((r) => ({
      id: r.id,
      service_id: r.serviceId ?? null,
      asset_id: r.codeGraphId,
      version: r.version,
      action: r.action as AuditLogRow["action"],
      user_id: r.userId,
      agent_id: r.agentId,
      detail: r.detail,
      created_at: r.createdAt,
    }));
  }

  // ═══════════════════════ Restart Recovery ═══════════════════════

  /**
   * Sweep all non-terminal (pending/processing) assets to failed, across all tenants.
   * After restart, in-memory SerialQueue tasks are lost; this makes them visible to control plane.
   * @returns total affected rows (code + wiki combined).
   */
  markInterruptedAsFailed(reason = "interrupted by restart; result isolated; model not replayed", callbackUrl?: string): number {
    return this.db.transaction(() => {
      let affected = 0;
      for (const type of ['wiki', 'code-graph'] as const) {
        const table = type === 'wiki' ? knowledgeWiki : knowledgeCodeGraph;
        const rows = this.db.select().from(table).where(inArray(table.status, ['pending','processing'])).all();
        for (const raw of rows) {
          const id = 'wikiId' in raw ? raw.wikiId : raw.codeGraphId;
          if (raw.status === 'pending') this.compareAndSetStatus(type, raw.serviceId, id, raw.version, ['pending'], { status: 'processing' });
          if (this.commitBuild(type, raw.serviceId, id, raw.version,
            { status: 'failed', internal_status: null, sync_error: reason }, callbackUrl)) affected++;
        }
      }
      return affected;
    }, { behavior: 'immediate' });
  }

  /** All ready code-graphs (with service_id) so module.ts can rebuild per-tenant dirs. */
  listSyncedCodeGraphs(): SyncedCodeGraphRef[] {
    return this.db
      .select({
        code_graph_id: knowledgeCodeGraph.codeGraphId,
        service_id: knowledgeCodeGraph.serviceId,
        team_id: knowledgeCodeGraph.teamId,
      })
      .from(knowledgeCodeGraph)
      .where(
        and(
          eq(knowledgeCodeGraph.status, "ready"),
          isNull(knowledgeCodeGraph.deletedAt),
        ),
      )
      .all();
  }

  listSyncedWikis(): SyncedWikiRef[] {
    return this.db
      .select({
        wiki_id: knowledgeWiki.wikiId,
        service_id: knowledgeWiki.serviceId,
        team_id: knowledgeWiki.teamId,
      })
      .from(knowledgeWiki)
      .where(
        and(eq(knowledgeWiki.status, "ready"), isNull(knowledgeWiki.deletedAt)),
      )
      .all();
  }

  // ═══════════════════════ Mappers ═══════════════════════

  private mapCgRow(r: typeof knowledgeCodeGraph.$inferSelect): CodeGraphRow {
    return {
      code_graph_id: r.codeGraphId,
      service_id: r.serviceId,
      team_id: r.teamId,
      repo_name: r.repoName,
      repo_url: r.repoUrl,
      branch: r.branch,
      commit_hash: r.commitHash,
      owner_user_id: r.ownerUserId,
      user_id: r.userId,
      agent_id: r.agentId,
      task_id: r.taskId,
      visibility: r.visibility,
      status: r.status as SyncStatus,
      internal_status: r.internalStatus,
      sync_error: r.syncError,
      stats_json: r.statsJson,
      service_url: r.serviceUrl ?? null,
      summary: r.summary ?? null,
      version: r.version,
      task_grant_id: r.taskGrantId,
      last_sync_at: r.lastSyncAt,
      created_at: r.createdAt,
      updated_at: r.updatedAt,
      deleted_at: r.deletedAt ?? null,
    };
  }

  private mapWikiRow(r: typeof knowledgeWiki.$inferSelect): WikiRow {
    return {
      wiki_id: r.wikiId,
      service_id: r.serviceId,
      team_id: r.teamId,
      name: r.name,
      source_type: r.sourceType,
      source_url: r.sourceUrl,
      owner_user_id: r.ownerUserId,
      user_id: r.userId,
      agent_id: r.agentId,
      task_id: r.taskId,
      visibility: r.visibility,
      status: r.status as SyncStatus,
      internal_status: r.internalStatus,
      sync_error: r.syncError,
      page_count: r.pageCount,
      service_url: r.serviceUrl ?? null,
      summary: r.summary ?? null,
      version: r.version,
      task_grant_id: r.taskGrantId,
      last_sync_at: r.lastSyncAt,
      created_at: r.createdAt,
      updated_at: r.updatedAt,
      deleted_at: r.deletedAt ?? null,
    };
  }
}
