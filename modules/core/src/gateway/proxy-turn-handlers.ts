import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { issueWorkerContext, type TrustedWorkerContext } from "../core/state/trusted-worker.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { z } from "zod";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";
import {
  TurnReceiptError, TurnReceiptStore, type TurnScope,
} from "../core/store/sqlite/turn-receipt-store.js";

/** This context is installed by v2-router after verifying the original user_key.
 * It is never read from JSON, a service credential, or an identity header alone.
 */
export interface ProxyTurnTrustedActor {
  userId: string;
  authEpoch: number;
  revalidate: () => Promise<{ userId: string; authEpoch: number }>;
  /** Synchronous local-metadata fence required for completion inside the L0 transaction. */
  revalidateSync?: () => void;
  /** Holds the authoritative metadata SQLite writer lock across the synchronous memory commit. */
  withCommitFence?: <T>(fn: () => T) => T;
}
interface ProxyTurnDeps {
  getStore: () => unknown;
  requestTrustedActor?: ProxyTurnTrustedActor;
  requestIsolation?: { teamId?: string; userId: string; agentId: string; sessionId: string; taskId?: string };
  /** B captures this request's trusted worker grant; only these committed IDs may be extracted. */
  onTurnCommitted?: (acceptedIds: string[]) => Promise<void>;
  requestWorkerContext?: import("../core/state/trusted-worker.js").TrustedWorkerContext;
  requestCaptureAuthority?: import("./session-consent.js").SessionCaptureAuthority;
  getMetadataService?: (instanceId: string) => Promise<MetadataService>;
  logger?: { warn: (message: string) => void };
}
const operationId = z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/);
const hash = z.string().regex(/^[a-fA-F0-9]{64}$/).transform(value => value.toLowerCase());
const claimSchema = z.object({
  operation_id: operationId,
  request_hash: hash,
  protocol: z.enum(["anthropic", "responses", "openai-chat"]),
});
const completionSchema = claimSchema.extend({
  outcome: z.enum(["success", "http_error", "sse_error", "empty", "truncated", "cancelled", "unknown"]),
  upstream_status: z.number().int().min(0).max(599),
  usage_unknown: z.boolean(),
  usage: z.record(z.string().min(1).max(100), z.number().finite().nonnegative()).optional(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(1_000_000) }).strict()).max(2).optional(),
  tool_calls: z.array(z.object({ id: z.string().max(1000), name: z.string().min(1).max(1000), arguments: z.string().max(1_000_000) })).max(1000).optional(),
}).superRefine((input, ctx) => {
  if (input.outcome === "success" && (input.upstream_status < 200 || input.upstream_status >= 300)) {
    ctx.addIssue({ code: "custom", message: "success requires 2xx upstream_status" });
  }
  if (!input.usage_unknown && !input.usage) {
    ctx.addIssue({ code: "custom", message: "known usage requires usage" });
  }
});
const getSchema = z.object({ operation_id: operationId, request_hash: hash.optional() });
const helpers = new WeakMap<DatabaseSync, TurnReceiptStore>();

function receiptStore(deps: ProxyTurnDeps): TurnReceiptStore {
  const store = deps.getStore() as { getRawDb?: () => DatabaseSync; isDegraded?: () => boolean } | undefined;
  if (!store?.getRawDb || store.isDegraded?.()) throw new TurnReceiptError(503, "ATOMIC_TURN_STORE_UNAVAILABLE");
  const db = store.getRawDb();
  let helper = helpers.get(db);
  if (!helper) { helper = new TurnReceiptStore(db); helpers.set(db, helper); }
  return helper;
}
function scopeFor(body: unknown, auth: V2AuthContext, deps: ProxyTurnDeps): TurnScope {
  const actor = deps.requestTrustedActor;
  if (!actor?.userId || !Number.isSafeInteger(actor.authEpoch) || actor.authEpoch < 1 || typeof actor.revalidate !== "function") {
    throw new TurnReceiptError(401, "TRUSTED_USER_AUTH_REQUIRED");
  }
  const iso = deps.requestIsolation;
  const input = (body && typeof body === "object" && !Array.isArray(body)) ? body as Record<string, unknown> : {};
  if (!iso || ![iso.teamId, iso.agentId, iso.userId, iso.sessionId].every(value => typeof value === "string" && value.trim().length > 0)) {
    throw new TurnReceiptError(422, "TURN_ISOLATION_REQUIRED");
  }
  if (iso.userId !== actor.userId) throw new TurnReceiptError(403, "SUBJECT_MISMATCH");
  for (const [field, expected] of Object.entries({ team_id: iso.teamId, agent_id: iso.agentId, user_id: actor.userId, session_id: iso.sessionId })) {
    if (input[field] !== undefined && input[field] !== expected) throw new TurnReceiptError(403, "ISOLATION_MISMATCH");
  }
  // No default buckets: the router must resolve selectors before authenticating.
  return { serviceId: auth.serviceId, teamId: iso.teamId!, agentId: iso.agentId, userId: actor.userId, sessionId: iso.sessionId, taskId: iso.taskId };
}
async function revalidate(deps: ProxyTurnDeps): Promise<number> {
  const actor = deps.requestTrustedActor!;
  const current = await actor.revalidate();
  if (!current || current.userId !== actor.userId) throw new TurnReceiptError(403, "SUBJECT_MISMATCH");
  if (current.authEpoch !== actor.authEpoch) throw new TurnReceiptError(409, "AUTH_EPOCH_STALE");
  return current.authEpoch;
}
function failure(error: unknown, requestId: string): ApiResponseEnvelope {
  if (error instanceof TurnReceiptError) return { code: error.status, message: error.reason, request_id: requestId, data: { reason: error.reason } };
  if (error instanceof z.ZodError) return { code: 400, message: "INVALID_TURN_REQUEST", request_id: requestId, data: { reason: "INVALID_TURN_REQUEST", issues: error.issues.map(issue => ({ path: issue.path.join("."), message: issue.message })) } };
  // B's trusted revalidation helper currently throws these exact safe tokens.
  // Only allowlisted messages cross the API boundary; arbitrary errors never do.
  const trustedReasons: Record<string, number> = { AUTH_EPOCH_STALE: 409, TEAM_AUTH_REVOKED: 403, AGENT_AUTH_REVOKED: 403, ASSET_AUTH_REVOKED: 403 };
  if (error instanceof Error && trustedReasons[error.message]) {
    return { code: trustedReasons[error.message], message: error.message, request_id: requestId, data: { reason: error.message } };
  }
  // B's trusted revalidation helper can also throw a status/code error. Never leak keys,
  // SQL, raw request data or exception text into a receipt/API error.
  const typed = error as { status?: unknown; code?: unknown; reason?: unknown } | null;
  if (typed?.code === "AUTH_EPOCH_STALE" || typed?.code === "permission_denied") {
    const reason = typed.code === "AUTH_EPOCH_STALE" ? "AUTH_EPOCH_STALE" : "TURN_AUTHORIZATION_REVOKED";
    return { code: typed.code === "AUTH_EPOCH_STALE" ? 409 : 403, message: reason, request_id: requestId, data: { reason } };
  }
  const status = typeof typed?.status === "number" && [401, 403, 409, 503].includes(typed.status) ? typed.status : 503;
  const reason = typeof typed?.reason === "string" && /^[A-Z_]{1,80}$/.test(typed.reason) ? typed.reason : "TURN_COMMIT_UNAVAILABLE";
  return { code: status, message: reason, request_id: requestId, data: { reason } };
}

type TurnHandler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;

/** Mount as extra routes; B owns v2-router/server and its trusted actor gate. */
export function makeProxyTurnRouteTable(): Record<string, TurnHandler> {
  return Object.fromEntries((["claim", "complete", "get"] as const).map(action => [
    `/v3/proxy/turn/${action}`,
    async (body: unknown, auth: V2AuthContext, requestId: string, rawDeps: unknown): Promise<ApiResponseEnvelope> => {
      const deps = rawDeps as ProxyTurnDeps;
      try {
        const scope = scopeFor(body, auth, deps);
        const input = action === "complete" ? completionSchema.parse(body) : action === "claim" ? claimSchema.parse(body) : getSchema.parse(body);
        // Initialize/migrate before final authorization, then no awaits between the
        // final original-key/state/epoch recheck and the synchronous DB transaction.
        const store = receiptStore(deps);
        const epoch = await revalidate(deps);
        const fence = deps.requestTrustedActor?.withCommitFence;
        if (typeof fence !== "function") throw new TurnReceiptError(503, "TURN_AUTHORITY_FENCE_UNAVAILABLE");
        let data: unknown;
        if (action === "claim") {
          data = fence(() => store.claim(scope, claimSchema.parse(input), epoch, requestId));
        } else if (action === "get") {
          data = fence(() => store.get(scope, input.operation_id, input.request_hash));
        } else {
          const completion = completionSchema.parse(input);
          const guard = deps.requestTrustedActor?.revalidateSync;
          if (typeof guard !== "function") throw new TurnReceiptError(503, "TURN_AUTHORITY_FENCE_UNAVAILABLE");
          let passiveWorker: TrustedWorkerContext | undefined;
          const capture = deps.requestCaptureAuthority;
          if (completion.outcome === "success" && capture && deps.getMetadataService && capture.check("l0").allowed && capture.check("skill").allowed) {
            try {
              const meta = await deps.getMetadataService(scope.serviceId);
              const digest = createHash("sha256").update(JSON.stringify({ messages: completion.messages ?? [], tool_calls: completion.tool_calls ?? [] })).digest("hex");
              const proof = capture.withCommitFence(() => capture.getPersistedProof("skill", completion.operation_id, digest));
              // Mint only from this exact current turn; never use the router's old explicit-write context.
              passiveWorker = await issueWorkerContext(meta, { actorId: scope.userId, keyId: proof.originalKeyId,
                instanceId: scope.serviceId, teamId: scope.teamId, agentId: scope.agentId,
                assetId: `chat_memory-${scope.teamId}-${scope.agentId}`, epoch: proof.authEpoch,
                operationId: completion.operation_id, sessionId: scope.sessionId, captureMode: "passive", captureConsentProof: proof });
            } catch { deps.logger?.warn("[proxy-turn] passive worker authority unavailable; receipt remains independent"); }
          }
          const committed = fence(() => store.complete(scope, completion, epoch, requestId, guard, passiveWorker, capture));
          data = committed;
          // Only committed successful L0 may signal L1. B's closure binds this
          // exact input set to its server-minted worker grant, never old history.
          // Failure outcomes and duplicate completion cannot reach this hook.
          if (completion.outcome === "success" && committed.accepted_ids.length && deps.onTurnCommitted) {
            try { await deps.onTurnCommitted(committed.accepted_ids); }
            catch { deps.logger?.warn("[proxy-turn] committed L0; trusted pipeline notification unavailable"); }
          }
        }
        return { code: 0, message: "ok", request_id: requestId, data };
      } catch (error) { return failure(error, requestId); }
    },
  ]));
}
