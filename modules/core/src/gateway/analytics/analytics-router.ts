/**
 * v3 analytics router (/v3/analytics/*, 16 endpoints).
 *
 * Dispatch pattern mirrors v3-meta-router: raw `req` access for three-layer auth.
 * - Layer 1 (Bearer): handled by server.ts checkAuthForV2 before reaching here
 * - Layer 2 (x-tdai-service-id): extractInstanceId
 * - Layer 3 (x-tdai-user-key): authenticateV3 + system_admin check
 *
 * All endpoints except /config require system_admin.
 * All endpoints except /config return 503 when CH is not configured.
 */

import type * as http from "node:http";
import {
  successEnvelope,
  errorEnvelope,
  resolveRequestId,
} from "../v2-router.js";
import type { ApiResponseEnvelope } from "../v2-schemas.js";
import { extractInstanceId } from "../../metadata/router/instance.js";
import {
  extractUserKeyHeader,
  authenticateV3,
  type V3AuthContext,
} from "../../metadata/router/auth.js";
import { MetadataError, type MetadataService } from "../../metadata/service/metadata-service.js";
import type { AnalyticsChClient } from "./analytics-ch-client.js";
import * as schemas from "./analytics-schemas.js";
import * as sql from "./analytics-sql.js";
import { formatZodError } from "../v2-schemas.js";
import { createHash } from "node:crypto";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

type Logger = {
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

export const V3_ANALYTICS_PREFIX = "/v3/analytics";

export interface AnalyticsRouterDeps {
  getAnalyticsChClient: (instanceId: string) => AnalyticsChClient | null | Promise<AnalyticsChClient | null>;
  getMetadataService: (instanceId: string) => Promise<MetadataService | undefined>;
  logger: Logger;
  /** KP-33 retention config source; defaults to process.env. Injectable for tests. */
  env?: () => Record<string, string | undefined>;
}

// ---------------------------------------------------------------------------
// Internal handler type
// ---------------------------------------------------------------------------

type HandlerFn = (
  body: unknown,
  chClient: AnalyticsChClient,
  requestId: string,
  auth: V3AuthContext,
  deps: AnalyticsRouterDeps,
  instanceId: string,
) => Promise<unknown>;

interface RouteEntry {
  method: "GET" | "POST";
  handler: HandlerFn;
  /** When true, skip x-tdai-user-key auth (e.g. /config). */
  noUserKey?: boolean;
  /** When true, don't require CH client (e.g. /config). */
  noCh?: boolean;
}

// ---------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------

const ANALYTICS_TABLES = ["usage_logs", "usage_raw", "session_init_logs", "tool_call_logs"] as const;

const routeTable: Record<string, RouteEntry> = {
  [`${V3_ANALYTICS_PREFIX}/config`]:                       { method: "GET",  handler: handleConfig,                noUserKey: true, noCh: true },
  [`${V3_ANALYTICS_PREFIX}/spaces`]:                       { method: "GET",  handler: handleSpaces },
  [`${V3_ANALYTICS_PREFIX}/session-init/summary`]:         { method: "POST", handler: handleSessionInitSummary },
  [`${V3_ANALYTICS_PREFIX}/session-init/timeseries`]:      { method: "POST", handler: handleSessionInitTimeseries },
  [`${V3_ANALYTICS_PREFIX}/session-init/bypass-reasons`]:  { method: "POST", handler: handleBypassReasons },
  [`${V3_ANALYTICS_PREFIX}/tool-calls/endpoint-share`]:    { method: "POST", handler: handleToolCallEndpointShare },
  [`${V3_ANALYTICS_PREFIX}/tool-calls/top-bodies`]:        { method: "POST", handler: handleToolCallTopBodies },
  [`${V3_ANALYTICS_PREFIX}/tool-calls/timeseries`]:        { method: "POST", handler: handleToolCallTimeseries },
  [`${V3_ANALYTICS_PREFIX}/tool-calls/list`]:              { method: "POST", handler: handleToolCallList },
  [`${V3_ANALYTICS_PREFIX}/tool-calls/watermark`]:         { method: "POST", handler: handleToolCallWatermark },
  [`${V3_ANALYTICS_PREFIX}/tool-calls/detail-fetch`]:      { method: "POST", handler: handleToolCallDetailFetch },
  [`${V3_ANALYTICS_PREFIX}/usage/summary`]:                { method: "POST", handler: handleUsageSummary },
  [`${V3_ANALYTICS_PREFIX}/usage/timeseries`]:             { method: "POST", handler: handleUsageTimeseries },
  [`${V3_ANALYTICS_PREFIX}/usage/by-model`]:               { method: "POST", handler: handleUsageByModel },
  [`${V3_ANALYTICS_PREFIX}/usage/list`]:                   { method: "POST", handler: handleUsageList },
  [`${V3_ANALYTICS_PREFIX}/usage-raw/list`]:               { method: "POST", handler: handleUsageRawList },
  // KP-33 retention: system_admin + CH gated (no noUserKey/noCh flags).
  [`${V3_ANALYTICS_PREFIX}/retention/purge`]:              { method: "POST", handler: handleRetentionPurge },
};

/** Exported for tests — all registered route paths. */
export const ANALYTICS_ROUTES = Object.keys(routeTable);

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function handleV3AnalyticsRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  method: string,
  parseJsonBody: <T>(req: http.IncomingMessage) => Promise<T>,
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void,
  deps: AnalyticsRouterDeps,
): Promise<boolean> {
  if (!pathname.startsWith(V3_ANALYTICS_PREFIX)) return false;

  const route = routeTable[pathname];
  if (!route) return false;
  if (method.toUpperCase() !== route.method) {
    sendJson(res, 405, errorEnvelope(405, `Method ${method} not allowed`, ""));
    return true;
  }

  const requestId = resolveRequestId(req.headers as Record<string, string | string[] | undefined>);

  // Layer 2: extract instance ID from x-tdai-service-id
  let instanceId: string;
  try {
    instanceId = extractInstanceId(req.headers);
  } catch (err) {
    if (err instanceof MetadataError) {
      sendJson(res, 400, errorEnvelope(400, `${err.code}: ${err.message}`, requestId));
      return true;
    }
    throw err;
  }

  // Layer 3: user-key auth (unless noUserKey)
  // KP-33: authenticated identity kept for tenant-scope derivation below.
  let authCtx: V3AuthContext = { token: "", isAdmin: false, isSystemAdmin: false };
  if (!route.noUserKey) {
    const svc = await deps.getMetadataService(instanceId);
    if (!svc) {
      sendJson(res, 503, errorEnvelope(503, "MetadataService not available", requestId));
      return true;
    }

    const userKey = extractUserKeyHeader(req.headers);
    if (!userKey) {
      sendJson(res, 401, errorEnvelope(401, "unauthorized: missing x-tdai-user-key", requestId));
      return true;
    }

    const authResult = await authenticateV3(userKey, svc);
    if (!authResult.ok || !authResult.ctx) {
      sendJson(res, authResult.status ?? 401, errorEnvelope(authResult.status ?? 401, `unauthorized: ${authResult.reason}`, requestId));
      return true;
    }

    // Must be system_admin to access analytics (KP-33: admin-only visibility preserved)
    if (!authResult.ctx.isSystemAdmin) {
      sendJson(res, 403, errorEnvelope(403, "forbidden: analytics requires system_admin", requestId));
      return true;
    }
    authCtx = authResult.ctx;
  }

  // KP-33: tenant scope is DERIVED from the trusted identity — never from a
  // caller-supplied id. A caller-supplied space_id can only narrow (see
  // applySpaceScopeToBody); non-admin identities have an empty scope and are
  // refused before disclosure (defense in depth over the system_admin gate).
  const tenantScope = resolveAnalyticsTenantScope(authCtx);

  // Resolve CH client
  const chClient = await Promise.resolve(deps.getAnalyticsChClient(instanceId));
  if (!chClient && !route.noCh) {
    sendJson(res, 503, errorEnvelope(50301, "ClickHouse analytics not configured", requestId));
    return true;
  }

  // Parse body (POST) or use empty object (GET)
  let body: unknown = {};
  if (route.method === "POST") {
    try {
      body = await parseJsonBody(req);
    } catch {
      sendJson(res, 400, errorEnvelope(400, "invalid JSON body", requestId));
      return true;
    }
  }

  // KP-33: enforce the identity-derived tenant scope on the request body.
  try {
    if (body && typeof body === "object" && !Array.isArray(body)) {
      body = applySpaceScopeToBody(tenantScope, body as Record<string, unknown>);
    } else if (tenantScope.kind === "none") {
      throw new TenantScopeError(403, "forbidden: analytics tenant scope is empty for this identity");
    }
  } catch (err) {
    if (err instanceof TenantScopeError) {
      sendJson(res, err.statusCode, errorEnvelope(err.statusCode, err.message, requestId));
      return true;
    }
    throw err;
  }

  // Execute handler
  try {
    const data = await route.handler(body, chClient!, requestId, authCtx, deps, instanceId);
    sendJson(res, 200, successEnvelope(data, requestId));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("VALIDATION:")) {
      sendJson(res, 400, errorEnvelope(400, msg.slice(11), requestId));
    } else {
      deps.logger.error?.("[analytics]", pathname, msg);
      sendJson(res, 500, errorEnvelope(500, "internal_error", requestId));
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Validation helper
// ---------------------------------------------------------------------------

function validate<T>(schema: { safeParse: (data: unknown) => { success: boolean; data?: T; error?: import("zod").ZodError } }, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new Error(`VALIDATION:${formatZodError(result.error!)}`);
  }
  return result.data!;
}


// ---------------------------------------------------------------------------
// KP-33: tenant scope derived from the trusted identity
//
// F0-FUNCTION-MATRIX.md L1029: "Approved visibility/retention and tenant scope;
// backend denies unauthorized queries regardless of UI flag."
//
// Prior state: this router authenticated the caller and required system_admin,
// but the request body's optional `space_id` (analytics-schemas
// timeWindowSchema) was passed straight into the SQL builders as a filter —
// the tenant scope came from a caller-supplied id, not from the trusted
// identity.
//
// Rule implemented here:
//   - The tenant scope is DERIVED from the authenticated V3AuthContext only.
//   - A caller-supplied space_id is a narrowing FILTER over that scope; it can
//     never grant visibility into a space the identity has no scope for.
//   - Admin-only visibility is preserved: system_admin is the only role that
//     reaches analytics handlers (router 403s everyone else) and its
//     identity-derived scope is { kind: "all" }.
//   - Non-admin identities resolve to { kind: "spaces", spaceIds: [] } — the
//     metadata store has no user→space membership table yet, so their scope is
//     empty and every request is refused before disclosure (defense in depth
//     on top of the router's system_admin gate). A future membership source
//     can fill spaceIds without changing callers.
// ---------------------------------------------------------------------------

export type AnalyticsTenantScope =
  | { kind: "all" }
  | { kind: "spaces"; spaceIds: string[] }
  | { kind: "none" };

/** Derive the tenant scope from the trusted identity. Never reads request bodies or headers. */
export function resolveAnalyticsTenantScope(auth: V3AuthContext | undefined): AnalyticsTenantScope {
  if (!auth || !auth.userId) return { kind: "none" };
  if (auth.isSystemAdmin) return { kind: "all" };
  return { kind: "spaces", spaceIds: [] };
}

export class TenantScopeError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "TenantScopeError";
  }
}

/**
 * Apply the identity-derived tenant scope to a request body that may carry a
 * caller-supplied space_id.
 *
 * - { kind: "all" }    → the caller-supplied space_id (if any) is kept as a
 *                        narrowing filter only.
 * - { kind: "spaces" } → a caller space_id outside the identity scope is
 *                        rejected (403); inside the scope it narrows.
 * - { kind: "none" }   → refused outright (403) — no disclosure.
 */
export function applySpaceScopeToBody<T extends Record<string, unknown>>(
  scope: AnalyticsTenantScope,
  body: T,
): T {
  if (scope.kind === "none") {
    throw new TenantScopeError(403, "forbidden: analytics tenant scope is empty for this identity");
  }
  const requested = typeof body.space_id === "string" ? body.space_id : undefined;
  if (scope.kind === "spaces" && requested && !scope.spaceIds.includes(requested)) {
    throw new TenantScopeError(
      403,
      `forbidden: space '${requested}' is outside the authenticated tenant scope`,
    );
  }
  return body;
}

// ---------------------------------------------------------------------------
// KP-33: config-driven analytics retention / purge
//
// Prior state: no retention mechanism existed in the analytics path — rows in
// the four analytics tables were never purged and no policy was asserted.
//
// Contract (default-off, dry-run-first):
//   - `ANALYTICS_RETENTION_DAYS` env (integer > 0) enables retention; unset,
//     0, negative or invalid → retention DISABLED. Default is disabled.
//   - The purge endpoint is POST /v3/analytics/retention/purge (system_admin,
//     CH required — same gating as every other non-config analytics route).
//   - Body { dry_run?: boolean } — DEFAULT TRUE. A dry run only runs COUNT
//     probes and reports would-be-purged row counts; it never mutates.
//   - A real purge (dry_run=false) is refused unless retention is enabled, and
//     issues one parameterized `ALTER TABLE … DELETE WHERE timestamp < …`
//     mutation per analytics table via the client's retention-only `mutate`
//     capability. The read path of the analytics client is untouched.
// ---------------------------------------------------------------------------

export type AnalyticsRetentionTable = (typeof ANALYTICS_TABLES)[number];

export interface AnalyticsRetentionConfig {
  enabled: boolean;
  /** Rows older than this many days are purged. 0 when disabled. */
  days: number;
}

/** Parse retention config. Deterministic: any invalid value → DISABLED. */
export function parseAnalyticsRetentionConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): AnalyticsRetentionConfig {
  const raw = env.ANALYTICS_RETENTION_DAYS;
  if (raw === undefined || raw === "") return { enabled: false, days: 0 };
  const days = Number(raw);
  if (!Number.isInteger(days) || days <= 0) return { enabled: false, days: 0 };
  return { enabled: true, days };
}

export type RetentionStep =
  | { table: AnalyticsRetentionTable; action: "count"; sql: string; params: Record<string, unknown> }
  | { table: AnalyticsRetentionTable; action: "delete"; sql: string; params: Record<string, unknown> };

export interface RetentionPlan {
  enabled: boolean;
  dryRun: boolean;
  days: number;
  steps: RetentionStep[];
}

/**
 * Build the deterministic per-table step list over ANALYTICS_TABLES.
 * dry_run=true produces COUNT probes; dry_run=false produces ALTER TABLE …
 * DELETE mutations. A disabled plan has no steps and must not be executed.
 */
export function buildRetentionPurgePlan(opts: {
  enabled: boolean;
  days: number;
  dryRun: boolean;
  /** Fixed cutoff (epoch seconds) shared by every table and by retries. */
  cutoff: number;
  tables?: readonly AnalyticsRetentionTable[];
}): RetentionPlan {
  const tables = opts.tables ?? ANALYTICS_TABLES;
  if (!opts.enabled) {
    return { enabled: false, dryRun: true, days: 0, steps: [] };
  }
  const steps: RetentionStep[] = tables.map((table) =>
    opts.dryRun
      ? {
          table,
          action: "count" as const,
          sql: `SELECT count() AS count FROM ${table} WHERE timestamp < toDateTime({cutoff:UInt32})`,
          params: { cutoff: opts.cutoff },
        }
      : {
          table,
          action: "delete" as const,
          // mutations_sync=2 waits until the mutation has finished on every
          // replica, so exec() returning means the delete is actually done
          // (not merely accepted).
          sql: `ALTER TABLE ${table} DELETE WHERE timestamp < toDateTime({cutoff:UInt32}) SETTINGS mutations_sync = 2`,
          params: { cutoff: opts.cutoff },
        },
  );
  return { enabled: true, dryRun: opts.dryRun, days: opts.days, steps };
}

/** Zod schema for the purge endpoint body (dry_run defaults to true).
 * Strict: a caller-supplied space/team selector must be rejected, not silently
 * stripped and ignored while the global purge proceeds. */
export const retentionPurgeSchema = z.object({
  dry_run: z.boolean().optional(),
}).strict();

export interface RetentionStepResult {
  table: string;
  action: "count" | "delete";
  /** dry run only: rows that would be purged */
  matching_rows?: number;
  /** execute only: rows matched before the mutation */
  count_before?: number;
  /** execute only: rows still matching after the mutation waited for completion */
  count_after?: number;
  /** execute only: observed deletion count */
  deleted_rows?: number;
  status?: "completed" | "failed" | "unknown";
  error?: string;
  purged: boolean;
}

export interface RetentionResult {
  enabled: boolean;
  dry_run: boolean;
  days: number;
  /** Fixed epoch-seconds cutoff used by every step of this operation. */
  cutoff?: number;
  operation_id?: string;
  results: RetentionStepResult[];
  /** True only when every table was observed fully purged after completion. */
  purged: boolean;
  /** Deletion evidence alone, independent of audit persistence. */
  deletion_verified?: boolean;
  audit_status?: "appended" | "failed" | "not_required";
  completed?: boolean;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleConfig(
  _body: unknown,
  chClient: AnalyticsChClient | null,
): Promise<unknown> {
  if (!chClient) {
    return { configured: false, reachable: false, database: "", tables: {} };
  }
  const [reachable, tables] = await Promise.all([
    chClient.ping(),
    chClient.checkTables([...ANALYTICS_TABLES]),
  ]);
  return {
    configured: true,
    reachable,
    database: "context_proxy",
    tables,
  };
}

async function handleSpaces(
  _body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const { query, query_params } = sql.buildListSpaces();
  const rows = await chClient.query<{ space_id: string }>({ query, query_params });
  return { spaces: rows };
}

// ── Session-init ──

async function handleSessionInitSummary(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.sessionInitSummarySchema, body);
  const { query, query_params } = sql.buildSessionInitSummary(params);
  const rows = await chClient.query<Record<string, unknown>>({ query, query_params });
  const r = rows[0] ?? {};
  const currentRate = Number(r.current_tool_call_rate_pct ?? 0);
  const previousRate = Number(r.previous_tool_call_rate_pct ?? 0);
  const currentAvg = Number(r.current_avg_calls ?? 0);
  const previousAvg = Number(r.previous_avg_calls ?? 0);
  const currentBypass = Number(r.current_bypass_pct ?? 0);
  const previousBypass = Number(r.previous_bypass_pct ?? 0);

  return {
    tool_call_rate: {
      current_pct: currentRate,
      previous_pct: previousRate,
      delta_pp: round2(currentRate - previousRate),
    },
    avg_calls: {
      current_avg: currentAvg,
      previous_avg: previousAvg,
      delta: round2(currentAvg - previousAvg),
    },
    bypass_rate: {
      current_pct: currentBypass,
      previous_pct: previousBypass,
      delta_pp: round2(currentBypass - previousBypass),
      bypass_sessions: Number(r.bypass_sessions ?? 0),
      non_bypass_sessions: Number(r.non_bypass_sessions ?? 0),
    },
    distinct_init_sessions: Number(r.distinct_init_sessions ?? 0),
    total_bridge_calls: Number(r.total_bridge_calls ?? 0),
  };
}

async function handleSessionInitTimeseries(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.sessionInitTimeseriesSchema, body);
  const { query, query_params } = sql.buildSessionInitTimeseries(params);
  const rows = await chClient.query({ query, query_params });
  return { series: rows };
}

async function handleBypassReasons(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.bypassReasonsSchema, body);
  const { query, query_params } = sql.buildBypassReasons(params);
  const rows = await chClient.query({ query, query_params });
  return { reasons: rows };
}

// ── Tool calls ──

async function handleToolCallEndpointShare(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.toolCallEndpointShareSchema, body);
  const { query, query_params } = sql.buildToolCallEndpointShare(params);
  const rows = await chClient.query({ query, query_params });
  return { endpoints: rows };
}

async function handleToolCallTopBodies(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.toolCallTopBodiesSchema, body);
  const { query, query_params } = sql.buildToolCallTopBodies(params);
  const rows = await chClient.query({ query, query_params });
  return { items: rows };
}

async function handleToolCallTimeseries(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.toolCallTimeseriesSchema, body);
  const { query, query_params } = sql.buildToolCallTimeseries(params);
  const rows = await chClient.query({ query, query_params });
  return { series: rows };
}

async function handleToolCallList(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.toolCallListSchema, body);
  const [countRows, items] = await Promise.all([
    chClient.query<{ total: number }>(sql.buildToolCallListCount(params)),
    chClient.query(sql.buildToolCallList(params)),
  ]);
  return {
    total: Number(countRows[0]?.total ?? 0),
    offset: params.offset,
    limit: params.limit,
    items,
  };
}

async function handleToolCallWatermark(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.watermarkSchema, body);
  const { query, query_params } = sql.buildWatermark(params);
  const rows = await chClient.query<{
    user_id: string;
    call_count: number;
    max_timestamp: string;
    max_request_hash: string;
  }>({ query, query_params });

  const users: Record<string, string> = {};
  const userCounts: Record<string, number> = {};
  let count = 0;
  let maxTimestamp = "";
  let unassignedErrors = 0;

  for (const row of rows) {
    const uid = row.user_id ?? "";
    const callCount = Number(row.call_count ?? 0);
    count += callCount;
    if (row.max_timestamp > maxTimestamp) maxTimestamp = row.max_timestamp;

    if (uid) {
      userCounts[uid] = callCount;
      users[uid] = createHash("sha256")
        .update(`${callCount}\0${row.max_timestamp}\0${row.max_request_hash}`)
        .digest("hex");
    } else {
      unassignedErrors = callCount;
    }
  }

  const canonical = JSON.stringify(
    { count, max_timestamp: maxTimestamp, users },
    Object.keys({ count: 0, max_timestamp: "", users: {} }).sort(),
  );
  // Deterministic serialization for watermark
  const canonicalSorted = JSON.stringify(
    { count, max_timestamp: maxTimestamp, users },
    null, 0,
  ).split("").sort().join(""); // fallback — use proper canonical below
  const watermark = createHash("sha256")
    .update(JSON.stringify({ count, max_timestamp: maxTimestamp, users }, null, 0)
      // proper canonical: sort keys, no spaces
      .replace(/\s/g, ""))
    .digest("hex");

  // Proper canonical matching check-recall-telemetry.py:
  // json.dumps({"count": count, "max_timestamp": max_ts, "users": users}, sort_keys=True, separators=(",",":"))
  const canonicalObj: Record<string, unknown> = { count, max_timestamp: maxTimestamp, users };
  const sortedCanonical = JSON.stringify(canonicalObj, Object.keys(canonicalObj).sort());
  // Remove spaces after colons (JSON.stringify adds them)
  const compactCanonical = sortedCanonical.replace(/:\s/g, ":").replace(/,\s/g, ",");
  const correctWatermark = createHash("sha256").update(compactCanonical).digest("hex");

  return {
    watermark: correctWatermark,
    count,
    max_timestamp: maxTimestamp,
    users,
    user_counts: userCounts,
    unassigned_errors: unassignedErrors,
  };
}

async function handleToolCallDetailFetch(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.detailFetchSchema, body);
  const { query, query_params } = sql.buildDetailFetch(params);
  const rows = await chClient.query({ query, query_params });
  return { total: rows.length, rows };
}

// ── Usage ──

async function handleUsageSummary(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.usageSummarySchema, body);
  const { query, query_params } = sql.buildUsageSummary(params);
  const rows = await chClient.query({ query, query_params });
  return rows[0] ?? {};
}

async function handleUsageTimeseries(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.usageTimeseriesSchema, body);
  const { query, query_params } = sql.buildUsageTimeseries(params);
  const rows = await chClient.query({ query, query_params });
  return { series: rows };
}

async function handleUsageByModel(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.usageByModelSchema, body);
  const { query, query_params } = sql.buildUsageByModel(params);
  const rows = await chClient.query({ query, query_params });
  return { models: rows };
}

async function handleUsageList(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.usageListSchema, body);
  const [countRows, items] = await Promise.all([
    chClient.query<{ total: number }>(sql.buildUsageListCount(params)),
    chClient.query(sql.buildUsageList(params)),
  ]);
  return {
    total: Number(countRows[0]?.total ?? 0),
    offset: params.offset,
    limit: params.limit,
    items,
  };
}

async function handleUsageRawList(
  body: unknown,
  chClient: AnalyticsChClient,
): Promise<unknown> {
  const params = validate(schemas.usageRawListSchema, body);
  const [countRows, items] = await Promise.all([
    chClient.query<{ total: number }>(sql.buildUsageRawListCount(params)),
    chClient.query(sql.buildUsageRawList(params)),
  ]);
  return {
    total: Number(countRows[0]?.total ?? 0),
    offset: params.offset,
    limit: params.limit,
    items,
  };
}

// ── KP-33 retention ──

async function handleRetentionPurge(
  body: unknown,
  chClient: AnalyticsChClient,
  requestId: string,
  auth: V3AuthContext,
  deps: AnalyticsRouterDeps,
  instanceId: string,
): Promise<unknown> {
  const params = validate(retentionPurgeSchema, body);
  const cfg = parseAnalyticsRetentionConfig(deps.env?.() ?? (process.env as Record<string, string | undefined>));
  // Default-off: a disabled retention policy never mutates, even on an
  // explicit dry_run=false request.
  if (!cfg.enabled) {
    return { enabled: false, dry_run: true, days: 0, results: [], purged: false } satisfies RetentionResult;
  }
  const dryRun = params.dry_run ?? true;
  // One fixed cutoff for every table and for any retry of this operation.
  const cutoff = Math.floor(Date.now() / 1000) - cfg.days * 86400;
  const plan = buildRetentionPurgePlan({ enabled: cfg.enabled, days: cfg.days, dryRun, cutoff });
  const results: RetentionStepResult[] = [];

  // A real purge must not start unless a durable audit sink and an actor are
  // available. Falling back to another instance or silently skipping audit
  // would make an irreversible deletion untraceable.
  let metadata: Awaited<ReturnType<AnalyticsRouterDeps["getMetadataService"]>> | undefined;
  if (!dryRun) {
    metadata = await deps.getMetadataService(instanceId);
    if (!metadata || typeof (metadata as { appendRequiredAudit?: unknown }).appendRequiredAudit !== "function") {
      throw new Error("VALIDATION:retention audit persistence unavailable");
    }
    if (!auth.userId) throw new Error("VALIDATION:retention actor required");
    await metadata.appendRequiredAudit("analytics.retention.purge.prepared", auth.userId, {
      operation_id: requestId, instance_id: instanceId, cutoff, days: cfg.days,
    });
  }

  let deletionVerified = true;
  for (const step of plan.steps) {
    if (step.action === "count") {
      const rows = await chClient.query<{ count: number | string }>({ query: step.sql, query_params: step.params });
      results.push({ table: step.table, action: "count", matching_rows: parseCount(rows), purged: false });
      continue;
    }
    if (typeof chClient.mutate !== "function") {
      throw new Error("VALIDATION:analytics client does not support retention mutations");
    }
    try {
      // Count with the same fixed cutoff; step.sql is the ALTER statement.
      const countSql = `SELECT count() AS count FROM ${step.table} WHERE timestamp < toDateTime({cutoff:UInt32})`;
      const before = parseCount(await chClient.query<{ count: number | string }>({ query: countSql, query_params: step.params }));
      await chClient.mutate({ query: step.sql, query_params: step.params });
      // Independent verification: the matching set must be gone after the
      // mutation reported completion. A submitted-but-unfinished mutation or a
      // partial delete must not be reported as purged.
      const after = parseCount(await chClient.query<{ count: number | string }>({ query: countSql, query_params: step.params }));
      const tableComplete = after === 0;
      deletionVerified = deletionVerified && tableComplete;
      results.push({
        table: step.table,
        action: "delete",
        count_before: before,
        count_after: after,
        deleted_rows: Math.max(0, before - after),
        status: tableComplete ? "completed" : "failed",
        purged: tableComplete,
      });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      // A timeout/abort may leave the mutation running server-side: the row
      // state is unknown, not failed-and-safe-to-retry.
      const unknown = /timeout|timed out|abort/i.test(msg);
      deletionVerified = false;
      results.push({
        table: step.table,
        action: "delete",
        status: unknown ? "unknown" : "failed",
        error: msg,
        purged: false,
      });
    }
  }

  let auditStatus: "appended" | "failed" | "not_required" = "not_required";
  if (!dryRun && metadata && auth.userId) {
    try {
      await metadata.appendRequiredAudit("analytics.retention.purge.completed", auth.userId, {
        operation_id: requestId, instance_id: instanceId, cutoff, days: cfg.days,
        deletion_verified: deletionVerified, results,
      });
      auditStatus = "appended";
    } catch (err) {
      deps.logger.warn?.("[analytics]", "retention audit append failed", err);
      auditStatus = "failed";
    }
  }
  // Success requires both verified deletion and durable audit. A failed audit
  // never triggers another delete; it reports the state for reconciliation.
  const completed = !dryRun && deletionVerified && auditStatus === "appended";
  const purged = completed;
  return { enabled: true, dry_run: dryRun, days: cfg.days, cutoff, operation_id: requestId,
    results, purged, deletion_verified: dryRun ? undefined : deletionVerified, audit_status: auditStatus, completed } satisfies RetentionResult;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Strict COUNT parser. A missing row/field, a negative value, a non-integer or
 * an unsafe magnitude must fail closed; treating it as 0 would fabricate a
 * "fully purged" result from an empty query response.
 */
function parseCount(rows: Array<{ count?: number | string }>): number {
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("RETENTION_COUNT_INVALID");
  const raw = rows[0]?.count;
  const value = typeof raw === "string" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("RETENTION_COUNT_INVALID");
  }
  return value;
}
