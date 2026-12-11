/** Callback proof route. Service auth plus durable event and current grant authority. */
import { Hono } from "hono";
import type { IKnowledgeStore, WikiService, CodeGraphService } from "../store/index.js";
import { isValidIdSegment, wrapError, wrapOk } from "../api-helpers.js";
export function createResourceVerifyRoutes(deps: { store: IKnowledgeStore; wikiService: WikiService; cgService: CodeGraphService }): Hono {
  const app = new Hono();
  app.post("/verify", async (c) => {
    let body: Record<string, unknown>;
    try { body = await c.req.json<Record<string, unknown>>(); } catch { return c.json(wrapError(400, "invalid JSON"), 400); }
    if (!body || Array.isArray(body) || typeof body !== "object") return c.json(wrapError(400, "JSON object required"), 400);
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId) || !isValidIdSegment(body.knowledge_id) || !isValidIdSegment(body.team_id) || typeof body.version !== "string" || !/^(0|[1-9]\d{0,14})$/.test(body.version) || typeof body.event_id !== "string" || !/^[a-f0-9]{64}$/.test(body.event_id) || !["wiki", "code-graph"].includes(String(body.type))) return c.json(wrapError(400, "invalid resource proof selector"), 400);
    // Immutable event identity/digest is verified before revealing a stale state.
    const proof = deps.store.readCallbackEvent(serviceId, body.event_id);
    if (!proof) return c.json(wrapError(404, "event not found"), 404);
    if (proof.knowledge_id !== body.knowledge_id || proof.team_id !== body.team_id || proof.type !== body.type || proof.version !== body.version) return c.json(wrapError(403, "event scope mismatch"), 403);
    const row = body.type === "wiki" ? deps.wikiService.getById(serviceId, body.knowledge_id) : deps.cgService.getById(serviceId, body.knowledge_id);
    if (!row) return c.json(wrapError(404, "resource not found"), 404);
    if (row.team_id !== proof.team_id) return c.json(wrapError(403, "resource scope mismatch"), 403);
    // A progress record predating captured snapshots may use ONLY the current
    // same-generation grant. Never authorize an old event with a new grant.
    const grantId = proof.snapshot?.grant_id ?? (proof.status === 'processing' && String(row.version) === proof.version ? row.task_grant_id : undefined);
    if (!grantId || !/^[0-9a-f-]{36}$/i.test(grantId)) return c.json(wrapError(403, "callback grant unavailable"), 403);
    const endpoint = process.env.KNOWLEDGE_CORE_ACL_URL?.trim();
    const bearer = process.env.KNOWLEDGE_CORE_SERVICE_TOKEN?.trim();
    if (!endpoint || !bearer) return c.json(wrapError(503, "callback grant authority unavailable"), 503);
    try {
      const url = new URL(endpoint);
      if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw new Error('invalid authority');
      const response = await fetch(`${endpoint.replace(/\/$/, '')}/v3/worker/grant/verify`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: {'content-type': 'application/json', authorization: `Bearer ${bearer}`, 'x-tdai-service-id': serviceId},
        body: JSON.stringify({grant_id: grantId, team_id: proof.team_id, asset_id: proof.knowledge_id, source_version: proof.version}),
      });
      const envelope = await response.json() as {code?: number; data?: {valid?: boolean; grant_id?: string; context?: {grantId?: string; instanceId?: string; teamId?: string; assetId?: string; sourceVersion?: string; source?: string; actorId?: string; schedulerAction?: string}}};
      if (!response.ok || envelope.code !== 0) return c.json(wrapError(response.status === 401 ? 401 : response.status === 403 || response.status === 409 ? 403 : 503, 'callback grant rejected'), response.status === 401 ? 401 : response.status === 403 || response.status === 409 ? 403 : 503);
      const grant = envelope.data?.context;
      if (envelope.data?.valid !== true || envelope.data.grant_id !== grantId || !grant || grant.grantId !== grantId || grant.instanceId !== serviceId || grant.teamId !== proof.team_id || grant.assetId !== proof.knowledge_id || grant.sourceVersion !== proof.version || grant.source !== 'knowledge' || !grant.actorId || grant.schedulerAction === 'raw_refresh') return c.json(wrapError(403, 'callback grant scope mismatch'), 403);
    } catch { return c.json(wrapError(503, 'callback grant authority unavailable'), 503); }
    // After auth and immutable identity, terminal/advanced progress is explicitly
    // stale, not a missing resource. No receiver receipt or Core publication yet.
    if (String(row.version) !== proof.version || row.status !== proof.status) return c.json(wrapError(409, "resource event is stale"), 409);
    if (proof.status === "processing") return c.json(wrapOk({ ...(proof.type === "wiki" ? { wiki_id: proof.knowledge_id } : { code_graph_id: proof.knowledge_id }), team_id: proof.team_id, version: proof.version, status: proof.status }));
    if (!proof.snapshot) return c.json(wrapError(503, "terminal publication proof unavailable"), 503);
    const snapshot = proof.snapshot;
    return c.json(wrapOk({
      ...(proof.type === "wiki" ? { wiki_id: proof.knowledge_id, name: snapshot.name } : { code_graph_id: proof.knowledge_id, repo_name: snapshot.repo_name, repo_url: snapshot.repo_url, branch: snapshot.branch }),
      team_id: proof.team_id, version: proof.version, status: proof.status,
      service_url: snapshot.service_url, summary: snapshot.summary, owner_user_id: snapshot.owner_user_id,
      grant_id: grantId,
    }));
  });
  return app;
}
