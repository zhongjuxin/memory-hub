/** Core session-consent-v1 client. No feature flag, selector, service credential
 * or caller boolean authorizes passive capture. Credentials stay in RAM-only
 * closures; no challenge/update is performed on behalf of the user. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { TdaiIdentity } from "./tdai/types.js";
import type { SessionStore } from "./session/store.js";
import type { SessionInitState, SessionInfo } from "./session/types.js";
import { MetadataClient } from "./meta/client.js";

export type CaptureEffect = "l0" | "skill" | "trace";
export interface ConsentTuple { team_id: string; agent_id: string; session_id: string }
export interface ConsentProof { grant_id: string; version: number }
/** Exact public Core DTO. Actor, keyId and authEpoch remain Core-owned. */
export interface CaptureDecision {
  allowed: boolean; reason: string; grant_id: string | null; version: number;
  expires_at_ms: number | null; effects: readonly CaptureEffect[];
}
interface CoreDecision extends CaptureDecision { contract_version: "session-consent-v1" }
interface EffectReceipt { contract_version: "session-consent-v1"; operation_id: string; effect: CaptureEffect; payload_digest: string; state: "UNKNOWN" | "COMPLETED" }
export interface CaptureTransport { endpoint: string; apiKey: string; serviceId: string; timeoutMs: number }
type SessionStatusHeader = "x-tdai-session-reset" | "x-tdai-session-reset-reason" | "x-tdai-session-reset-consent-version" | "x-tdai-session-rebind";
interface Frame { operationId: string; lease: CaptureLease | null; blocked?: boolean; priorBindingOnly?: boolean; statuses?: Partial<Record<SessionStatusHeader, string>> }
const frames = new AsyncLocalStorage<Frame>();
// RAM-only extra race fence. Core remains final authority across processes.
const resetGenerations = new Map<string, number>();
const generationKey = (service: string, actor: string, tuple: ConsentTuple): string => JSON.stringify([service, actor, tuple.team_id, tuple.agent_id, tuple.session_id]);
export function suppressCaptureForRequest(): void { const frame = frames.getStore(); if (frame) { frame.blocked = true; frame.lease = null; } }
export function holdPriorBindingForRequest(): void { const frame = frames.getStore(); if (frame) { frame.priorBindingOnly = true; frame.blocked = true; frame.lease = null; } }
export function priorBindingOnlyForRequest(): boolean { return frames.getStore()?.priorBindingOnly === true; }
/** Only bounded public status tokens, never credentials/selectors/content. */
export function setSessionStatus(name: SessionStatusHeader, value: string): void {
  const frame = frames.getStore();
  if (frame && /^[A-Za-z0-9_-]{1,120}$/.test(value)) (frame.statuses ??= {})[name] = value;
}
export function withSessionStatusHeaders(response: Response): Response {
  const statuses = frames.getStore()?.statuses;
  if (!statuses || !Object.keys(statuses).length) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(statuses)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
export type CaptureDispatch = "completed" | "disabled" | "unknown" | "no-replay";

/** New isolated frame at each actual runner entry, including streaming EOF. */
export function withCaptureRequest<T>(operationId: string | undefined, run: () => Promise<T>): Promise<T> {
  return frames.run({ operationId: operationId && /^[A-Za-z0-9._:-]{8,200}$/.test(operationId) ? operationId : randomUUID(), lease: null }, run);
}
export function captureLeaseForRequest(): CaptureLease | null { return frames.getStore()?.lease ?? null; }
export function captureOperationId(): string { return frames.getStore()?.operationId ?? randomUUID(); }
/** Bind delayed stream callbacks to this exact frame, never another request. */
export function captureContinuation(): <T>(run: () => Promise<T>) => Promise<T> {
  const frame = frames.getStore();
  return run => frame ? frames.run(frame, run) : run();
}

/** Local session/cache only supplies selectors. Core authenticates the ORIGINAL
 * key against the current tuple, epoch, membership, agent and capture ACL. */
export async function bindCaptureConsent(transport: CaptureTransport, identity: TdaiIdentity | null, currentUser: string, authenticatedActor: string): Promise<void> {
  const frame = frames.getStore();
  if (!frame) return;
  frame.lease = null;
  if (frame.blocked) return;
  if (!identity?.userKey || !transport.endpoint || !transport.serviceId || !authenticatedActor || identity.userId !== authenticatedActor) return;
  const lease = new CaptureLease(transport, identity, frame.operationId, currentUser);
  if (await lease.resolve()) frame.lease = lease;
}

/**
 * A4 自动捕获：团队 capture policy 开启时，Proxy 代建 consent。
 * 授权链：团队 owner 开开关 = 用户授权 → Proxy 代建 = 执行授权。
 * 代建后 lease 与手动路径完全一致，后续 addConversation 走同一 claim/complete 链。
 * Core 校验规则不变；本函数仅在 bindCaptureConsent 返回 null 且 policy 开启时调用。
 */
export async function autoCaptureConsent(
  transport: CaptureTransport,
  identity: TdaiIdentity,
  currentUser: string,
  authenticatedActor: string,
): Promise<boolean> {
  const frame = frames.getStore();
  if (!frame || frame.blocked) return false;
  if (!identity?.userKey || !transport.endpoint || !transport.serviceId || !authenticatedActor || identity.userId !== authenticatedActor) return false;
  // 已有 lease 时不重复代建
  if (frame.lease) return true;
  const lease = new CaptureLease(transport, identity, frame.operationId, currentUser);
  const created = await lease.ensureConsent();
  if (created) {
    frame.lease = lease;
    return true;
  }
  return false;
}

/**
 * A4 辅助：查询 team capture policy 是否开启。
 * 调 Core meta.team/get，读 metadata_json.team_interaction_capture.enabled。
 * 失败返回 false（fail-closed，不自动捕获）。
 * 结果按 team_id 缓存 60s，避免每请求都查。
 */
const policyCache = new Map<string, { enabled: boolean; at: number }>();
export async function queryCapturePolicy(transport: CaptureTransport, teamId: string, userKey?: string): Promise<boolean> {
  if (!transport.endpoint || !transport.serviceId || !teamId) return false;
  const cached = policyCache.get(teamId);
  if (cached && Date.now() - cached.at < 60_000) return cached.enabled;
  try {
    const response = await fetch(transport.endpoint.replace(/\/$/, "") + "/v3/meta/team/get", {
      method: "POST", redirect: "error",
      signal: AbortSignal.timeout(Math.max(1, transport.timeoutMs || 10000)),
      headers: { "content-type": "application/json", authorization: `Bearer ${transport.apiKey || "local-proxy"}`,
        "x-tdai-service-id": transport.serviceId,
        ...(userKey ? { "x-tdai-user-key": userKey } : {}) },
      body: JSON.stringify({ team_id: teamId }),
    });
    if (!response.ok) return false;
    const envelope = await response.json() as { code?: number; data?: { metadata_json?: string } };
    if (envelope.code !== 0 || !envelope.data) return false;
    const meta = JSON.parse(envelope.data.metadata_json ?? "{}") as { team_interaction_capture?: { enabled?: boolean } };
    const enabled = meta.team_interaction_capture?.enabled === true;
    policyCache.set(teamId, { enabled, at: Date.now() });
    return enabled;
  } catch { return false; }
}

export type ResetConsentResult = { status: "revoked"; version: number } | { status: "blocked"; reason: string };
/** Only a runner's successful stageAuth may construct this RAM-only capability.
 * Recovery never reads a credential from a cached/persisted session binding. */
export interface VerifiedSessionReset {
  recover(store: SessionStore, compositeKey: string, agentSource: string, sessionId: string): Promise<SessionInitState | undefined>;
  revoke(session: SessionInfo): Promise<ResetConsentResult>;
}
export function verifiedSessionReset(transport: CaptureTransport, authenticatedActor: string, originalKey: string): VerifiedSessionReset | undefined {
  if (!authenticatedActor || !originalKey || !transport.endpoint || !transport.serviceId) return undefined;
  // A per-request client avoids the legacy global metadata-client credential cache.
  const metadata = new MetadataClient({ endpoint: transport.endpoint, serviceToken: transport.apiKey,
    timeoutMs: transport.timeoutMs }, transport.serviceId, originalKey);
  return Object.freeze({
    recover: (store: SessionStore, compositeKey: string, agentSource: string, sessionId: string) => store.getOrRecover(compositeKey,
      { userId: authenticatedActor, agentSource, sessionId, spaceId: transport.serviceId }, { metadataClient: metadata, messages: [] }),
    async revoke(session: SessionInfo): Promise<ResetConsentResult> {
      if (session.user_id !== authenticatedActor || session.space_id !== transport.serviceId
        || !session.team_id || !session.agent_id || !session.session_id) return { status: "blocked", reason: "RESET_BINDING_MISMATCH" };
      const lease = new CaptureLease(transport, { teamId: session.team_id, agentId: session.agent_id,
        sessionId: session.session_id, userId: authenticatedActor, userKey: originalKey }, randomUUID());
      return lease.revokeForReset();
    },
  });
}

export class CaptureLease {
  #grant: CoreDecision | null = null;
  #attempts = new Set<string>();
  #transport: CaptureTransport;
  #originalKey: string;
  #actor: string;
  #currentUser: string;
  #generationKey: string;
  #generation: number;
  readonly tuple: Readonly<ConsentTuple>;
  constructor(transport: CaptureTransport, identity: TdaiIdentity, readonly operationId: string, currentUser = "") {
    this.#transport = { ...transport };
    this.tuple = Object.freeze({ team_id: identity.teamId, agent_id: identity.agentId, session_id: identity.sessionId });
    this.#originalKey = identity.userKey!;
    this.#actor = identity.userId;
    this.#currentUser = currentUser;
    this.#generationKey = generationKey(transport.serviceId, identity.userId, this.tuple);
    this.#generation = resetGenerations.get(this.#generationKey) ?? 0;
  }
  toJSON(): Record<string, never> { return {}; }
  currentUser(): string { return this.#currentUser; }
  matchesIdentity(identity: TdaiIdentity): boolean {
    return identity.teamId === this.tuple.team_id && identity.agentId === this.tuple.agent_id && identity.sessionId === this.tuple.session_id
      && identity.userId === this.#actor && identity.userKey === this.#originalKey;
  }
  effectOperationId(effect: CaptureEffect): string {
    return createHash("sha256").update(JSON.stringify([this.operationId, effect, this.tuple])).digest("hex");
  }
  private async post<T>(path: string, body: object): Promise<T> {
    const response = await fetch(this.#transport.endpoint.replace(/\/$/, "") + path, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(Math.max(1, this.#transport.timeoutMs || 10000)),
      headers: { "content-type": "application/json", authorization: `Bearer ${this.#transport.apiKey || "local-proxy"}`,
        "x-tdai-service-id": this.#transport.serviceId, "x-tdai-user-key": this.#originalKey,
        "x-tdai-team-id": this.tuple.team_id, "x-tdai-agent-id": this.tuple.agent_id,
        "x-tdai-user-id": this.#actor, "x-tdai-session-id": this.tuple.session_id },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("CAPTURE_AUTHORITY_UNAVAILABLE");
    const envelope = await response.json() as { code?: number; data?: T };
    if (envelope.code !== 0 || !envelope.data) throw new Error("CAPTURE_AUTHORITY_UNAVAILABLE");
    return envelope.data;
  }
  private valid(decision: CoreDecision): boolean {
    return decision.contract_version === "session-consent-v1" && decision.allowed === true
      && typeof decision.grant_id === "string" && /^[0-9a-f-]{36}$/i.test(decision.grant_id)
      && Number.isSafeInteger(decision.version) && decision.version > 0
      && typeof decision.expires_at_ms === "number" && Number.isFinite(decision.expires_at_ms) && decision.expires_at_ms > Date.now()
      && Array.isArray(decision.effects) && decision.effects.every(e => ["l0", "skill", "trace"].includes(e));
  }
  /**
   * A4 自动代建 consent：challenge → update，拿到 grant 后存为 #grant。
   * 仅 team capture policy 开启时由 autoCaptureConsent 调用。
   * 失败返回 false，不影响主对话。
   */
  async ensureConsent(): Promise<boolean> {
    try {
      // 先检查是否已有有效 consent（竞态/并发安全）
      if (await this.resolve()) return true;
      const intent = {
        team_id: this.tuple.team_id, agent_id: this.tuple.agent_id, session_id: this.tuple.session_id,
        expected_version: 0,
        scope: "current-session-interaction", purpose: "passive-team-capture",
        payload_scope: "current-user-assistant-only",
        effects: ["l0"], expires_at_ms: Date.now() + 24 * 3600_000,
      };
      const challenge = await this.post<{ action_proof: string }>("/v3/meta/session-consent/challenge", { ...intent, action: "grant" });
      if (!challenge?.action_proof) return false;
      const grant = await this.post<CoreDecision>("/v3/meta/session-consent/update", { ...intent, action: "grant", action_proof: challenge.action_proof });
      if (!this.valid(grant)) return false;
      this.#grant = Object.freeze({ ...grant, effects: Object.freeze([...grant.effects]) });
      return true;
    } catch { return false; }
  }

  /** Reset is a safety revocation, including an absent/expired/denied row.
   * Always CAS-revoke: an absent GET alone cannot fence a concurrent grant.
   * No retry after an unknown ACK and no assertion that UNKNOWN means revoked. */
  async revokeForReset(): Promise<ResetConsentResult> {
    resetGenerations.set(this.#generationKey, (resetGenerations.get(this.#generationKey) ?? 0) + 1);
    try {
      const before = await this.post<CoreDecision>("/v3/meta/session-consent/get", this.tuple);
      if (before.contract_version !== "session-consent-v1" || !Number.isSafeInteger(before.version) || before.version < 0)
        return { status: "blocked", reason: "RESET_CONSENT_UNKNOWN" };
      const result = await this.post<CoreDecision>("/v3/meta/session-consent/update", { ...this.tuple,
        purpose: "passive-team-capture", action: "revoke", expected_version: before.version });
      if (result.contract_version !== "session-consent-v1" || result.allowed !== false || result.reason !== "CONSENT_REVOKED"
        || result.version !== before.version + 1) return { status: "blocked", reason: "RESET_CONSENT_UNKNOWN" };
      const checked = await this.post<CoreDecision>("/v3/meta/session-consent/get", this.tuple);
      if (checked.contract_version !== "session-consent-v1" || checked.allowed !== false || checked.reason !== "CONSENT_REVOKED"
        || checked.version !== result.version || checked.grant_id !== result.grant_id)
        return { status: "blocked", reason: "RESET_CONSENT_CHANGED" };
      return { status: "revoked", version: result.version };
    } catch { return { status: "blocked", reason: "RESET_CONSENT_UNCONFIRMED" }; }
  }
  async resolve(): Promise<boolean> {
    try {
      const grant = await this.post<CoreDecision>("/v3/meta/session-consent/get", this.tuple);
      if (!this.valid(grant)) return false;
      this.#grant = Object.freeze({ ...grant, effects: Object.freeze([...grant.effects]) });
      return true;
    } catch { return false; }
  }
  async proof(effect: CaptureEffect): Promise<ConsentProof | null> {
    const grant = this.#grant;
    if ((resetGenerations.get(this.#generationKey) ?? 0) !== this.#generation || !grant || !this.valid(grant) || !grant.effects.includes(effect)) return null;
    try {
      const proof = { grant_id: grant.grant_id!, version: grant.version };
      const verified = await this.post<CoreDecision>("/v3/meta/session-consent/verify", { ...this.tuple, effect, ...proof });
      return this.valid(verified) && verified.grant_id === proof.grant_id && verified.version === proof.version && verified.effects.includes(effect)
        && this.valid(grant) && (resetGenerations.get(this.#generationKey) ?? 0) === this.#generation ? proof : null;
    } catch { return null; }
  }
  /** Dedicated Core effect ledger CASes UNKNOWN before any sink dispatch. The
   * root operation excludes grant version so rotating consent cannot replay. */
  async dispatch<T>(effect: CaptureEffect, makeBody: () => T, send: (body: T, proof: ConsentProof) => Promise<void>): Promise<CaptureDispatch> {
    const operation_id = this.effectOperationId(effect);
    if (this.#attempts.has(operation_id)) return "no-replay";
    const initialProof = await this.proof(effect);
    if (!initialProof) return "disabled";
    this.#attempts.add(operation_id);
    try {
      const body = makeBody();
      const payload_digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      const proof = await this.proof(effect);
      if (!proof) return "disabled";
      const ledger = { ...this.tuple, effect, ...proof, operation_id, payload_digest };
      const claimed = await this.post<EffectReceipt>("/v3/meta/session-consent/verify", { ...ledger, action: "claim" });
      if (claimed.contract_version !== "session-consent-v1" || claimed.state !== "UNKNOWN" || claimed.operation_id !== operation_id || claimed.payload_digest !== payload_digest) return "unknown";
      const finalProof = await this.proof(effect);
      if (!finalProof) return "disabled";
      await send(body, finalProof); // Exactly one attempt; ambiguous ACK stays UNKNOWN.
      await this.post<EffectReceipt>("/v3/meta/session-consent/verify", { ...ledger, action: "complete" });
      return "completed";
    } catch { return "unknown"; }
  }
  /** Only the final HTTP boundary receives credentials. Never put these in
   * PreparedSessionUpload, logs, persisted jobs, evidence or an LLM request. */
  async headers(effect: CaptureEffect): Promise<Record<string, string> | null> {
    const proof = await this.proof(effect);
    if (!proof) return null;
    return { "x-tdai-user-key": this.#originalKey, "x-tdai-agent-id": this.tuple.agent_id,
      "x-tdai-operation-id": this.effectOperationId(effect),
      "x-tdai-consent-grant-id": proof.grant_id, "x-tdai-consent-version": String(proof.version) };
  }
}
