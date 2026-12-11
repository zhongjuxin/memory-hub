/** Restricted Knowledge bridge: user credential + current Core ACL, fixed server target.
 * Never accepts URL/service credentials/identity from tool parameters. No retries/cache.
 */
import type { Context } from "hono";
import type { ProxyConfig } from "../types.js";
import { combineForwardSignal, isClientAbortError, throwIfClientAborted } from "../client-abort.js";
export function createKnowledgeToolBridgeHandler(config: ProxyConfig) {
  return async (c: Context): Promise<Response> => {
    const fail = (status: 400 | 401 | 403 | 404 | 503, message: string) => c.json({ code: status, message }, status);
    const path = c.req.path.match(/^\/knowledge-bridge\/tools\/(list|call)$/);
    if (!path) return fail(404, "unknown knowledge tool bridge route");
    const key = c.req.header("x-tdai-user-key");
    const serviceId = c.req.header("x-tdai-service-id");
    if (!key) return fail(401, "end-user authentication required; configure TDAI_USER_KEY locally");
    if (!serviceId || !/^[A-Za-z0-9_-]+$/.test(serviceId)) return fail(400, "service selector required");
    let body: Record<string, unknown>;
    try { body = await c.req.json(); } catch { return fail(400, "invalid JSON"); }
    const allowed = path[1] === "list" ? ["knowledge_id"] : ["knowledge_id", "tool_name", "params"];
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((name) => !allowed.includes(name))) return fail(400, "only knowledge tool parameters are accepted");
    if (typeof body.knowledge_id !== "string" || !/^[A-Za-z0-9_-]+$/.test(body.knowledge_id)) return fail(400, "knowledge_id required");
    // Server configuration only; entity service_url and client URL/header never choose a destination.
    const target = process.env.KNOWLEDGE_TOOL_BRIDGE_URL?.trim();
    const secret = process.env.KNOWLEDGE_TOOL_BRIDGE_SERVICE_KEY?.trim();
    if (!target || !secret || !config.coreSkill.serviceToken?.trim()) return fail(503, "knowledge tool bridge or Core service authentication is not configured");
    try {
      const url = new URL(target);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return fail(503, "invalid bridge configuration");
      const core = async <T>(route: string, payload: unknown): Promise<T> => {
        throwIfClientAborted();
        const signal = combineForwardSignal(config.coreSkill.timeoutMs || 5000);
        const response = await fetch(`${config.coreSkill.endpoint.replace(/\/$/, "")}/v3/meta/${route}`, {
          method: "POST", redirect: "error", ...(signal ? { signal } : {}),
          headers: { "content-type": "application/json", "x-tdai-service-id": serviceId, "x-tdai-user-key": key, ...(config.coreSkill.serviceToken ? { authorization: `Bearer ${config.coreSkill.serviceToken}` } : {}) }, body: JSON.stringify(payload),
        });
        throwIfClientAborted();
        if (!response.ok) throw { status: [401, 403, 404].includes(response.status) ? response.status : 503 };
        const envelope = await response.json() as { code: number; data: T };
        throwIfClientAborted();
        if (envelope.code !== 0 || !envelope.data) throw { status: 503 };
        return envelope.data;
      };
      const verified = await core<{ valid: boolean; user: { user_id: string; auth_epoch: number } }>("auth/verify", { user_key: key });
      if (!verified.valid || !verified.user || !Number.isSafeInteger(verified.user.auth_epoch)) return fail(401, "active end-user required");
      const asset = await core<{ team_id: string; asset_type: string; status: string }>("asset/get", { asset_id: body.knowledge_id });
      if (!["llm_wiki", "code_graph"].includes(asset.asset_type) || !["approved", "active"].includes(asset.status)) return fail(403, "published knowledge asset required");
      const team = await core<{ status: string }>("team/get", { team_id: asset.team_id });
      const member = await core<{ status: string }>("team-member/get", { team_id: asset.team_id, user_id: verified.user.user_id });
      if (team.status !== "active" || member.status !== "active") return fail(403, "active team membership required");
      const permission = await core<{ allowed: boolean }>("acl/check", { user_id: verified.user.user_id, asset_id: body.knowledge_id, action: "read" });
      if (!permission.allowed) return fail(403, "asset read denied");
      const current = await core<typeof verified>("auth/verify", { user_key: key });
      if (!current.valid || current.user?.auth_epoch !== verified.user.auth_epoch) return fail(403, "AUTH_EPOCH_STALE");
      throwIfClientAborted();
      const bridgeSignal = combineForwardSignal(15000);
      const response = await fetch(`${target.replace(/\/$/, "")}/tools/${path[1]}`, {
        method: "POST", redirect: "error", ...(bridgeSignal ? { signal: bridgeSignal } : {}),
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-tdai-service-id": serviceId, "x-tdai-user-key": key },
        body: JSON.stringify(body),
      });
      // Only JSON business response, never upstream redirect/location/auth headers.
      const text = await response.text();
      throwIfClientAborted();
      return new Response(text, { status: response.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    } catch (error) {
      if (isClientAbortError(error)) throw error;
      const status = typeof error === "object" && error && "status" in error ? Number(error.status) : 503;
      return fail(status === 401 ? 401 : status === 403 ? 403 : status === 404 ? 404 : 503, "knowledge authorization or service unavailable");
    }
  };
}
