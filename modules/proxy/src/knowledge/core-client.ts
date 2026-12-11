/**
 * CoreKnowledgeClient — minimal HTTP client for the kernel knowledge entity API.
 *
 * Calls POST /v3/knowledge/list with {team_id} to fetch all knowledge
 * resources (wiki + code-graph) for a team. Used by KnowledgeToolsInjector
 * at session_init prewarm time.
 *
 * Auth: reuses the same `serviceToken` + `x-tdai-service-id` as CoreSkillClient
 * (same kernel endpoint, 8420).
 *
 * Pattern mirrors src/skill/core-client.ts.
 */

import type { CoreSkillConfig } from "../types.js";
import { combineForwardSignal, isClientAbortError, throwIfClientAborted } from "../client-abort.js";

type Fetcher = typeof fetch;

const TAG = "[core-knowledge-client]";

// Current Core authorization is authoritative on each request; no stale cache.

export interface KnowledgeItem {
  knowledge_id: string;
  type: "wiki" | "code-graph";
  service_url: string;
  name: string;
  summary: string | null;
  team_id: string;
  user_id: string | null;
  repo_url?: string;
  branch?: string;
  /**
   * Repo slug (`<org>/.../<repo>`) used as the anchor hint the agent matches
   * against the local workspace. Optional — derived from `repo_url` when the
   * backend does not supply it.
   */
  repo_slug?: string;
  created_at: string;
  updated_at: string;
}

interface CoreEnvelope<T> {
  code: number;
  message?: string;
  request_id?: string;
  data?: T;
}

export interface CoreKnowledgeListResult {
  items: KnowledgeItem[];
  total: number;
}

export class CoreKnowledgeClient {
  private readonly endpoint: string;
  private readonly serviceToken: string;
  private readonly serviceId: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetcher: Fetcher;

  // TTL cache + stale-if-error 兜底表
  // No permission-dependent TTL or stale-if-error state.

  constructor(
    config: Pick<CoreSkillConfig, "endpoint" | "serviceToken" | "serviceId" | "timeoutMs">,
    fetcher: Fetcher = globalThis.fetch.bind(globalThis),
  ) {
    this.endpoint = config.endpoint.replace(/\/$/, "");
    this.serviceToken = config.serviceToken;
    this.serviceId = config.serviceId;
    this.defaultTimeoutMs = config.timeoutMs;
    this.fetcher = fetcher;
  }

  /** Compatibility wrapper: always performs a fresh request; errors never return stale metadata. */
  private async _cachedFetch<T>(cacheKey: string, doFetch: () => Promise<T | null>): Promise<T | null> {
    // Authorization-dependent knowledge metadata is never cached or served stale.
    return doFetch();
  }

  /**
   * List all knowledge resources for a team.
   * Returns empty array on error (graceful degradation).
   *
   * @param opts.serviceId Per-call override for `x-tdai-service-id`. Falls back
   *   to config.serviceId. Callers with a per-request spaceId (e.g. injectors
   *   reading `sessionInfo.space_id`) MUST pass it — kernel routes tenants by
   *   this header, and the config value is only correct for standalone mode.
   */
  async listKnowledge(teamId: string, opts: { serviceId?: string } = {}): Promise<KnowledgeItem[]> {
    // Deprecated service-only team fallback is intentionally unavailable.
    return [];
  }

  /**
   * 按 knowledge_id 批量联查明细（Proxy per-agent 路径）。
   * 服务鉴权（bearer + service-id），无需 user-key。空 ids → []。
   *
   * @param opts.serviceId Per-call override；带 spaceId 的调用方必须传。
   */
  async listKnowledgeByIds(
    teamId: string,
    ids: string[],
    opts: { serviceId?: string; userKey?: string } = {},
  ): Promise<KnowledgeItem[]> {
    if (!teamId || ids.length === 0 || !opts.userKey) return [];

    const effectiveServiceId = opts.serviceId || this.serviceId;
    const sortedIds = [...ids].sort().join(",");
    const cacheKey = `listByIds:${teamId}:${sortedIds}:${effectiveServiceId}`;

    const result = await this._cachedFetch<KnowledgeItem[]>(cacheKey, async () => {
      const env = await this._post<CoreKnowledgeListResult>(
        `${this.endpoint}/v3/knowledge/list`,
        { team_id: teamId, knowledge_ids: ids },
        { "x-tdai-user-key": opts.userKey! },
        opts.serviceId,
      );
      // Missing current authority yields no metadata; never stale fallback.
      if (!env) return null;
      const permitted: KnowledgeItem[] = [];
      for (const item of env.data?.items ?? []) {
        const asset = await this._post<{ team_id: string; status: string; asset_type: string }>(`${this.endpoint}/v3/meta/asset/get`, { asset_id: item.knowledge_id }, { "x-tdai-user-key": opts.userKey! }, opts.serviceId);
        if (!asset?.data || item.team_id !== teamId || asset.data.team_id !== teamId || asset.data.asset_type !== (item.type === "wiki" ? "llm_wiki" : "code_graph") || !["approved", "active"].includes(asset.data.status)) continue;
        const check = await this._post<{ allowed: boolean }>(`${this.endpoint}/v3/meta/acl/check`, { user_key: opts.userKey, asset_id: item.knowledge_id, action: "read" }, { "x-tdai-user-key": opts.userKey! }, opts.serviceId);
        if (check?.data?.allowed) permitted.push(item);
      }
      return permitted;
    });
    return result ?? [];
  }

  /**
   * 取某 agent 被绑定的 knowledge asset_id（= knowledge_id）集合。
   * 走内核 meta `/v3/meta/agent-fixed-asset/list-with-detail`（ForCaller，需 user-key）。
   * 过滤 asset_type ∈ {llm_wiki, code_graph}。失败/无 user-key → []。
   *
   * @param opts.serviceId Per-call override；带 spaceId 的调用方必须传。
   */
  async listAgentKnowledgeIds(
    agentId: string,
    userKey: string,
    opts: { serviceId?: string } = {},
  ): Promise<string[]> {
    if (!agentId || !userKey) return [];

    const effectiveServiceId = opts.serviceId || this.serviceId;
    // userKey 不入 key —— 同 agent 的 fixed-asset 绑定是 agent 级视图。
    const cacheKey = `listAgentIds:${agentId}:${effectiveServiceId}`;

    const result = await this._cachedFetch<string[]>(cacheKey, async () => {
      const env = await this._post<{ items?: Array<{ asset_id: string; asset_type: string; status?: string }> }>(
        `${this.endpoint}/v3/meta/agent-fixed-asset/list-with-detail`,
        // asset_types 服务端过滤 —— 无关类型（skill / chat_memory）不再占分页额度，
        // 避免 wiki/code_graph 被 skill 挤出默认 limit=20 后拿不到。
        // 依赖 core commit da04d194 (feat/meta asset_types filter)。
        { agent_id: agentId, apply_visibility_filter: true, touch_usage: false, asset_types: ["llm_wiki", "code_graph"] },
        { "x-tdai-user-key": userKey },
        opts.serviceId,
      );
      if (!env) return null;
      const items = env.data?.items ?? [];
      return items
        .filter((it) => it.status !== "archived" && it.status !== "deprecated" && it.status !== "failed")
        .map((it) => it.asset_id);
    });
    return result ?? [];
  }

  private async _post<T>(
    url: string,
    body: unknown,
    extraHeaders: Record<string, string>,
    serviceIdOverride?: string,
  ): Promise<CoreEnvelope<T> | null> {
    const headers: Record<string, string> = {
      "Authorization": `Bearer ${this.serviceToken}`,
      "x-tdai-service-id": serviceIdOverride || this.serviceId,
      "Content-Type": "application/json",
      ...extraHeaders,
    };
    let resp: Response;
    try {
      resp = await this.fetcher(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: combineForwardSignal(this.defaultTimeoutMs),
      });
    } catch (err) {
      if (isClientAbortError(err)) throw err;
      console.warn(`${TAG} POST ${url} fetch failed: ${(err as Error).message}`);
      return null;
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      console.warn(`${TAG} POST ${url} HTTP ${resp.status}: ${text.slice(0, 200)}`);
      return null;
    }
    try {
      const env = (await resp.json()) as CoreEnvelope<T>;
      if (env.code !== 0) {
        console.warn(`${TAG} POST ${url} envelope error ${env.code}: ${env.message ?? ""}`);
        return null;
      }
      return env;
    } catch (err) {
      console.warn(`${TAG} POST ${url} non-JSON: ${(err as Error).message}`);
      return null;
    }
  }
}

// ── Singleton + test injection ──────────────────────────────────────────────

let _client: CoreKnowledgeClient | null = null;
let _clientKey = "";
let _forced = false;

function configKey(c: Pick<CoreSkillConfig, "endpoint" | "serviceToken" | "serviceId" | "timeoutMs">): string {
  return `${c.endpoint}::${c.serviceToken}::${c.serviceId}::${c.timeoutMs}`;
}

export function getCoreKnowledgeClient(config: Pick<CoreSkillConfig, "endpoint" | "serviceToken" | "serviceId" | "timeoutMs">): CoreKnowledgeClient {
  if (_forced && _client) return _client;
  const key = configKey(config);
  if (!_client || _clientKey !== key) {
    _client = new CoreKnowledgeClient(config);
    _clientKey = key;
  }
  return _client;
}

/** Test hook — pass null to clear. Sticky until cleared. */
export function setCoreKnowledgeClient(client: CoreKnowledgeClient | null): void {
  _client = client;
  _clientKey = "";
  _forced = client !== null;
}
