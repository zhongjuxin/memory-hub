/** Candidate cache is a ranking hint, never an authorization authority.
 * Every return uses current Core HTTP auth + listing/get gates. Service credentials
 * are transport credentials only; user identity comes from the server-side binding.
 */
import { createHash } from "node:crypto";
import { CoreSkillClient, type ListingCandidate, type GetSkillResult } from "./core-client.js";
import { getSessionStore } from "../session/store.js";
import { DEFAULT_SUPPORTED_AGENTS } from "../supported-agents.js";
import type { CoreSkillConfig } from "../types.js";
import type { AgentDetail, TaskDetail } from "../session/types.js";

const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 2000;
export interface CandidateScope { team_id: string; agent_id: string; space_id?: string }
export interface CandidateSet {
  candidates: ListingCandidate[];
  mode: "full" | "search" | "activity";
  fingerprint: string;
}
interface CandidateRequest {
  scope: CandidateScope;
  agentDetail: AgentDetail | null;
  taskDetail: TaskDetail | null;
  taskId?: string;
  sessionScope?: string;
  conversationQuery?: string;
  maxCandidates: number;
}
interface Authority { bindingKey: string; userId: string; userKey: string; instance: string }
export class SkillCandidateError extends Error {
  constructor(readonly reason: "unauthorized" | "authority_unavailable" | "invalid_response") {
    super(`skill_candidates_${reason}`);
  }
}
function buildListingQuery(agent: AgentDetail | null, task: TaskDetail | null): string | undefined {
  const text = [agent?.description, agent?.prompt, task?.description, task?.goal]
    .map(p => p?.trim()).filter(Boolean).join(" ");
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 3)).size >= 3 ? text : undefined;
}
function fingerprintOf(items: ListingCandidate[]): string {
  return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}
export class SkillCandidateProvider {
  private cache = new Map<string, { ids: string[]; expiresAt: number }>();
  constructor(private readonly coreSkill: CoreSkillConfig, private readonly defaultTaskId?: string,
    // Retained for source compatibility, but never used as an authorization bypass.
    private readonly clientOverride?: CoreSkillClient) {}

  private authority(args: CandidateRequest): Authority {
    const { scope, sessionScope } = args;
    if (!scope.team_id || !scope.agent_id || !scope.space_id || !sessionScope) throw new SkillCandidateError("unauthorized");
    const store = getSessionStore();
    const keys = new Set([sessionScope, ...DEFAULT_SUPPORTED_AGENTS.map(a => `${a.agent_source}:${sessionScope}`)]);
    const matches: Authority[] = [];
    for (const bindingKey of keys) {
      const state = store.get(bindingKey), s = state?.sessionInfo;
      if (state?.status !== "initialized" || state.bypassed || !s) continue;
      if (s.team_id !== scope.team_id || s.agent_id !== scope.agent_id || s.space_id !== scope.space_id) continue;
      if (!s.user_id || !s.user_key || s.user_key === this.coreSkill.serviceToken) continue;
      matches.push({ bindingKey, userId: s.user_id, userKey: s.user_key, instance: s.space_id });
    }
    // A bare session id is not globally unique. Never choose an arbitrary actor.
    if (matches.length !== 1) throw new SkillCandidateError("unauthorized");
    return matches[0];
  }
  private assertBinding(args: CandidateRequest, expected: Authority): void {
    if (JSON.stringify(this.authority(args)) !== JSON.stringify(expected)) throw new SkillCandidateError("unauthorized");
  }
  private client(actor: Authority, epoch?: number): CoreSkillClient {
    return new CoreSkillClient(this.coreSkill, async (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-tdai-user-key", actor.userKey);
      headers.set("x-tdai-user-id", actor.userId);
      if (epoch !== undefined) headers.set("x-tdai-auth-epoch", String(epoch));
      let response: Response;
      try { response = await fetch(url, { ...init, headers }); }
      catch { throw new SkillCandidateError("authority_unavailable"); }
      if (response.status === 401 || response.status === 403) throw new SkillCandidateError("unauthorized");
      return response;
    });
  }
  private async verify(args: CandidateRequest, actor: Authority, epoch?: number): Promise<number> {
    this.assertBinding(args, actor);
    const data = await this.client(actor).post<{valid: boolean; user: {user_id: string; auth_epoch: number} | null}>(
      "/v3/meta/auth/verify", { user_key: actor.userKey }, { serviceId: actor.instance });
    this.assertBinding(args, actor);
    if (data.valid !== true || data.user?.user_id !== actor.userId || !Number.isSafeInteger(data.user.auth_epoch)
      || (epoch !== undefined && data.user.auth_epoch !== epoch)) throw new SkillCandidateError("unauthorized");
    return data.user.auth_epoch;
  }
  async get(args: CandidateRequest): Promise<CandidateSet> {
    try {
      const actor = this.authority(args);
      const epoch = await this.verify(args, actor);
      const client = this.client(actor, epoch);
      const conv = args.conversationQuery?.trim();
      const activity = !conv && !!this.defaultTaskId && args.taskId === this.defaultTaskId;
      const query = conv || (activity ? undefined : buildListingQuery(args.agentDetail, args.taskDetail));
      const key = JSON.stringify([actor.instance, args.scope.team_id, actor.userId, epoch,
        createHash("sha256").update(actor.userKey).digest("hex"), args.scope.agent_id, args.sessionScope,
        conv ? "conv" : activity ? "activity" : "auto", query, args.maxCandidates]);
      const input = { team_id: args.scope.team_id, agent_id: args.scope.agent_id };
      let raw: ListingCandidate[], mode: CandidateSet["mode"];
      // Even a warm cache MUST call Core. Only identifiers/order may be reused;
      // names/descriptions are always taken from the newly authorized response.
      if (conv) {
        const data = await client.searchSkills({ ...input, query: conv, top_k: Math.min(50, Math.max(1, args.maxCandidates)), mode: "hybrid" }, { serviceId: actor.instance });
        if (!Array.isArray(data.items)) throw new SkillCandidateError("invalid_response");
        raw = data.items; mode = "search";
      } else {
        const data = await client.listListing({ ...input, query, mode: activity ? "activity" : undefined }, { serviceId: actor.instance });
        if (!Array.isArray(data.candidates) || !["full", "search", "activity"].includes(data.mode)) throw new SkillCandidateError("invalid_response");
        raw = data.candidates; mode = data.mode;
      }
      this.assertBinding(args, actor);
      if (!raw.every(c => c && typeof c.skill_id === "string" && Number.isSafeInteger(c.version) && c.version > 0
        && typeof c.name === "string" && typeof c.description === "string")) throw new SkillCandidateError("invalid_response");
      const fresh = raw.map(({skill_id, version, name, description}) => ({skill_id, version, name, description}));
      const hit = this.cache.get(key);
      if (hit && hit.expiresAt > Date.now()) {
        const order = new Map(hit.ids.map((id, i) => [id, i]));
        fresh.sort((a,b) => (order.get(`${a.skill_id}@${a.version}`) ?? hit.ids.length) - (order.get(`${b.skill_id}@${b.version}`) ?? hit.ids.length));
      }
      const candidates = fresh.slice(0, Math.max(0, args.maxCandidates));
      // Recheck fixed versions after recall awaits (not merely the eventual body).
      for (const c of candidates) {
        const current = await client.getSkill({ ...input, skill_id: c.skill_id, version: c.version, include_content: false, include_manifest: false }, { serviceId: actor.instance });
        this.assertBinding(args, actor);
        if (current.skill_id !== c.skill_id || current.version !== c.version || current.name !== c.name || current.description !== c.description) throw new SkillCandidateError("invalid_response");
      }
      await this.verify(args, actor, epoch);
      // Asset/ACL state may change during version checks or auth verification.
      // Last HTTP read is another current Core-filtered listing, never cached text.
      const final = conv
        ? (await client.searchSkills({ ...input, query: conv, top_k: Math.min(50, Math.max(1, args.maxCandidates)), mode: "hybrid" }, { serviceId: actor.instance })).items
        : (await client.listListing({ ...input, query, mode: activity ? "activity" : undefined }, { serviceId: actor.instance })).candidates;
      this.assertBinding(args, actor);
      if (!Array.isArray(final)) throw new SkillCandidateError("invalid_response");
      const finalIds = new Set(final.map(c => JSON.stringify([c.skill_id, c.version, c.name, c.description])));
      const authorized = candidates.filter(c => finalIds.has(JSON.stringify([c.skill_id, c.version, c.name, c.description])));
      if (this.cache.size >= CACHE_MAX_ENTRIES) {
        const oldest = this.cache.keys().next(); if (!oldest.done) this.cache.delete(oldest.value);
      }
      this.cache.set(key, { ids: authorized.map(c => `${c.skill_id}@${c.version}`), expiresAt: Date.now() + CACHE_TTL_MS });
      return { candidates: authorized, mode, fingerprint: fingerprintOf(authorized) };
    } catch (error) {
      // Never convert UNKNOWN/transport/malformed responses into successful emptiness.
      this.cache.clear();
      if (error instanceof SkillCandidateError) throw error;
      throw new SkillCandidateError("authority_unavailable");
    }
  }
  async loadAuthorized(args: CandidateRequest, candidate: ListingCandidate): Promise<GetSkillResult> {
    try {
      const actor = this.authority(args), epoch = await this.verify(args, actor);
      const result = await this.client(actor, epoch).getSkill({ team_id: args.scope.team_id, agent_id: args.scope.agent_id,
        skill_id: candidate.skill_id, version: candidate.version, include_content: true, include_manifest: false }, { serviceId: actor.instance });
      const after = await this.get(args);
      if (!after.candidates.some(c => c.skill_id === candidate.skill_id && c.version === candidate.version && c.name === candidate.name && c.description === candidate.description)) throw new SkillCandidateError("unauthorized");
      await this.verify(args, actor, epoch);
      if (result.skill_id !== candidate.skill_id || result.version !== candidate.version || result.name !== candidate.name) throw new SkillCandidateError("invalid_response");
      return result;
    } catch (error) {
      this.cache.clear();
      if (error instanceof SkillCandidateError) throw error;
      throw new SkillCandidateError("authority_unavailable");
    }
  }
  clearCache(): void { this.cache.clear(); }
}
