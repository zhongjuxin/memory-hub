import type * as http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs, linkSync, unlinkSync, openSync, closeSync, fsyncSync, lstatSync, realpathSync } from "node:fs";
import { resolve, dirname, sep, join } from "node:path";
import { z } from "zod";
import { successEnvelope, errorEnvelope, resolveRequestId } from "./v2-router.js";
import type { Logger } from "../core/types.js";
import type { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { SessionValidationError, validatePathSegment, validateSessionAddBody, buildSessionObjectKey } from "../core/session/session-record.js";
import { consentHeader, resolveSessionCaptureAuthority, SessionConsentError, SessionConsentStore, SESSION_CONSENT_CONTRACT } from "./session-consent.js";

export const V3_SESSION_ADD_PATH = "/v3/session/add";
export interface V3SessionRouterDeps {
  resolveStorage: (instanceId: string) => Promise<StorageAdapter>;
  getMetadataService: (instanceId: string) => Promise<MetadataService>;
  logger: Logger;
}
const message = z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(1_000_000) }).strict();
const assistant = z.object({ role: z.literal("assistant"), content: z.string().max(1_000_000) }).strict();
/** v1 keeps the original SessionAddInput envelope, but current turn only. No system/tool/history. */
export const passiveTracePayload = z.object({
  source: z.literal("online"), started_at: z.string(), ended_at: z.string(),
  user_query: z.string().max(1_000_000), model: z.string().min(1).max(1000),
  messages: z.array(message).min(1).max(2), output: assistant,
}).strict().superRefine((v, ctx) => {
  if (v.messages[0]?.role !== "user" || (v.messages.length === 2 && v.messages[1]?.role !== "assistant") || v.user_query !== v.messages[0]?.content) ctx.addIssue({ code: "custom", message: "current user then optional assistant required; user_query must match" });
});
function required(headers: http.IncomingHttpHeaders, name: string): string {
  const value = consentHeader(headers, name);
  if (!value) throw new SessionConsentError(400, "TRACE_SCOPE_HEADERS_REQUIRED");
  validatePathSegment(name, value); return value;
}
/** Only actual LocalStorageBackend exposes synchronous publication. Remote adapters cannot fake it. */
function rootFor(storage: StorageAdapter): string {
  const backend = storage.getBackend();
  if (!(backend instanceof LocalStorageBackend)) throw new SessionConsentError(501, "TRACE_SYNC_PUBLICATION_UNSUPPORTED");
  return resolve(backend.getPublicationRoot());
}
function checkDirectory(root: string, destination: string): void {
  const base = realpathSync(root), parent = realpathSync(dirname(destination));
  if (!parent.startsWith(base + sep)) throw new SessionConsentError(403, "TRACE_PATH_AUTHORITY_DENIED");
  // Refuse symlink path components, not merely resolved escape.
  let path = root;
  for (const part of dirname(destination).slice(root.length + 1).split(sep)) {
    path = join(path, part);
    if (lstatSync(path).isSymbolicLink()) throw new SessionConsentError(403, "TRACE_PATH_AUTHORITY_DENIED");
  }
}
export async function handleV3SessionRoute(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, method: string,
  parseBody: (req: http.IncomingMessage) => Promise<unknown>, sendJson: (res: http.ServerResponse, status: number, body: unknown) => void,
  deps: V3SessionRouterDeps): Promise<boolean> {
  if (pathname !== V3_SESSION_ADD_PATH || method !== "POST") return false;
  const requestId = resolveRequestId(req.headers as Record<string, string | string[] | undefined>);
  let stage: string | undefined;
  try {
    const instanceId = required(req.headers, "x-tdai-service-id"), teamId = required(req.headers, "x-tdai-team-id");
    const actorId = required(req.headers, "x-tdai-user-id"), sessionId = required(req.headers, "x-tdai-session-id"), agentId = required(req.headers, "x-tdai-agent-id");
    const operationId = required(req.headers, "x-tdai-operation-id");
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(operationId)) throw new SessionConsentError(400, "TRACE_OPERATION_ID_INVALID");
    const meta = await deps.getMetadataService(instanceId);
    const authority = resolveSessionCaptureAuthority(meta, instanceId, req.headers, { teamId, agentId, actorId, sessionId });
    const first = authority.withCommitFence(() => authority.check("trace"));
    if (!first.allowed) throw new SessionConsentError(403, first.reason);
    // Check capability BEFORE parsing/staging body; unsupported remote persists zero content.
    const storage = await deps.resolveStorage(instanceId), root = rootFor(storage);
    const parsed = passiveTracePayload.parse(await parseBody(req));
    const input = validateSessionAddBody(parsed);
    const bytes = Buffer.from(JSON.stringify({ user: actorId, session: sessionId, ...input.record }));
    const payloadDigest = createHash("sha256").update(bytes).digest("hex");
    const objectKey = buildSessionObjectKey({ source: input.source, team: teamId, user: actorId, session: sessionId, startedAt: input.record.started_at });
    const destination = resolve(root, objectKey);
    if (!destination.startsWith(root + sep)) throw new SessionConsentError(403, "TRACE_PATH_AUTHORITY_DENIED");
    const store = new SessionConsentStore(meta, instanceId);
    // Durable receipt commits UNKNOWN before async preparation. It is never auto-replayed, even after crash.
    const operationKey = authority.withCommitFence(() => {
      const current = authority.check("trace");
      if (!current.allowed || current.version !== first.version || current.grant_id !== first.grant_id) throw new SessionConsentError(403, "CONSENT_CHANGED_BEFORE_STAGE");
      return store.effectOperation(authority.binding, { action: "claim", effect: "trace", operation_id: operationId,
        grant_id: first.grant_id!, version: first.version, payload_digest: payloadDigest }, "ingress");
    });
    const privateDir = join(root, ".session-consent-stage");
    await fs.mkdir(privateDir, { recursive: true, mode: 0o700 });
    if (lstatSync(privateDir).isSymbolicLink() || realpathSync(privateDir) !== join(realpathSync(root), ".session-consent-stage")) throw new SessionConsentError(403, "TRACE_PATH_AUTHORITY_DENIED");
    await fs.chmod(privateDir, 0o700);
    stage = join(privateDir, randomUUID());
    await fs.writeFile(stage, bytes, { flag: "wx", mode: 0o600 });
    await fs.mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    // fs staging is not a distributed SQLite transaction. A metadata receipt stays UNKNOWN on ambiguous ACK.
    // No await under this lock. Atomic hard-link is no-overwrite file CAS; stage then unlinked.
    authority.withCommitFence(() => {
      const current = authority.check("trace");
      if (!current.allowed || current.version !== first.version || current.grant_id !== first.grant_id) throw new SessionConsentError(403, "CONSENT_CHANGED_BEFORE_COMMIT");
      checkDirectory(root, destination);
      const fd = openSync(stage!, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
      linkSync(stage!, destination);
      unlinkSync(stage!); stage = undefined;
      const dirfd = openSync(dirname(destination), "r"); try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
      store.db.prepare("UPDATE f2_session_capture_effects SET state='COMPLETED' WHERE operation_key=? AND state='UNKNOWN'").run(operationKey);
    });
    sendJson(res, 200, successEnvelope({ contract_version: SESSION_CONSENT_CONTRACT, object_key: objectKey, bytes: bytes.length,
      operation_id: operationId, state: "COMPLETED", capture_decision: { effect: "trace", allowed: true, reason: "EXPLICIT_SESSION_CONSENT" } }, requestId));
  } catch (error) {
    const status = error instanceof SessionConsentError ? error.status : error instanceof SessionValidationError ? error.status : error instanceof z.ZodError ? 422 : 503;
    const reason = error instanceof SessionConsentError ? error.reason : error instanceof z.ZodError ? "TRACE_CURRENT_TURN_SCHEMA_REQUIRED" : "TRACE_WRITE_UNKNOWN_NO_REPLAY";
    sendJson(res, status, errorEnvelope(status, reason, requestId));
  } finally {
    if (stage) { try { await fs.unlink(stage); } catch { /* Owned private stage cleanup only. */ } }
  }
  return true;
}
