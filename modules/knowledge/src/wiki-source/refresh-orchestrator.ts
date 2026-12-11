/** KP-24: explicit opt-in refresh -> raw -> safe withdrawal -> separately authorized ingest.
 * This module does not register routes or mutate scheduler/Core policy. One Knowledge writer.
 * Provider adapters are server-owned: legacy listPages alone is NOT proof of completeness.
 * Local journals, Wiki SQLite and remote Core are NOT a distributed atomic transaction.
 */
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { WikiService } from "../store/wiki-service.js";
import type { WikiSourceManager } from "../engines/wiki/manager.js";
import type { VerifiedCallbackEvent } from "../store/types.js";
import type { WikiSourceRegistry } from "./registry.js";
import { blockedImports } from "../document-import/commit.js";
import type { AutoSyncAuthorization, AutoSyncPreflight, AutoSyncExecutionLimits } from "../store/auto-sync-plans.js";
import type { WikiImporter } from "../store/auto-sync-scheduler.js";
import type { SourceCredential } from "../source-auth/types.js";
import type { RemotePageContent, RemotePageRef, ResolvedRoot, SourceContext, WikiSourceProvider } from "./types.js";
import { registerKnowledgeRefreshGuard } from "../worker/trusted-task-runtime.js";
import { ProvenanceError, assertProjectReadable, assertSourceReadable, sourceRevision } from "../engines/wiki/provenance.js";

export const REFRESH_REVISION = "refresh-orchestrator/1";
export const REFRESH_LIMITS = Object.freeze({ sources: 100, enumerationPages: 20, sourceBytes: 512 * 1024,
  totalBytes: 5 * 1024 * 1024, metadataBytes: 128 * 1024, batchFiles: 10, batchBytes: 1024 * 1024,
  operationMs: 120000, callMs: 15000, pollMs: 50 });
export class RefreshError extends Error {
  constructor(readonly code: string) { super(code); this.name = "RefreshError"; }
}
function ensure(value: unknown, code: string): asserts value { if (!value) throw new RefreshError(code); }
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function safeId(value: string): boolean { return /^[A-Za-z0-9_-]{1,200}$/.test(value); }
function validText(value: string): boolean {
  return typeof value === "string" && !value.includes("\0") && Buffer.from(value, "utf8").toString("utf8") === value;
}
export interface RefreshScope {
  serviceId: string; teamId: string; wikiId: string; providerId: string; sourceUrl: string;
  operationId: string; planId: string; rawGrantId: string; actorId: string; rawSourceVersion: string;
}
export interface VerifiedRefreshGrant {
  grantId: string; actorId: string; instanceId: string; teamId: string; assetId: string; operationId: string;
  sourceVersion: string; source: "knowledge"; epoch: number; authEpoch: number; actions: string[];
  planId?: string; schedulerAction?: string;
  expectedAssetVersion?: number; executionLimits?: AutoSyncExecutionLimits;
}
export interface RefreshCallContext {
  scope: Readonly<RefreshScope>; credential: Readonly<Pick<SourceCredential, "secret" | "username">>;
  signal: AbortSignal; deadline: number; assertCurrent(): Promise<void>;
}
/** Explicit complete requires trusted provider evidence for the selected authorized view.
 * Local traversal/digests and Core auth epochs do not prove upstream exhaustion/ACL stability.
 * Cursor and completeness come only from this trusted provider adapter, never an HTTP request body.
 */
export interface RefreshEnumerationPage {
  scopeKey: string; snapshot: string; entries: RemotePageRef[]; complete: boolean;
  nextCursor?: string; partialReason?: string;
}
export interface RefreshSource {
  externalId: string; markdown: string; version?: string; fidelity: "lossless" | "lossy";
}
export interface RefreshProvider {
  readonly id: string;
  enumerate(ctx: RefreshCallContext, cursor?: string): Promise<RefreshEnumerationPage>;
  fetch(ctx: RefreshCallContext, ref: RemotePageRef, snapshot: string): Promise<RefreshSource>;
}
export const refreshScopeKey = (scope: Pick<RefreshScope, "serviceId" | "teamId" | "wikiId" | "providerId" | "sourceUrl">): string =>
  hash(JSON.stringify([scope.serviceId, scope.teamId, scope.wikiId, scope.providerId, scope.sourceUrl]));
export interface RefreshIngestRequest {
  runId: string; scope: Readonly<RefreshScope>; sourceVersion: string; operationId: string; signal: AbortSignal;
}
export interface RefreshIngestAuthorization {
  grantId: string;
  /** A real Core grant/create result supplied via authenticated original user-key context,
   * or a future explicitly approved ingest-purpose scheduler authority. No locally minted grant. */
  verify(signal: AbortSignal): Promise<VerifiedRefreshGrant>;
}
export interface RefreshReadyReceipt {
  sourceVersion: string; indexed: true; callback: { eventId: string; sourceVersion: string; state: "acknowledged" };
}
export interface RefreshIngestAdapter {
  /** Missing authority is explicit stale; raw_refresh is never accepted here. */
  authorize(request: RefreshIngestRequest): Promise<RefreshIngestAuthorization | undefined>;
  enqueue(request: RefreshIngestRequest & { grant: RefreshIngestAuthorization; assertCurrent(): Promise<void> }): Promise<{ sourceVersion: string }>;
  /** Must report real derived-index + durable ready callback receipt, not merely queue admission. */
  observe(request: RefreshIngestRequest): Promise<RefreshReadyReceipt | undefined>;
}
export type RefreshWikiService = Pick<WikiService, "getById" | "dirFor" | "rawWriteMany" | "rawRead" | "rawLs" | "rawRm" | "ingest">;
export interface RefreshSourceRecord {
  externalId: string; filename: string; sha256: string; bytes: number; remoteVersion?: string;
  wikiVersion: number; snapshot: string;
}
export type RefreshRunState = "RUNNING" | "WAITING" | "FRESH" | "STALE" | "UNKNOWN";
export interface RefreshResult {
  runId: string; operationId: string; state: RefreshRunState; reason?: string; imported: number; withdrawn: number;
  sourceVersion?: string; snapshot?: string; callbackEventId?: string;
}
interface StoredRun extends RefreshResult {
  fingerprint: string; scope: RefreshScope; epoch: number; authEpoch: number; expectedWikiVersion: number;
  deadline: number; sources: RefreshSourceRecord[]; mutations: boolean; dispatched: boolean;
}
export interface RefreshOrchestratorDeps {
  dataRoot: string; wikiService: RefreshWikiService;
  provider(providerId: string): RefreshProvider | undefined;
  verifyRaw(authorization: AutoSyncAuthorization, signal: AbortSignal): Promise<VerifiedRefreshGrant>;
  ingest?: RefreshIngestAdapter;
  /** Exact existing wikiMgr.sync(wikiId) call: must finish pending withdrawal + derived SQLite.
   * Absent sync is a pre-mutation stale gate, never a fake tombstone receipt. */
  syncIndex?: (wikiId: string) => void;
  /** Optional read/worker gate for already unresolved imports/other mutations. */
  assertAssetAvailable?: (scope: Readonly<RefreshScope>) => void;
}
export interface RefreshRunInput {
  serviceId: string; teamId: string; wikiId: string;
  credential: Readonly<Pick<SourceCredential, "secret" | "username">>;
  authorization?: AutoSyncAuthorization; signal?: AbortSignal; deadlineMs?: number; onExternalDispatch?: () => void;
  /** Internal scheduler entry ONLY: inspection authorizes source operations, not models.
   * Actual grant is issued once after local raw staging computes the final generation. */
  sourcePreflight?: AutoSyncPreflight;
  issueIngest?: (sourceVersion: string) => Promise<AutoSyncAuthorization>;
}

/** Separate durable DB, no credentials. Existing operation UNKNOWN is NEVER dispatched again.
 * Completed enumeration, source hashes/versions and withdrawal evidence survive process restart.
 */
export class RefreshOrchestrator {
  private readonly db: Database.Database;
  private readonly active = new Map<string, AbortController>();
  private closed = false;
  constructor(private readonly deps: RefreshOrchestratorDeps) {
    ensure(deps.dataRoot.length > 0, "REFRESH_ROOT_REQUIRED"); mkdirSync(deps.dataRoot, { recursive: true, mode: 0o700 });
    const path = join(deps.dataRoot, "refresh-orchestrator.sqlite"); this.db = new Database(path); chmodSync(path, 0o600);
    this.db.pragma("journal_mode = WAL"); this.db.pragma("synchronous = FULL"); this.db.pragma("busy_timeout = 3000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS refresh_runs (
      operation_key TEXT PRIMARY KEY, asset_key TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
      json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS refresh_steps (
      run_id TEXT NOT NULL, step_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, request_hash TEXT NOT NULL,
      receipt_json TEXT, PRIMARY KEY(run_id,step_id));
      CREATE TABLE IF NOT EXISTS refresh_catalog (
      scope_key TEXT PRIMARY KEY, snapshot TEXT NOT NULL, records_json TEXT NOT NULL, source_version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS refresh_staged_sources (
      run_id TEXT NOT NULL, filename TEXT NOT NULL, sha256 TEXT NOT NULL, metadata_json TEXT NOT NULL,
      content TEXT NOT NULL, PRIMARY KEY(run_id,filename));
      CREATE TABLE IF NOT EXISTS refresh_events (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL);`);
    const interrupted = this.db.prepare("SELECT json FROM refresh_runs WHERE state IN ('RUNNING','WAITING')").all() as Array<{ json: string }>;
    for (const { json } of interrupted) { const run = JSON.parse(json) as StoredRun; run.state = "UNKNOWN";
      run.reason = "PROCESS_RESTART_NO_AUTOMATIC_REPLAY"; this.save(run); }
  }
  private assetKey(scope: Pick<RefreshScope, "serviceId" | "teamId" | "wikiId">): string {
    return hash(JSON.stringify([scope.serviceId, scope.teamId, scope.wikiId]));
  }
  private key(scope: RefreshScope): string { return hash(JSON.stringify([scope.serviceId, scope.wikiId, scope.operationId])); }
  private save(run: StoredRun): void {
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO refresh_runs(operation_key,asset_key,run_id,state,json,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(operation_key) DO UPDATE SET state=excluded.state,json=excluded.json,updated_at=excluded.updated_at`)
        .run(this.key(run.scope), this.assetKey(run.scope), run.runId, run.state, JSON.stringify(run), Date.now());
      this.db.prepare("INSERT INTO refresh_events(run_id,state,reason,at) VALUES(?,?,?,?)").run(run.runId, run.state, run.reason ?? null, Date.now());
    }).immediate();
  }
  getResult(runId: string): RefreshResult | undefined {
    const row = this.db.prepare("SELECT json FROM refresh_runs WHERE run_id=?").get(runId) as { json: string } | undefined;
    if (!row) return; return this.result(JSON.parse(row.json) as StoredRun);
  }
  private result(run: StoredRun): RefreshResult {
    return { runId: run.runId, operationId: run.operationId, state: run.state, reason: run.reason,
      imported: run.imported, withdrawn: run.withdrawn, sourceVersion: run.sourceVersion, snapshot: run.snapshot,
      callbackEventId: run.callbackEventId };
  }
  /** Mandatory worker start / EACH provider or model dispatch / commit hook. Stale/unknown runs
   * cannot publish even when their old Core grant remains valid. No claim of cross-Core atomicity. */
  assertRefreshIngestCurrent(runId: string): void {
    ensure(!this.closed, "REFRESH_CLOSED");
    const row = this.db.prepare("SELECT json FROM refresh_runs WHERE run_id=?").get(runId) as { json: string } | undefined;
    ensure(row, "REFRESH_RUN_NOT_FOUND"); const run = JSON.parse(row.json) as StoredRun;
    ensure(["RUNNING", "WAITING"].includes(run.state) && Date.now() < run.deadline && !this.active.get(runId)?.signal.aborted,
      "REFRESH_RUN_NOT_CURRENT");
  }
  /** Read/recall/scheduler gate: last asset attempt must be FRESH, not a queue admission or raw-only refresh. */
  assertRefreshReadable(serviceId: string, teamId: string, wikiId: string): void {
    const rows = this.db.prepare("SELECT state FROM refresh_runs WHERE asset_key=? ORDER BY updated_at DESC,rowid DESC LIMIT 1")
      .get(this.assetKey({ serviceId, teamId, wikiId })) as { state: string } | undefined;
    ensure(!rows || rows.state === "FRESH", "REFRESH_STALE_OR_RECOVERY_PENDING");
  }
  cancel(runId: string): void {
    this.active.get(runId)?.abort(new RefreshError("REFRESH_CANCELLED"));
    const row = this.db.prepare("SELECT json FROM refresh_runs WHERE run_id=?").get(runId) as { json: string } | undefined;
    if (!row) return; const run = JSON.parse(row.json) as StoredRun;
    if (["RUNNING", "WAITING"].includes(run.state)) { run.state = run.dispatched || run.mutations ? "UNKNOWN" : "STALE";
      run.reason = "REFRESH_CANCELLED"; this.save(run); }
  }
  close(): void { ensure(this.active.size === 0, "REFRESH_ACTIVE_CLOSE_FORBIDDEN"); this.closed = true; this.db.close(); }
  private async bounded<T>(call: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, deadline: number): Promise<T> {
    signal.throwIfAborted(); const remaining = Math.min(REFRESH_LIMITS.callMs, deadline - Date.now());
    ensure(remaining > 0, "REFRESH_DEADLINE"); const local = new AbortController();
    const combined = AbortSignal.any([signal, local.signal]); let timer: ReturnType<typeof setTimeout> | undefined;
    let remove = () => {};
    const stopped = new Promise<never>((_, reject) => {
      const abort = () => reject(new RefreshError(signal.aborted ? "REFRESH_CANCELLED" : "REFRESH_DEADLINE"));
      combined.addEventListener("abort", abort, { once: true }); remove = () => combined.removeEventListener("abort", abort);
      timer = setTimeout(() => local.abort(), remaining);
    });
    try { return await Promise.race([call(combined), stopped]); }
    finally { if (timer) clearTimeout(timer); remove(); }
  }
  async run(input: RefreshRunInput): Promise<RefreshResult> {
    ensure(!this.closed, "REFRESH_CLOSED");
    const { authorization: auth, sourcePreflight: preflight } = input;
    ensure(Boolean(auth) !== Boolean(preflight), "REFRESH_EXACT_AUTHORIZATION_REQUIRED");
    const a = preflight ? preflight.attempt : auth!.attempt;
    const actorId = preflight ? preflight.inspection.actor_id : auth!.actorId;
    ensure(actorId && (!preflight || preflight.inspection.purpose === "refresh_ingest" && Number.isSafeInteger(preflight.inspection.auth_epoch)), "REFRESH_PREFLIGHT_ATTRIBUTION_REQUIRED");
    ensure(a.kind === "wiki" && a.instanceId === input.serviceId && a.teamId === input.teamId && a.assetId === input.wikiId &&
      [input.serviceId, input.teamId, input.wikiId].every(safeId) && /^[A-Za-z0-9._:-]{8,200}$/.test(a.operationId), "REFRESH_SCOPE_MISMATCH");
    const row = this.deps.wikiService.getById(input.serviceId, input.wikiId);
    ensure(row && row.team_id === input.teamId && row.source_type && row.source_url && Number.isSafeInteger(row.version), "REFRESH_WIKI_SOURCE_REQUIRED");
    const scope: RefreshScope = { serviceId: input.serviceId, teamId: input.teamId, wikiId: input.wikiId,
      providerId: row.source_type, sourceUrl: row.source_url, operationId: a.operationId, planId: a.planId,
      rawGrantId: preflight ? "" : auth!.grantId, actorId, rawSourceVersion: a.sourceVersion };
    const fingerprint = hash(JSON.stringify(scope)), assetKey = this.assetKey(scope), scopeKey = refreshScopeKey(scope);
    const duration = input.deadlineMs ?? REFRESH_LIMITS.operationMs;
    ensure(Number.isSafeInteger(duration) && duration >= 1 && duration <= REFRESH_LIMITS.operationMs, "REFRESH_DEADLINE_INVALID");
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, ...(input.signal ? [input.signal] : [])]);
    const prior = this.db.prepare("SELECT json FROM refresh_runs WHERE operation_key=?").get(this.key(scope)) as { json: string } | undefined;
    let run: StoredRun;
    if (prior) { run = JSON.parse(prior.json) as StoredRun; ensure(run.fingerprint === fingerprint, "REFRESH_OPERATION_CONFLICT"); }
    else {
      const blocked = this.db.prepare("SELECT 1 FROM refresh_runs WHERE asset_key=? AND state IN ('RUNNING','WAITING','UNKNOWN')").get(assetKey);
      ensure(!blocked, "REFRESH_UNRESOLVED_OPERATION");
      run = { runId: randomUUID(), operationId: a.operationId, state: "RUNNING", imported: 0, withdrawn: 0,
        fingerprint, scope, epoch: 0, authEpoch: 0, expectedWikiVersion: row.version, deadline: Date.now() + duration,
        sources: [], mutations: false, dispatched: false };
    }
    const grantFence: { initial?: VerifiedRefreshGrant } = {};
    const guard = async () => {
      signal.throwIfAborted(); ensure(Date.now() < run.deadline, "REFRESH_DEADLINE");
      this.deps.assertAssetAvailable?.(scope);
      if (preflight) {
        await this.bounded(() => preflight.assertCurrent(), signal, run.deadline);
        ensure(preflight.inspection.actor_id === scope.actorId && preflight.inspection.auth_epoch >= 1, "REFRESH_PREFLIGHT_ATTRIBUTION_CHANGED");
      } else {
        await this.bounded(() => auth!.assertCurrent(), signal, run.deadline);
        const current = await this.bounded(s => this.deps.verifyRaw(auth!, s), signal, run.deadline);
        validateGrant(current, scope, auth!.grantId, scope.rawSourceVersion, scope.operationId);
        ensure(current.planId === scope.planId && current.schedulerAction === "raw_refresh", "REFRESH_RAW_GRANT_PURPOSE_MISMATCH");
        if (grantFence.initial) ensure(current.actorId === grantFence.initial.actorId && current.authEpoch === grantFence.initial.authEpoch,
          "REFRESH_AUTH_EPOCH_CHANGED"); else grantFence.initial = current;
      }
      signal.throwIfAborted(); this.deps.assertAssetAvailable?.(scope);
      const now = this.deps.wikiService.getById(scope.serviceId, scope.wikiId);
      ensure(now && now.team_id === scope.teamId && now.source_type === scope.providerId && now.source_url === scope.sourceUrl,
        "REFRESH_SOURCE_SCOPE_CHANGED");
    };
    // Replays verify current authority but never repeat provider/model work, even terminal STALE.
    if (prior) {
      const replayDeadline = run.deadline; run.deadline = Date.now() + duration;
      await guard(); run.deadline = replayDeadline;
      ensure((preflight ? preflight.inspection.auth_epoch : grantFence.initial?.authEpoch) === run.authEpoch, "REFRESH_AUTH_EPOCH_CHANGED");
      ensure(!["RUNNING", "WAITING", "UNKNOWN"].includes(run.state), "REFRESH_UNKNOWN_NO_REPLAY");
      return this.result(run);
    }
    this.active.set(run.runId, controller); this.save(run);
    let external = 0; let releaseWorkerGuard: (() => void) | undefined;
    const dispatch = async <T>(stepId: string, kind: string, request: string, call: (signal: AbortSignal) => Promise<T>, receipt: (value: T) => string): Promise<T> => {
      await guard(); this.assertRefreshIngestCurrent(run.runId);
      ensure(!this.db.prepare("SELECT 1 FROM refresh_steps WHERE run_id=? AND step_id=?").get(run.runId, stepId), "REFRESH_STEP_REPLAY_FORBIDDEN");
      if (external++ === 0) input.onExternalDispatch?.();
      this.db.prepare("INSERT INTO refresh_steps(run_id,step_id,kind,state,request_hash) VALUES(?,?,?,'DISPATCHING',?)")
        .run(run.runId, stepId, kind, hash(request)); run.dispatched = true; this.save(run);
      const value = await this.bounded(call, signal, run.deadline);
      await guard(); this.assertRefreshIngestCurrent(run.runId);
      const receiptJson = receipt(value);
      ensure(Buffer.byteLength(receiptJson) <= REFRESH_LIMITS.metadataBytes, "REFRESH_STEP_RECEIPT_LIMIT");
      this.db.prepare("UPDATE refresh_steps SET state='COMPLETE',receipt_json=? WHERE run_id=? AND step_id=?")
        .run(receiptJson, run.runId, stepId); return value;
    };
    try {
      await guard();
      if (preflight) { run.epoch = preflight.inspection.auth_epoch; run.authEpoch = preflight.inspection.auth_epoch; }
      else { ensure(grantFence.initial, "REFRESH_GRANT_REQUIRED"); run.epoch = grantFence.initial.epoch; run.authEpoch = grantFence.initial.authEpoch; }
      this.save(run);
      const provider = this.deps.provider(scope.providerId); ensure(provider && provider.id === scope.providerId, "REFRESH_PROVIDER_REQUIRED");
      const context = (s: AbortSignal): RefreshCallContext => ({ scope, credential: input.credential, signal: s, deadline: run.deadline, assertCurrent: guard });
      const refs: RemotePageRef[] = [], ids = new Set<string>(), cursors = new Set<string>(); let cursor: string | undefined, snapshot = "";
      for (let page = 0; ; page++) {
        ensure(page < REFRESH_LIMITS.enumerationPages, "REFRESH_ENUMERATION_LIMIT");
        const listed = await dispatch(`enumerate:${page}`, "provider_enumerate", JSON.stringify([scopeKey, cursor]),
          s => provider.enumerate(context(s), cursor), value => JSON.stringify({ ...value, entries: value.entries.map(e => ({ externalId: e.externalId, version: e.version, isDir: e.isDir })) }));
        ensure(listed.scopeKey === scopeKey && validText(listed.snapshot) && listed.snapshot.length > 0 && listed.snapshot.length <= 200 &&
          (!snapshot || snapshot === listed.snapshot), "REFRESH_ENUMERATION_SCOPE_OR_SNAPSHOT_MISMATCH");
        snapshot = listed.snapshot;
        ensure(!listed.partialReason && listed.entries.length <= REFRESH_LIMITS.sources &&
          Buffer.byteLength(JSON.stringify(listed)) <= REFRESH_LIMITS.metadataBytes, "REFRESH_PARTIAL_ENUMERATION");
        for (const ref of listed.entries) {
          ensure(validText(ref.externalId) && ref.externalId.length > 0 && ref.externalId.length <= 300 && !ids.has(ref.externalId), "REFRESH_DUPLICATE_OR_INVALID_SOURCE");
          ids.add(ref.externalId); ensure(ids.size <= REFRESH_LIMITS.sources, "REFRESH_SOURCE_COUNT_LIMIT"); if (!ref.isDir) refs.push(ref);
        }
        if (listed.complete) { ensure(!listed.nextCursor, "REFRESH_COMPLETE_WITH_CURSOR_INVALID"); break; }
        ensure(listed.nextCursor && listed.nextCursor.length <= 512 && !cursors.has(listed.nextCursor), "REFRESH_PARTIAL_ENUMERATION");
        cursors.add(listed.nextCursor); cursor = listed.nextCursor;
      }
      run.snapshot = snapshot; this.save(run);
      const staged: Array<{ record: RefreshSourceRecord; content: string }> = []; let total = 0;
      for (const ref of refs) {
        const content = await dispatch(`fetch:${hash(ref.externalId)}`, "provider_fetch", JSON.stringify([ref.externalId, ref.version, snapshot]),
          s => provider.fetch(context(s), ref, snapshot), value => JSON.stringify({ externalId: value.externalId, version: value.version,
            bytes: Buffer.byteLength(value.markdown), sha256: hash(value.markdown), fidelity: value.fidelity }));
        ensure(content.externalId === ref.externalId && validText(content.markdown) && (!ref.version || content.version === ref.version), "REFRESH_SOURCE_ID_VERSION_OR_UTF8_INVALID");
        const size = Buffer.byteLength(content.markdown); total += size;
        ensure(size > 0 && size <= REFRESH_LIMITS.sourceBytes && total <= REFRESH_LIMITS.totalBytes, "REFRESH_SOURCE_BYTE_LIMIT");
        const sha256 = hash(content.markdown), filename = `remote-${hash(scopeKey + ":" + ref.externalId + ":" + sha256)}.md`;
        staged.push({ record: { externalId: ref.externalId, filename, sha256, bytes: size, remoteVersion: content.version,
          wikiVersion: run.expectedWikiVersion, snapshot }, content: content.markdown });
      }
      this.db.transaction(() => {
        const put = this.db.prepare("INSERT INTO refresh_staged_sources(run_id,filename,sha256,metadata_json,content) VALUES(?,?,?,?,?)");
        for (const item of staged) put.run(run.runId, item.record.filename, item.record.sha256, JSON.stringify(item.record), item.content);
      }).immediate();
      const old = this.db.prepare("SELECT records_json FROM refresh_catalog WHERE scope_key=?").get(scopeKey) as { records_json: string } | undefined;
      const previous = old ? JSON.parse(old.records_json) as RefreshSourceRecord[] : [];
      ensure(previous.length <= REFRESH_LIMITS.sources, "REFRESH_CATALOG_INVALID");
      const nextNames = new Set(staged.map(s => s.record.filename)), withdrawn = previous.filter(p => !nextNames.has(p.filename));
      if (withdrawn.length) ensure(this.deps.syncIndex, "STALE_WITHDRAWAL_INDEX_ADAPTER_REQUIRED");
      const currentRow = () => {
        const now = this.deps.wikiService.getById(scope.serviceId, scope.wikiId);
        ensure(now && now.team_id === scope.teamId && now.version === run.expectedWikiVersion && !["pending", "processing"].includes(now.status), "REFRESH_WIKI_VERSION_CONFLICT"); return now;
      };
      const verifyWithdrawals = () => { for (const source of withdrawn) {
        const raw = this.deps.wikiService.rawRead(scope.serviceId, scope.teamId, scope.wikiId, source.filename);
        ensure(raw !== null && hash(raw) === source.sha256, "REFRESH_WITHDRAWAL_SOURCE_CAS_MISMATCH");
      } };
      // Before the first local mutation validate the ENTIRE old withdrawal set. No partial/403 reaches here.
      await guard(); currentRow(); verifyWithdrawals();
      for (let offset = 0; offset < staged.length;) {
        const batch: typeof staged = []; let bytes = 0;
        while (offset < staged.length && batch.length < REFRESH_LIMITS.batchFiles && bytes + staged[offset].record.bytes <= REFRESH_LIMITS.batchBytes) {
          const item = staged[offset++]; batch.push(item); bytes += item.record.bytes;
        }
        ensure(batch.length > 0, "REFRESH_BATCH_LIMIT"); await guard(); this.assertRefreshIngestCurrent(run.runId); currentRow();
        // Synchronous raw generation check + rawWriteMany, no await in the local commit boundary.
        const files = batch.map(item => ({ filename: item.record.filename, content: item.content }));
        const needsWrite = files.some(file => this.deps.wikiService.rawRead(scope.serviceId, scope.teamId, scope.wikiId, file.filename) !== file.content);
        if (needsWrite) {
          run.mutations = true; this.save(run);
          const ack = this.deps.wikiService.rawWriteMany(scope.serviceId, scope.teamId, scope.wikiId, files, scope.actorId);
          ensure(Array.isArray(ack) && ack.length === files.length && files.every(file => ack.filter(item => item.filename === file.filename && item.size === Buffer.byteLength(file.content)).length === 1), "REFRESH_RAW_ACK_INVALID");
          run.expectedWikiVersion++;
          ensure(this.deps.wikiService.getById(scope.serviceId, scope.wikiId)?.version === run.expectedWikiVersion, "REFRESH_RAW_GENERATION_INVALID");
        }
        for (const item of batch) {
          ensure(this.deps.wikiService.rawRead(scope.serviceId, scope.teamId, scope.wikiId, item.record.filename) === item.content &&
            this.deps.wikiService.rawLs(scope.serviceId, scope.teamId, scope.wikiId)?.some(s => s.filename === item.record.filename && s.size === item.record.bytes), "REFRESH_RAW_PERSISTENCE_INCOMPLETE");
          item.record.wikiVersion = run.expectedWikiVersion;
          ensure(sourceRevision(this.deps.wikiService.dirFor(scope.serviceId, scope.teamId, scope.wikiId), item.record.filename, item.content,
            [{ providerId: scope.providerId, externalId: item.record.externalId, remoteVersion: item.record.remoteVersion, snapshot }]) === item.record.sha256, "REFRESH_SOURCE_PROVENANCE_MISMATCH");
        }
        run.imported += batch.length; this.save(run); await guard();
      }
      if (withdrawn.length) {
        await guard(); this.assertRefreshIngestCurrent(run.runId); currentRow(); verifyWithdrawals();
        run.mutations = true; this.save(run);
        const outcome = await this.bounded(() => this.deps.wikiService.rawRm(scope.serviceId, scope.teamId, scope.wikiId, withdrawn.map(s => s.filename)), signal, run.deadline);
        ensure(outcome && typeof outcome === "object" && withdrawn.every(s => outcome.deleted_files.includes(s.filename)), "REFRESH_WITHDRAWAL_ACK_INVALID");
        await guard(); this.deps.syncIndex!(scope.wikiId);
        const project = this.deps.wikiService.dirFor(scope.serviceId, scope.teamId, scope.wikiId); assertProjectReadable(project);
        for (const item of withdrawn) {
          const listed = this.deps.wikiService.rawLs(scope.serviceId, scope.teamId, scope.wikiId);
          ensure(listed && !listed.some(source => source.filename === item.filename), "REFRESH_WITHDRAWAL_SOURCE_INDEX_REMAINS");
          // Server-internal existence check only; never expose withdrawn bytes or a read bypass.
          // Generated canonical names are flat sha256 paths, not remote/client path components.
          ensure(/^remote-[a-f0-9]{64}\.md$/.test(item.filename), "REFRESH_WITHDRAWAL_PATH_INVALID");
          let absent = false;
          try { lstatSync(join(project, "raw", "sources", item.filename)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; absent = true; }
          ensure(absent, "REFRESH_WITHDRAWAL_RAW_REMAINS");
          let blocked = false;
          try { assertSourceReadable(project, item.filename); }
          catch (error) { if (!(error instanceof ProvenanceError) || error.message !== "source withdrawn") throw error; blocked = true; }
          ensure(blocked, "REFRESH_WITHDRAWAL_TOMBSTONE_MISSING");
        }
        run.withdrawn = withdrawn.length; this.save(run);
      }
      await guard(); currentRow(); run.sources = staged.map(s => s.record);
      this.db.prepare(`INSERT INTO refresh_catalog(scope_key,snapshot,records_json,source_version) VALUES(?,?,?,?)
        ON CONFLICT(scope_key) DO UPDATE SET snapshot=excluded.snapshot,records_json=excluded.records_json,source_version=excluded.source_version`)
        .run(scopeKey, snapshot, JSON.stringify(run.sources), run.expectedWikiVersion); this.save(run);
      ensure(this.deps.ingest, "STALE_INGEST_GRANT_REQUIRED");
      const request: RefreshIngestRequest = { runId: run.runId, scope, sourceVersion: String(run.expectedWikiVersion + 1), operationId: `${scope.operationId}:ingest`, signal };
      ensure(request.operationId.length <= 200, "REFRESH_INGEST_OPERATION_TOO_LONG");
      if (preflight) request.operationId = scope.operationId;
      await guard();
      let grant: RefreshIngestAuthorization | undefined;
      if (preflight) {
        ensure(input.issueIngest, "STALE_INGEST_GRANT_REQUIRED");
        const issued = await dispatch("issue-ingest-grant", "authority_issue", request.sourceVersion,
          () => input.issueIngest!(request.sourceVersion), value => JSON.stringify({ grantId: value.grantId, sourceVersion: value.attempt.sourceVersion }));
        ensure(issued.context?.schedulerAction === "refresh_ingest" && issued.attempt.sourceVersion === request.sourceVersion, "REFRESH_INGEST_GRANT_PURPOSE_MISMATCH");
        grant = { grantId: issued.grantId, verify: async () => { await issued.assertCurrent(); return issued.context!; } };
      } else grant = await this.bounded(() => this.deps.ingest!.authorize(request), signal, run.deadline);
      ensure(grant, "STALE_INGEST_GRANT_REQUIRED"); const boundGrant = grant; let ingestEpoch: number | undefined;
      const ingestGuard = async () => {
        await guard(); this.assertRefreshIngestCurrent(run.runId);
        const verified = await this.bounded(s => boundGrant.verify(s), signal, run.deadline);
        validateGrant(verified, scope, boundGrant.grantId, request.sourceVersion, request.operationId);
        // Current trusted-task-runtime accepts non-plan user grants for wiki ingest. No invented plan purpose.
        if (preflight) ensure(verified.planId === scope.planId && verified.schedulerAction === "refresh_ingest" &&
          verified.expectedAssetVersion === preflight.inspection.expected_asset_version &&
          JSON.stringify(verified.executionLimits) === JSON.stringify(preflight.inspection.execution_limits), "REFRESH_INGEST_GRANT_PURPOSE_MISMATCH");
        else ensure(!verified.planId && verified.schedulerAction === undefined, "REFRESH_INGEST_GRANT_PURPOSE_MISMATCH");
        ensure(verified.authEpoch === run.authEpoch && (ingestEpoch === undefined || verified.authEpoch === ingestEpoch), "REFRESH_INGEST_AUTH_EPOCH_CHANGED");
        ingestEpoch = verified.authEpoch;
      };
      await ingestGuard(); currentRow();
      releaseWorkerGuard = registerKnowledgeRefreshGuard({ instanceId: scope.serviceId, teamId: scope.teamId, assetId: scope.wikiId,
        sourceVersion: request.sourceVersion }, { assertCurrent: ingestGuard, signal });
      const queued = await dispatch("ingest", "model_enqueue", JSON.stringify([boundGrant.grantId, request.sourceVersion, request.operationId]),
        () => this.deps.ingest!.enqueue({ ...request, grant: boundGrant, assertCurrent: ingestGuard }), value => JSON.stringify(value));
      ensure(queued.sourceVersion === request.sourceVersion, "REFRESH_INGEST_GENERATION_MISMATCH");
      run.sourceVersion = request.sourceVersion; run.state = "WAITING"; this.save(run);
      while (true) {
        await ingestGuard();
        const ready = await this.bounded(() => this.deps.ingest!.observe(request), signal, run.deadline);
        if (ready) {
          ensure(ready.sourceVersion === request.sourceVersion && ready.indexed === true && ready.callback.state === "acknowledged" &&
            ready.callback.sourceVersion === request.sourceVersion && /^[a-f0-9]{64}$/.test(ready.callback.eventId), "REFRESH_READY_RECEIPT_INVALID");
          const latest = this.deps.wikiService.getById(scope.serviceId, scope.wikiId);
          ensure(latest?.status === "ready" && String(latest.version) === request.sourceVersion, "REFRESH_READY_LOCAL_GENERATION_MISMATCH");
          assertProjectReadable(this.deps.wikiService.dirFor(scope.serviceId, scope.teamId, scope.wikiId));
          await ingestGuard(); run.callbackEventId = ready.callback.eventId; run.state = "FRESH"; run.reason = undefined; this.save(run); releaseWorkerGuard?.(); return this.result(run);
        }
        await this.bounded(s => new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(t); reject(new RefreshError("REFRESH_CANCELLED")); };
          const t = setTimeout(() => { s.removeEventListener("abort", abort); resolve(); }, REFRESH_LIMITS.pollMs);
          s.addEventListener("abort", abort, { once: true });
        }), signal, run.deadline);
      }
    } catch (error) {
      const reason = error instanceof RefreshError ? error.code : signal.aborted ? "REFRESH_CANCELLED" : "REFRESH_AUTHORITY_OR_EXECUTION_FAILED";
      const pending = this.db.prepare("SELECT 1 FROM refresh_steps WHERE run_id=? AND state='DISPATCHING'").get(run.runId);
      // Known safe raw-only stale keeps provenance/catalog. Ambiguous provider/model/partial mutation is gated.
      run.state = pending || run.state === "WAITING" || (run.mutations && !reason.startsWith("STALE_INGEST_GRANT_REQUIRED")) ? "UNKNOWN" : "STALE";
      run.reason = reason; this.save(run); controller.abort(new RefreshError(reason)); return this.result(run);
    } finally { this.active.delete(run.runId); }
  }
  /** Drop-in scheduler importer shape; only fully FRESH is ordinary scheduler success. */
  async runScheduled(input: Omit<RefreshRunInput, "authorization" | "sourcePreflight" | "issueIngest"> & {
    preflight: AutoSyncPreflight; issueIngest(sourceVersion: string): Promise<AutoSyncAuthorization>;
  }): Promise<RefreshResult> {
    return this.run({ ...input, sourcePreflight: input.preflight, issueIngest: input.issueIngest });
  }
  asWikiImporter(): WikiImporter {
    return { run: async (serviceId, teamId, wikiId, cred, authorization, onExternalDispatch) => {
      const result = await this.run({ serviceId, teamId, wikiId, credential: cred, authorization, onExternalDispatch });
      ensure(result.state === "FRESH", result.reason ?? "REFRESH_NOT_FRESH"); return result.imported;
    } };
  }
}
function validateGrant(grant: VerifiedRefreshGrant, scope: RefreshScope, grantId: string, sourceVersion: string, operationId: string): void {
  ensure(grant.grantId === grantId && grant.actorId === scope.actorId && grant.instanceId === scope.serviceId &&
    grant.teamId === scope.teamId && grant.assetId === scope.wikiId && grant.operationId === operationId &&
    grant.sourceVersion === sourceVersion && grant.source === "knowledge" && Number.isSafeInteger(grant.authEpoch) &&
    grant.authEpoch >= 1 && grant.epoch === grant.authEpoch && grant.actions.length === 1 && grant.actions[0] === "write",
  "REFRESH_GRANT_SCOPE_MISMATCH");
}

/** Server-owned real Core transport. It verifies supplied grant IDs; it NEVER creates/escalates
 * raw_refresh into an ingest grant, stores user keys, or accepts client-provided authority URLs. */
export function createRefreshGrantVerifier(options: { endpoint: string; serviceToken: string; fetch?: typeof fetch }) {
  const u = new URL(options.endpoint);
  ensure(!u.username && !u.password && !u.search && !u.hash && options.serviceToken &&
    (u.protocol === "https:" || u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)), "REFRESH_AUTHORITY_CONFIG_INVALID");
  return async (scope: { serviceId: string; teamId: string; wikiId: string; grantId: string; sourceVersion: string; operationId: string }, signal: AbortSignal): Promise<VerifiedRefreshGrant> => {
    const response = await (options.fetch ?? fetch)(`${options.endpoint.replace(/\/$/, "")}/v3/worker/grant/verify`, {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { authorization: `Bearer ${options.serviceToken}`, "x-tdai-service-id": scope.serviceId, "content-type": "application/json" },
      body: JSON.stringify({ grant_id: scope.grantId, team_id: scope.teamId, asset_id: scope.wikiId, source_version: scope.sourceVersion, operation_id: scope.operationId }),
    });
    ensure(response.ok, `REFRESH_GRANT_AUTHORITY_REJECTED_${response.status}`);
    const env = await response.json() as { code: number; data?: { valid: boolean; grant_id: string; context: VerifiedRefreshGrant } };
    ensure(env.code === 0 && env.data?.valid && env.data.grant_id === scope.grantId && env.data.context, "REFRESH_GRANT_AUTHORITY_INVALID");
    return env.data.context;
  };
}

export interface ScheduledRefreshAssembly {
  dataRoot: string; wikiService: WikiService; wikiMgr: WikiSourceManager; registry: WikiSourceRegistry;
  coreEndpoint: string; serviceToken: string; coreFetch?: typeof fetch;
  /** Actual durable outbox lookup, delivered+snapshot verified, not a client success flag. */
  deliveredReady(serviceId: string, wikiId: string, version: string): Promise<{ eventId: string; event: VerifiedCallbackEvent } | undefined>;
  /** Trusted provider-specific complete enumeration proof. Missing means explicit partial/stale. */
  attestComplete?: (input: { root: ResolvedRoot; refs: RemotePageRef[]; scope: Readonly<RefreshScope> }) =>
    { complete: boolean; snapshot: string; partialReason?: string };
}
export function createScheduledRefreshOrchestrator(options: ScheduledRefreshAssembly): RefreshOrchestrator {
  const verify = createRefreshGrantVerifier({ endpoint: options.coreEndpoint, serviceToken: options.serviceToken, fetch: options.coreFetch });
  const generationGrants = new Map<string, string>();
  const orchestrator = new RefreshOrchestrator({ dataRoot: options.dataRoot, wikiService: options.wikiService,
    provider: id => {
      const registered = options.registry.get(id); if (!registered) return;
      return { id,
        enumerate: async input => {
          const actual = options.registry.contextFor(id, input.credential.secret, input.credential.username);
          return adaptLegacyRefreshProvider(registered, actual.ctx.endpoint, options.attestComplete ?? (() => ({
            complete: false, snapshot: "legacy-no-completeness-proof", partialReason: "PROVIDER_COMPLETE_ENUMERATION_NOT_ESTABLISHED" }))).enumerate(input);
        },
        fetch: async (input, ref, snapshot) => {
          const actual = options.registry.contextFor(id, input.credential.secret, input.credential.username);
          return adaptLegacyRefreshProvider(registered, actual.ctx.endpoint, options.attestComplete ?? (() => ({
            complete: false, snapshot: "legacy-no-completeness-proof", partialReason: "PROVIDER_COMPLETE_ENUMERATION_NOT_ESTABLISHED" }))).fetch(input, ref, snapshot);
        } };
    },
    verifyRaw: (auth, signal) => verify({ serviceId: auth.attempt.instanceId, teamId: auth.attempt.teamId, wikiId: auth.attempt.assetId,
      grantId: auth.grantId, sourceVersion: auth.attempt.sourceVersion, operationId: auth.attempt.operationId }, signal),
    syncIndex: id => { options.wikiMgr.sync(id); },
    assertAssetAvailable: scope => { if (blockedImports(options.wikiService, { serviceId: scope.serviceId, teamId: scope.teamId, wikiId: scope.wikiId }))
      throw new RefreshError("DOCUMENT_IMPORT_RECOVERY_REQUIRED"); },
    ingest: {
      authorize: async () => undefined, // Automatic authorization is solely the one-shot sourcePreflight issueIngest callback.
      enqueue: async request => {
        await request.assertCurrent(); request.signal.throwIfAborted();
        const result = options.wikiService.ingest(request.scope.serviceId, request.scope.teamId, request.scope.wikiId,
          request.scope.actorId, { trustedGrantId: request.grant.grantId, onBusy: "reject" });
        ensure(result.kind === "ok" && String(result.row.version) === request.sourceVersion, "REFRESH_INGEST_ENQUEUE_REJECTED");
        generationGrants.set(request.runId, request.grant.grantId);
        return { sourceVersion: String(result.row.version) };
      },
      observe: async request => {
        const row = options.wikiService.getById(request.scope.serviceId, request.scope.wikiId);
        ensure(row && String(row.version) === request.sourceVersion, "REFRESH_INGEST_GENERATION_CHANGED");
        ensure(row.status !== "failed", "REFRESH_INGEST_FAILED"); if (row.status !== "ready") return;
        options.wikiMgr.sync(request.scope.wikiId);
        const delivered = await options.deliveredReady(request.scope.serviceId, request.scope.wikiId, request.sourceVersion);
        if (!delivered) return;
        ensure(delivered.event.type === "wiki" && delivered.event.status === "ready" && delivered.event.team_id === request.scope.teamId &&
          delivered.event.knowledge_id === request.scope.wikiId && delivered.event.version === request.sourceVersion &&
          delivered.event.snapshot?.grant_id === generationGrants.get(request.runId) && /^[a-f0-9]{64}$/.test(delivered.eventId), "REFRESH_READY_CALLBACK_SCOPE_INVALID");
        return { sourceVersion: request.sourceVersion, indexed: true, callback: {
          eventId: delivered.eventId, sourceVersion: request.sourceVersion, state: "acknowledged" } };
      },
    },
  });
  return orchestrator;
}

/** Legacy provider adapter deliberately requires a server-owned completeness assertion.
 * No implicit tree/link truncation inference. Provider must honor per-request ctx guard/timeout;
 * the orchestrator additionally bounds wait/cancellation and never accepts late results. */
export function adaptLegacyRefreshProvider(provider: WikiSourceProvider, endpoint: string, attest?: (input: {
  root: ResolvedRoot; refs: RemotePageRef[]; scope: Readonly<RefreshScope>;
}) => { complete: boolean; snapshot: string; partialReason?: string }): RefreshProvider {
  const ctx = (input: RefreshCallContext): SourceContext => ({ secret: input.credential.secret, username: input.credential.username,
    endpoint, signal: input.signal, timeoutMs: Math.max(1, Math.min(REFRESH_LIMITS.callMs, input.deadline - Date.now())), assertAuthorized: input.assertCurrent });
  return { id: provider.id,
    async enumerate(input, cursor) {
      ensure(cursor === undefined, "LEGACY_REFRESH_CURSOR_UNSUPPORTED"); await input.assertCurrent();
      const root = await provider.resolveRoot(ctx(input), input.scope.sourceUrl); input.signal.throwIfAborted(); await input.assertCurrent();
      if (provider.observeHierarchy) {
        const result = await provider.observeHierarchy(ctx(input), root);
        input.signal.throwIfAborted(); await input.assertCurrent();
        ensure(result.complete === false && result.observation.kind === "authorized-view-hierarchy-v1" &&
          result.observation.rootId === root.rootId && /^[a-f0-9]{64}$/.test(result.observation.digest),
          "REFRESH_PROVIDER_OBSERVATION_INVALID");
        // Local Core grant checks cannot establish stable upstream ACL visibility.
        // Observation always wins over an optional legacy attestor; no bool can upgrade it.
        return { complete: false, partialReason: result.partialReason, snapshot: result.observation.digest,
          entries: result.refs, scopeKey: refreshScopeKey(input.scope) };
      }
      const refs = await provider.listPages(ctx(input), root); input.signal.throwIfAborted(); await input.assertCurrent();
      const proof = attest?.({ root, refs, scope: input.scope }) ?? {
        complete: false, snapshot: "legacy-no-completeness-proof", partialReason: "PROVIDER_COMPLETE_ENUMERATION_NOT_ESTABLISHED" };
      return { ...proof, entries: refs, scopeKey: refreshScopeKey(input.scope) };
    },
    async fetch(input, ref) {
      await input.assertCurrent(); const result: RemotePageContent = await provider.fetchPage(ctx(input), ref.externalId);
      input.signal.throwIfAborted(); await input.assertCurrent(); return result;
    } };
}
