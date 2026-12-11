import { createHash, randomBytes, randomUUID } from "node:crypto";
import type * as http from "node:http";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type { MetadataService } from "../metadata/service/metadata-service.js";

/** Public selectors are never authority. Only this module reads the original user key. */
export type CaptureEffect = "l0" | "skill" | "trace";
export interface CaptureBinding {
  readonly instanceId: string; readonly teamId: string; readonly agentId: string;
  readonly actorId: string; readonly sessionId: string;
}
export interface ConsentProof { readonly grantId: string; readonly version: number }
export interface PersistedSessionCaptureProof extends CaptureBinding {
  readonly schemaVersion: 1; readonly source: "explicit-session-consent";
  readonly purpose: "passive-team-capture"; readonly scope: "current-session-interaction";
  readonly payloadScope: "current-user-assistant-only";
  readonly originalKeyId: string; readonly authEpoch: number; readonly grantId: string;
  readonly consentVersion: number; readonly expiresAtMs: number; readonly operationId: string;
  readonly effects: readonly CaptureEffect[];
  readonly effect: CaptureEffect; readonly payloadDigest: string; readonly ingressOperationKey: string;
}
export interface CaptureDecision {
  readonly allowed: boolean; readonly reason: string;
  readonly grant_id: string | null; readonly version: number; readonly expires_at_ms: number | null;
  readonly effects: readonly CaptureEffect[];
}
/** Server-owned closure; callers must not construct this from a JSON snapshot. No async under fence. */
export interface SessionCaptureAuthority {
  readonly binding: CaptureBinding;
  readonly authEpoch: number;
  check(effect: CaptureEffect): CaptureDecision;
  persistedProof(effect: CaptureEffect, operationId: string, payloadDigest: string): PersistedSessionCaptureProof;
  getPersistedProof(effect: CaptureEffect, operationId: string, payloadDigest: string): PersistedSessionCaptureProof;
  withCommitFence<T>(commit: () => T): T;
}
export class SessionConsentError extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason); }
}
function fail(status: number, reason: string): never { throw new SessionConsentError(status, reason); }
export const SESSION_CONSENT_PREFIX = "/v3/meta/session-consent/";
export const SESSION_CONSENT_CONTRACT = "session-consent-v1";
const selector = z.string().min(1).max(256).refine(v => v !== "." && v !== ".." && !/[\\/\u0000-\u001f\u007f-\u009f]/.test(v));
const tuple = z.object({ team_id: selector, agent_id: selector, session_id: selector });
const intent = tuple.extend({
  expected_version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  scope: z.literal("current-session-interaction"), purpose: z.literal("passive-team-capture"),
  payload_scope: z.literal("current-user-assistant-only"),
  effects: z.array(z.enum(["l0", "skill", "trace"])).min(1).max(3).refine(v => new Set(v).size === v.length),
  expires_at_ms: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const grantSchema = intent.extend({ action: z.literal("grant"), action_proof: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const revokeSchema = tuple.extend({ action: z.literal("revoke"), expected_version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), purpose: z.literal("passive-team-capture") }).strict();
const updateSchema = z.discriminatedUnion("action", [grantSchema, revokeSchema]);
const verifyFields = tuple.extend({ effect: z.enum(["l0", "skill", "trace"]), grant_id: z.string().uuid(), version: z.number().int().positive() });
const effectFields = verifyFields.extend({ operation_id: z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/), payload_digest: z.string().regex(/^[a-f0-9]{64}$/) });
const verifySchema = z.union([verifyFields.strict(), verifyFields.extend({ action: z.literal("check") }).strict(),
  effectFields.extend({ action: z.enum(["claim", "complete"]) }).strict()]);
export type SessionConsentVerifyRequest = z.infer<typeof verifySchema>;
export type SessionConsentUpdateRequest = z.infer<typeof updateSchema>;
export type SessionConsentChallengeRequest = Intent & { action: "grant" };
type Intent = z.infer<typeof intent>;
type Update = z.infer<typeof updateSchema>;
interface Subject { readonly actorId: string; readonly authEpoch: number; readonly keyId: string }
interface ConsentRow {
  instance_id: string; team_id: string; agent_id: string; actor_id: string; session_id: string;
  purpose: string; grant_id: string; version: number; auth_epoch: number; key_id: string;
  state: string; effects_json: string; expires_at_ms: number;
}
const where = "instance_id=? AND team_id=? AND agent_id=? AND actor_id=? AND session_id=? AND purpose='passive-team-capture'";
const denied = (reason: string, row?: ConsentRow): CaptureDecision => ({ allowed: false, reason, grant_id: row?.grant_id ?? null, version: row?.version ?? 0, expires_at_ms: row?.expires_at_ms ?? null, effects: [] });
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
export function consentHeader(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) fail(400, "DUPLICATE_CONSENT_HEADER");
  return value;
}
function synchronous<T>(fn: () => T): T {
  const value = fn();
  if (value && typeof (value as { then?: unknown }).then === "function") fail(500, "ASYNC_CONSENT_FENCE_FORBIDDEN");
  return value;
}
/** A dedicated durable authority in the metadata DB, NOT metadata team opt-in. */
export class SessionConsentStore {
  readonly db: DatabaseSync;
  private readonly authority: ReturnType<MetadataService["getWorkerFenceAuthority"]>;
  constructor(readonly meta: MetadataService, readonly instanceId: string) {
    if (meta.scopedInstanceId !== instanceId) fail(403, "CONSENT_INSTANCE_MISMATCH");
    if (!meta.rawStore.getRawDb || !meta.rawStore.runGovernanceTransaction) fail(501, "SESSION_CONSENT_SQLITE_UNSUPPORTED");
    this.authority = meta.getWorkerFenceAuthority(); this.db = this.authority.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS f2_session_consents (
      instance_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT NOT NULL, actor_id TEXT NOT NULL,
      session_id TEXT NOT NULL, purpose TEXT NOT NULL, grant_id TEXT NOT NULL, version INTEGER NOT NULL,
      auth_epoch INTEGER NOT NULL, key_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('granted','revoked')),
      effects_json TEXT NOT NULL, expires_at_ms INTEGER NOT NULL,
      PRIMARY KEY(instance_id,team_id,agent_id,actor_id,session_id,purpose));
      CREATE TABLE IF NOT EXISTS f2_session_consent_challenges (
      proof_hash TEXT PRIMARY KEY, intent_hash TEXT NOT NULL, key_id TEXT NOT NULL, auth_epoch INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL, consumed_at_ms INTEGER);
      CREATE TABLE IF NOT EXISTS f2_session_consent_audit (
      audit_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, actor_id TEXT NOT NULL, team_id TEXT NOT NULL,
      agent_id TEXT NOT NULL, session_id TEXT NOT NULL, grant_id TEXT NOT NULL, version INTEGER NOT NULL,
      action TEXT NOT NULL, effects_json TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS f2_session_trace_operations (
      operation_key TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('UNKNOWN','COMPLETED')),
      object_key TEXT, bytes INTEGER, created_at_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS f2_session_capture_effects (
      operation_key TEXT PRIMARY KEY, namespace TEXT NOT NULL, effect TEXT NOT NULL, operation_id TEXT NOT NULL,
      grant_id TEXT NOT NULL, version INTEGER NOT NULL, payload_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('UNKNOWN','COMPLETED')), created_at_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS f2_session_capture_proofs (proof_key TEXT PRIMARY KEY, proof_json TEXT NOT NULL);`);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = synchronous(fn); this.db.exec("COMMIT"); return value; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  /** Readonly synchronous checks; raw key stays exclusively in the request closure. */
  authenticate(originalKey: string): Subject {
    if (!originalKey || this.meta.isConfiguredMemorySystemUserKey(originalKey)) fail(401, "ORIGINAL_USER_KEY_REQUIRED");
    const row = this.db.prepare(`SELECT k.key_id,k.user_id,k.status,k.revoked_at,k.expires_at,u.status AS user_status,u.auth_epoch
      FROM meta_user_keys k JOIN meta_users u ON u.user_id=k.user_id WHERE k.key_value=?`).get(originalKey) as
      { key_id: string; user_id: string; status: string; revoked_at: string | null; expires_at: string | null; user_status: string; auth_epoch: number } | undefined;
    if (!row || row.status !== "active" || row.revoked_at !== null || row.user_status !== "active" ||
      (row.expires_at !== null && (!Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= Date.now()))) fail(401, "ORIGINAL_USER_KEY_INVALID");
    if (!Number.isSafeInteger(row.auth_epoch) || row.auth_epoch < 1) fail(401, "ORIGINAL_USER_EPOCH_INVALID");
    return { actorId: row.user_id, authEpoch: row.auth_epoch, keyId: row.key_id };
  }
  private key(binding: CaptureBinding): SQLInputValue[] { return [binding.instanceId, binding.teamId, binding.agentId, binding.actorId, binding.sessionId]; }
  private row(binding: CaptureBinding): ConsentRow | undefined {
    return this.db.prepare(`SELECT * FROM f2_session_consents WHERE ${where}`).get(...this.key(binding)) as unknown as ConsentRow | undefined;
  }
  assertSubject(originalKey: string, subject: Subject, binding: CaptureBinding, requireCapture: boolean): void {
    const current = this.authenticate(originalKey);
    if (current.actorId !== subject.actorId || binding.actorId !== subject.actorId || binding.instanceId !== this.instanceId || current.keyId !== subject.keyId) fail(403, "CONSENT_SUBJECT_MISMATCH");
    if (current.authEpoch !== subject.authEpoch) fail(409, "AUTH_EPOCH_STALE");
    // Base membership/agent checks and asset ACL checks use the existing typed metadata authority.
    this.authority.assertCurrent({ actorId: subject.actorId, authEpoch: subject.authEpoch, teamId: binding.teamId,
      agentId: binding.agentId, assetIds: [], actions: ["write"], operationId: "session-consent", requireCapture });
    if (requireCapture) {
      const assetId = `chat_memory-${binding.teamId}-${binding.agentId}`;
      const asset = this.db.prepare("SELECT status FROM meta_assets WHERE asset_id=?").get(assetId);
      if (!asset || !["active", "approved"].includes(String(asset.status))) fail(403, "CAPTURE_ASSET_UNAVAILABLE");
      this.authority.assertCurrent({ actorId: subject.actorId, authEpoch: subject.authEpoch, teamId: binding.teamId,
        agentId: binding.agentId, assetIds: [assetId], actions: ["write"], operationId: "session-consent", requireCapture: true });
    }
  }
  private digest(binding: CaptureBinding, subject: Subject, input: Intent): string {
    return hash(JSON.stringify([binding, subject.keyId, subject.authEpoch, input.expected_version,
      input.scope, input.purpose, input.payload_scope, [...input.effects].sort(), input.expires_at_ms]));
  }
  private expiry(expires: number): void {
    if (expires <= Date.now() || expires > Date.now() + 24 * 3600_000) fail(400, "CONSENT_EXPIRY_OUT_OF_RANGE");
  }
  challenge(originalKey: string, subject: Subject, input: Intent): unknown {
    const binding = this.binding(subject, input);
    return this.transaction(() => {
      this.assertSubject(originalKey, subject, binding, true); this.expiry(input.expires_at_ms);
      if ((this.row(binding)?.version ?? 0) !== input.expected_version) fail(409, "CONSENT_VERSION_CONFLICT");
      const proof = randomBytes(32).toString("hex"), expires = Date.now() + 120_000;
      this.db.prepare("INSERT INTO f2_session_consent_challenges VALUES(?,?,?,?,?,NULL)")
        .run(hash(proof), this.digest(binding, subject, input), subject.keyId, subject.authEpoch, expires);
      return { contract_version: SESSION_CONSENT_CONTRACT, action: "grant", action_proof: proof, challenge_expires_at_ms: expires };
    });
  }
  binding(subject: Subject, input: { team_id: string; agent_id: string; session_id: string }): CaptureBinding {
    return { instanceId: this.instanceId, teamId: input.team_id, agentId: input.agent_id, actorId: subject.actorId, sessionId: input.session_id };
  }
  update(originalKey: string, subject: Subject, input: Update): CaptureDecision {
    const binding = this.binding(subject, input);
    return this.transaction(() => {
      // Revoke is an actor-owned safety action even if the team/agent was subsequently removed.
      if (input.action === "grant") this.assertSubject(originalKey, subject, binding, true);
      else {
        const current = this.authenticate(originalKey);
        if (current.actorId !== subject.actorId || current.authEpoch !== subject.authEpoch || current.keyId !== subject.keyId) fail(403, "CONSENT_SUBJECT_MISMATCH");
      }
      const old = this.row(binding);
      if ((old?.version ?? 0) !== input.expected_version) fail(409, "CONSENT_VERSION_CONFLICT");
      if (input.action === "grant") {
        this.expiry(input.expires_at_ms);
        const changed = this.db.prepare(`UPDATE f2_session_consent_challenges SET consumed_at_ms=?
          WHERE proof_hash=? AND intent_hash=? AND key_id=? AND auth_epoch=? AND expires_at_ms>? AND consumed_at_ms IS NULL`)
          .run(Date.now(), hash(input.action_proof), this.digest(binding, subject, input), subject.keyId, subject.authEpoch, Date.now());
        if (changed.changes !== 1) fail(403, "CONSENT_ACTION_PROOF_INVALID");
      }
      const grantId = randomUUID(), version = input.expected_version + 1;
      const effects = input.action === "grant" ? [...input.effects].sort() : [];
      const expires = input.action === "grant" ? input.expires_at_ms : Date.now();
      this.db.prepare(`INSERT INTO f2_session_consents VALUES(?,?,?,?,?,'passive-team-capture',?,?,?,?,?,?,?)
        ON CONFLICT(instance_id,team_id,agent_id,actor_id,session_id,purpose) DO UPDATE SET
        grant_id=excluded.grant_id,version=excluded.version,auth_epoch=excluded.auth_epoch,key_id=excluded.key_id,
        state=excluded.state,effects_json=excluded.effects_json,expires_at_ms=excluded.expires_at_ms`)
        .run(...this.key(binding), grantId, version, subject.authEpoch, subject.keyId, input.action === "grant" ? "granted" : "revoked", JSON.stringify(effects), expires);
      this.db.prepare("INSERT INTO f2_session_consent_audit VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(randomUUID(), this.instanceId, subject.actorId, binding.teamId, binding.agentId, binding.sessionId, grantId, version, input.action, JSON.stringify(effects), expires, Date.now());
      return input.action === "grant" ? { allowed: true, reason: "EXPLICIT_SESSION_CONSENT", grant_id: grantId, version, expires_at_ms: expires, effects: effects as CaptureEffect[] } : denied("CONSENT_REVOKED", this.row(binding));
    });
  }
  inspect(originalKey: string, subject: Subject, binding: CaptureBinding, effect?: CaptureEffect, proof?: ConsentProof): CaptureDecision {
    const row = this.row(binding);
    try { this.assertSubject(originalKey, subject, binding, false); }
    catch { return denied("CONSENT_CURRENT_AUTHORITY_DENIED", row); }
    if (!row) return denied("CONSENT_ABSENT");
    if (row.state !== "granted") return denied("CONSENT_REVOKED", row);
    if (row.auth_epoch !== subject.authEpoch || row.key_id !== subject.keyId) return denied("CONSENT_KEY_OR_EPOCH_STALE", row);
    if (row.expires_at_ms <= Date.now()) return denied("CONSENT_EXPIRED", row);
    if (proof && (proof.grantId !== row.grant_id || proof.version !== row.version)) return denied("CONSENT_VERSION_STALE", row);
    let effects: CaptureEffect[];
    try { effects = z.array(z.enum(["l0", "skill", "trace"])).min(1).max(3).parse(JSON.parse(row.effects_json)); }
    catch { return denied("CONSENT_ROW_INVALID", row); }
    if (effect && !effects.includes(effect)) return denied("CONSENT_EFFECT_DENIED", row);
    try { this.assertSubject(originalKey, subject, binding, true); }
    catch { return denied("CAPTURE_CURRENT_AUTHORITY_DENIED", row); }
    return { allowed: true, reason: "EXPLICIT_SESSION_CONSENT", grant_id: row.grant_id, version: row.version, expires_at_ms: row.expires_at_ms, effects };
  }
  effectOperation(binding: CaptureBinding, input: { action: "claim" | "complete"; effect: CaptureEffect; operation_id: string; grant_id: string; version: number; payload_digest: string }, namespace = "dispatch"): string {
    // Root operation excludes grant version deliberately: rotating consent cannot replay UNKNOWN.
    const operationKey = hash(JSON.stringify([namespace, binding, "passive-team-capture", input.effect, input.operation_id]));
    if (input.action === "claim") {
      if (this.db.prepare("SELECT 1 FROM f2_session_capture_effects WHERE operation_key=?").get(operationKey)) fail(409, "CAPTURE_UNKNOWN_OR_COMPLETED_NO_REPLAY");
      this.db.prepare("INSERT INTO f2_session_capture_effects VALUES(?,?,?,?,?,?,?,'UNKNOWN',?)")
        .run(operationKey, namespace, input.effect, input.operation_id, input.grant_id, input.version, input.payload_digest, Date.now());
    } else {
      const row = this.db.prepare("SELECT * FROM f2_session_capture_effects WHERE operation_key=?").get(operationKey);
      if (!row) fail(404, "CAPTURE_OPERATION_NOT_FOUND");
      if (row.grant_id !== input.grant_id || row.version !== input.version || row.payload_digest !== input.payload_digest) fail(409, "CAPTURE_OPERATION_CONFLICT");
      this.db.prepare("UPDATE f2_session_capture_effects SET state='COMPLETED' WHERE operation_key=?").run(operationKey);
    }
    return operationKey;
  }
  traceClaim(binding: CaptureBinding, operationId: string): string {
    const operationKey = hash(JSON.stringify([binding, operationId]));
    return this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM f2_session_trace_operations WHERE operation_key=?").get(operationKey)) fail(409, "TRACE_UNKNOWN_OR_COMPLETED_NO_REPLAY");
      this.db.prepare("INSERT INTO f2_session_trace_operations VALUES(?,'UNKNOWN',NULL,NULL,?)").run(operationKey, Date.now());
      return operationKey;
    });
  }
  traceSettle(operationKey: string, objectKey: string, bytes: number): void {
    this.db.prepare("UPDATE f2_session_trace_operations SET state='COMPLETED',object_key=?,bytes=? WHERE operation_key=? AND state='UNKNOWN'").run(objectKey, bytes, operationKey);
  }
}
/** Proof headers select a durable grant; they are not credentials and cannot mint one. */
export function resolveSessionCaptureAuthority(meta: MetadataService, instanceId: string, headers: http.IncomingHttpHeaders,
  selectors: { teamId: string; agentId: string; sessionId: string; actorId?: string }): SessionCaptureAuthority {
  const store = new SessionConsentStore(meta, instanceId);
  const originalKey = consentHeader(headers, "x-tdai-user-key") ?? "";
  const subject = store.authenticate(originalKey);
  if (selectors.actorId !== undefined && selectors.actorId !== subject.actorId) fail(403, "CONSENT_SUBJECT_MISMATCH");
  for (const value of [instanceId, selectors.teamId, selectors.agentId, selectors.sessionId]) selector.parse(value);
  const binding: CaptureBinding = { instanceId, teamId: selectors.teamId, agentId: selectors.agentId, sessionId: selectors.sessionId, actorId: subject.actorId };
  const grantId = consentHeader(headers, "x-tdai-consent-grant-id"), version = consentHeader(headers, "x-tdai-consent-version");
  const proof = grantId && version && /^[1-9][0-9]*$/.test(version) && Number.isSafeInteger(Number(version)) ? { grantId, version: Number(version) } : undefined;
  const mint = (effect: CaptureEffect, operationId: string, payloadDigest: string): PersistedSessionCaptureProof => {
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(operationId) || !/^[a-f0-9]{64}$/.test(payloadDigest)) fail(400, "CAPTURE_OPERATION_ID_OR_DIGEST_INVALID");
    const current = proof ? store.inspect(originalKey, subject, binding, effect, proof) : denied("CONSENT_PROOF_REQUIRED");
    if (!current.allowed || !current.grant_id || !current.expires_at_ms) fail(403, current.reason);
    const ingressOperationKey = hash(JSON.stringify(["ingress", binding, "passive-team-capture", effect, operationId]));
    const value: PersistedSessionCaptureProof = Object.freeze({ ...binding, schemaVersion: 1, source: "explicit-session-consent", purpose: "passive-team-capture",
      scope: "current-session-interaction", payloadScope: "current-user-assistant-only", originalKeyId: subject.keyId,
      authEpoch: subject.authEpoch, grantId: current.grant_id, consentVersion: current.version,
      expiresAtMs: current.expires_at_ms, operationId, effects: Object.freeze([...current.effects]), effect, payloadDigest, ingressOperationKey });
    const proofKey = hash(JSON.stringify(value));
    store.db.prepare("INSERT OR IGNORE INTO f2_session_capture_proofs VALUES(?,?)").run(proofKey, JSON.stringify(value));
    return value;
  };
  const authority: SessionCaptureAuthority = Object.freeze({ binding: Object.freeze(binding), authEpoch: subject.authEpoch,
    check: (effect: CaptureEffect) => proof ? store.inspect(originalKey, subject, binding, effect, proof) : denied("CONSENT_PROOF_REQUIRED"),
    persistedProof: mint, getPersistedProof: mint,
    // No awaits, no raw key persistence, and no service identity fallback.
    withCommitFence: <T>(commit: () => T) => store.transaction(commit),
  });
  authorityStores.set(authority, store);
  return authority;
}
const persistedProofSchema = z.object({
  instanceId: selector, teamId: selector, agentId: selector, actorId: selector, sessionId: selector,
  schemaVersion: z.literal(1), source: z.literal("explicit-session-consent"), purpose: z.literal("passive-team-capture"),
  scope: z.literal("current-session-interaction"), payloadScope: z.literal("current-user-assistant-only"),
  originalKeyId: z.string().min(1), authEpoch: z.number().int().positive(), grantId: z.string().uuid(),
  consentVersion: z.number().int().positive(), expiresAtMs: z.number().int().positive(),
  operationId: z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/), effects: z.array(z.enum(["l0", "skill", "trace"])).min(1).max(3),
  effect: z.enum(["l0", "skill", "trace"]), payloadDigest: z.string().regex(/^[a-f0-9]{64}$/), ingressOperationKey: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
/** Readonly synchronous worker final gate. Call inside the caller's metadata commit fence and
 * before external dispatch. This validates authoritative DB rows, not serialized JS provenance.
 */
export function assertPersistedCaptureProofCurrent(meta: MetadataService, proof: PersistedSessionCaptureProof, effect: CaptureEffect = "skill"): void {
  const parsed = persistedProofSchema.safeParse(proof);
  if (!parsed.success) fail(403, "CAPTURE_PERSISTED_PROOF_INVALID");
  const p = parsed.data;
  if (meta.scopedInstanceId !== p.instanceId) fail(403, "CONSENT_INSTANCE_MISMATCH");
  if (!p.effects.includes(effect)) fail(403, "CONSENT_EFFECT_DENIED");
  const authority = meta.getWorkerFenceAuthority(), db = authority.db;
  const registered = db.prepare("SELECT proof_json FROM f2_session_capture_proofs WHERE proof_key=?").get(hash(JSON.stringify(proof)));
  if (!registered || registered.proof_json !== JSON.stringify(proof)) fail(403, "CAPTURE_PROOF_NOT_SERVER_MINTED");
  const expectedIngress = hash(JSON.stringify(["ingress", { instanceId: p.instanceId, teamId: p.teamId, agentId: p.agentId, sessionId: p.sessionId, actorId: p.actorId }, "passive-team-capture", p.effect, p.operationId]));
  if (p.effect !== effect || p.ingressOperationKey !== expectedIngress) fail(403, "CAPTURE_PROOF_SCOPE_MISMATCH");
  const key = db.prepare("SELECT status,revoked_at,expires_at FROM meta_user_keys WHERE key_id=? AND user_id=?").get(p.originalKeyId, p.actorId);
  if (!key || key.status !== "active" || key.revoked_at !== null || (key.expires_at !== null && (!Number.isFinite(Date.parse(String(key.expires_at))) || Date.parse(String(key.expires_at)) <= Date.now()))) fail(403, "CONSENT_ORIGINAL_KEY_REVOKED");
  const row = db.prepare(`SELECT * FROM f2_session_consents WHERE ${where}`).get(p.instanceId, p.teamId, p.agentId, p.actorId, p.sessionId) as unknown as ConsentRow | undefined;
  if (!row || row.state !== "granted" || row.grant_id !== p.grantId || row.version !== p.consentVersion ||
      row.key_id !== p.originalKeyId || row.auth_epoch !== p.authEpoch || row.expires_at_ms !== p.expiresAtMs || row.expires_at_ms <= Date.now()) fail(403, "CAPTURE_PERSISTED_PROOF_STALE");
  const effects = z.array(z.enum(["l0", "skill", "trace"])).safeParse(JSON.parse(row.effects_json));
  if (!effects.success || !effects.data.includes(effect) || p.effects.some(v => !effects.data.includes(v))) fail(403, "CONSENT_EFFECT_DENIED");
  const assetId = `chat_memory-${p.teamId}-${p.agentId}`;
  const asset = db.prepare("SELECT status FROM meta_assets WHERE asset_id=?").get(assetId);
  if (!asset || !["active", "approved"].includes(String(asset.status))) fail(403, "CAPTURE_ASSET_UNAVAILABLE");
  authority.assertCurrent({ actorId: p.actorId, authEpoch: p.authEpoch, teamId: p.teamId, agentId: p.agentId,
    assetIds: [assetId], actions: ["write"], operationId: p.operationId, requireCapture: true });
}
const authorityStores = new WeakMap<SessionCaptureAuthority, SessionConsentStore>();
/** Passive Skill/trace ingress hook. Claims a separate durable UNKNOWN before any publication.
 * Callers MUST supply a synchronous final publication (async backends are unsupported).
 * Active explicit conversation/add is not a passive sink and must not call this hook.
 */
export function commitSessionCapture<T>(authority: SessionCaptureAuthority, effect: CaptureEffect, operationId: string,
  payloadDigest: string, commitSync: () => T): T {
  const store = authorityStores.get(authority);
  if (!store) fail(403, "SERVER_CAPTURE_AUTHORITY_REQUIRED");
  if (commitSync.constructor.name === "AsyncFunction") fail(501, "CAPTURE_SYNC_PUBLICATION_UNSUPPORTED");
  const decision = authority.withCommitFence(() => authority.check(effect));
  if (!decision.allowed || !decision.grant_id) fail(403, decision.reason);
  const input = effectFields.parse({ team_id: authority.binding.teamId, agent_id: authority.binding.agentId,
    session_id: authority.binding.sessionId, effect, operation_id: operationId, payload_digest: payloadDigest,
    grant_id: decision.grant_id, version: decision.version });
  store.transaction(() => { const current = authority.check(effect); if (!current.allowed) fail(403, current.reason);
    store.effectOperation(authority.binding, { ...input, action: "claim" }, "ingress"); });
  return authority.withCommitFence(() => {
    const current = authority.check(effect);
    if (!current.allowed || current.grant_id !== input.grant_id || current.version !== input.version) fail(403, current.reason);
    const value = synchronous(commitSync);
    store.effectOperation(authority.binding, { ...input, action: "complete" }, "ingress");
    return value;
  });
}
export async function handleSessionConsentRoute(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, method: string,
  parseBody: (req: http.IncomingMessage) => Promise<unknown>, sendJson: (res: http.ServerResponse, status: number, body: unknown) => void,
  deps: { getMetadataService: (instanceId: string) => Promise<MetadataService> }): Promise<boolean> {
  if (!pathname.startsWith(SESSION_CONSENT_PREFIX)) return false;
  const respond = (status: number, data: unknown, reason = "ok") => sendJson(res, status, { code: status === 200 ? 0 : status, message: reason, data });
  try {
    const action = pathname.slice(SESSION_CONSENT_PREFIX.length);
    if (method !== "POST" || !["challenge", "get", "update", "verify"].includes(action)) fail(405, "CONSENT_ROUTE_NOT_ALLOWED");
    const instanceId = selector.parse(consentHeader(req.headers, "x-tdai-service-id"));
    const meta = await deps.getMetadataService(instanceId), store = new SessionConsentStore(meta, instanceId);
    const originalKey = consentHeader(req.headers, "x-tdai-user-key") ?? "";
    const subject = store.authenticate(originalKey); // Authenticate BEFORE consuming/parsing any body.
    const body = await parseBody(req);
    let result: unknown;
    if (action === "challenge") result = store.challenge(originalKey, subject, intent.extend({ action: z.literal("grant") }).strict().parse(body));
    else if (action === "update") result = store.update(originalKey, subject, updateSchema.parse(body));
    else if (action === "get") {
      const input = tuple.strict().parse(body), binding = store.binding(subject, input);
      result = store.transaction(() => store.inspect(originalKey, subject, binding));
    } else {
      const input = verifySchema.parse(body), binding = store.binding(subject, input);
      result = store.transaction(() => {
        const decision = store.inspect(originalKey, subject, binding, input.effect, { grantId: input.grant_id, version: input.version });
        if ("operation_id" in input) {
          const currentSubject = store.authenticate(originalKey);
          if (currentSubject.actorId !== subject.actorId || currentSubject.keyId !== subject.keyId || currentSubject.authEpoch !== subject.authEpoch) fail(403, "CONSENT_SUBJECT_MISMATCH");
          if (input.action === "claim" && !decision.allowed) fail(403, decision.reason);
          store.effectOperation(binding, input);
          return { ...(input.action === "claim" ? decision : {}), operation_id: input.operation_id, effect: input.effect,
            payload_digest: input.payload_digest, state: input.action === "claim" ? "UNKNOWN" : "COMPLETED" };
        }
        return decision;
      });
    }
    respond(200, { contract_version: SESSION_CONSENT_CONTRACT, ...result as object });
  } catch (error) {
    const typed = error as { code?: string };
    const status = error instanceof SessionConsentError ? error.status : error instanceof z.ZodError ? 400 : typed.code === "permission_denied" ? 403 : typed.code === "AUTH_EPOCH_STALE" ? 409 : 503;
    const reason = error instanceof SessionConsentError ? error.reason : error instanceof z.ZodError ? "INVALID_CONSENT_REQUEST" : status === 403 ? "CONSENT_AUTHORITY_DENIED" : "CONSENT_AUTHORITY_UNAVAILABLE";
    respond(status, { allowed: false, effects: [], reason }, reason);
  }
  return true;
}
