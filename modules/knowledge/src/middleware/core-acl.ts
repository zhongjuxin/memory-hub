/** User data-plane authorization. Service authentication is necessary, never sufficient.
 * No auth cache, anonymous mode, telemetry identity, or client-chosen Core endpoint.
 */
import type { MiddlewareHandler } from "hono";
import { randomUUID, createHash } from "node:crypto";
import type { WikiService, CodeGraphService } from "../store/index.js";
import type { PublishedAsset } from '../store/page-revision-store.js';
import { isValidIdSegment, toWikiDetail, toCodeGraphDetail, wrapOk, wrapError } from "../api-helpers.js";

export class CoreAclError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 503, message: string) { super(message); }
}
export interface CoreActor { user_id: string; auth_epoch: number }
export class CoreAclClient {
  constructor(private endpoint: string, private serviceId: string, private userKey: string) {
    if (!endpoint || !userKey) throw new CoreAclError(userKey ? 503 : 401, "verified end-user authentication required");
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new CoreAclError(503, "invalid Core ACL endpoint"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new CoreAclError(503, "invalid Core ACL endpoint");
  }
  async post<T>(route: string, body: unknown, worker = false): Promise<T> {
    try {
      const serviceToken = process.env.KNOWLEDGE_CORE_SERVICE_TOKEN?.trim();
      if (!serviceToken) throw new CoreAclError(503, "Core service authentication is not configured");
      const response = await fetch(`${this.endpoint.replace(/\/$/, "")}/v3/${worker ? "worker" : "meta"}/${route}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json", "x-tdai-service-id": this.serviceId, "x-tdai-user-key": this.userKey, ...(serviceToken ? { authorization: `Bearer ${serviceToken}` } : {}) },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new CoreAclError(response.status === 401 ? 401 : response.status === 404 ? 404 : response.status === 403 ? 403 : response.status === 409 ? 409 : 503, "Core authorization rejected");
      const env = await response.json() as { code: number; data: T };
      if (env.code !== 0 || !env.data) throw new CoreAclError(503, "Core authorization unavailable");
      return env.data;
    } catch (error) {
      if (error instanceof CoreAclError) throw error;
      throw new CoreAclError(503, "Core authorization unavailable");
    }
  }
  originalKeySha256():string { return createHash("sha256").update(this.userKey).digest("hex"); }
  async actor(): Promise<CoreActor> {
    const verified = await this.post<{ valid: boolean; user: CoreActor | null }>("auth/verify", { user_key: this.userKey });
    if (!verified.valid || !verified.user || !Number.isSafeInteger(verified.user.auth_epoch)) throw new CoreAclError(401, "active end-user required");
    return verified.user;
  }
  async team(actor: CoreActor, teamId: string): Promise<void> {
    const team = await this.post<{ status: string }>("team/get", { team_id: teamId });
    if (team.status !== "active") throw new CoreAclError(403, "active team required");
    const member = await this.post<{ status: string }>("team-member/get", { team_id: teamId, user_id: actor.user_id });
    if (member.status !== "active") throw new CoreAclError(403, "active team membership required");
  }
  async asset(actor: CoreActor, id: string, teamId: string, type: string, action: "read" | "write", recall = false): Promise<void> {
    await this.team(actor, teamId);
    const asset = await this.post<{ team_id: string; asset_type: string; status: string }>("asset/get", { asset_id: id });
    if (asset.team_id !== teamId || asset.asset_type !== type) throw new CoreAclError(403, "asset scope mismatch");
    // Tool recall is published-only; metadata management continues to use Core's workflow rules.
    if (recall && !["approved", "active"].includes(asset.status)) throw new CoreAclError(403, "published asset required");
    const permission = await this.post<{ allowed: boolean }>("acl/check", { user_id: actor.user_id, asset_id: id, action });
    if (!permission.allowed) throw new CoreAclError(403, "asset action denied");
  }
}

export function createEndUserAclMiddleware(deps: { wikiService: WikiService; cgService: CodeGraphService; assertPublishedProjection?: (serviceId: string, asset: PublishedAsset) => void }, apiPrefix: string): MiddlewareHandler {
  return async (c, next) => {
    const route = c.req.path.slice(apiPrefix.length);
    if (!/^\/(wiki|code-graph|tools|wiki-source|source-credential|ssh-key)(\/|$)/.test(route)) return next();
    try {
      const serviceId = c.req.header("x-tdai-service-id");
      if (!isValidIdSegment(serviceId)) throw new CoreAclError(400, "valid service selector required");
      const client = new CoreAclClient(process.env.KNOWLEDGE_CORE_ACL_URL?.trim() ?? "", serviceId, c.req.header("x-tdai-user-key") ?? "");
      const actor = await client.actor();
      // Request-local verified authority only; never supplied by JSON selectors.
      const context = c as unknown as { set(name: string, value: unknown): void };
      context.set("knowledgeVerifiedActor", actor);
      context.set("knowledgeCoreAclClient", client);
      const body = ["GET", "DELETE"].includes(c.req.method) ? {} as Record<string, unknown> : await c.req.json<Record<string, unknown>>();
      if (!body || Array.isArray(body) || typeof body !== "object") throw new CoreAclError(400, "JSON object required");
      // All identity-looking values are selectors only; reject impersonation even in telemetry.
      for (const value of [body.user_id, body.actor_id, body.owner_user_id, c.req.header("x-tdai-user-id")]) {
        if (value !== undefined && value !== actor.user_id) throw new CoreAclError(403, "subject selector mismatch");
      }
      if (body.user_key !== undefined || body.trusted_grant_id !== undefined || body.grant_id !== undefined) throw new CoreAclError(403, "body credentials forbidden");
      const headerTeam = c.req.header("x-tdai-team-id");
      if (headerTeam && body.team_id && headerTeam !== body.team_id) throw new CoreAclError(403, "team selector mismatch");
      const family = route.split("/")[1];
      if (family === "ssh-key") {
        if (!isValidIdSegment(headerTeam)) throw new CoreAclError(400, "team selector required");
        await client.team(actor, headerTeam);
        const current = await client.actor();
        if (current.auth_epoch !== actor.auth_epoch) throw new CoreAclError(403, "AUTH_EPOCH_STALE");
        return next();
      }
      if (family === "source-credential") {
        const resourceId = body.resource_id ?? c.req.query("resource_id");
        const resourceType = body.resource_type ?? c.req.query("resource_type");
        if (!isValidIdSegment(resourceId) || !["wiki", "code-graph"].includes(String(resourceType))) throw new CoreAclError(400, "resource selector required");
        const row = resourceType === "wiki" ? deps.wikiService.getById(serviceId, resourceId) : deps.cgService.getById(serviceId, resourceId);
        if (!row) throw new CoreAclError(404, "knowledge not found");
        if (headerTeam !== row.team_id) throw new CoreAclError(403, "team selector mismatch");
        // Credential visibility/manipulation is management, never inherited from shared read.
        await client.asset(actor, resourceId, row.team_id, resourceType === "wiki" ? "llm_wiki" : "code_graph", "write");
        const current = await client.actor();
        if (current.auth_epoch !== actor.auth_epoch) throw new CoreAclError(403, "AUTH_EPOCH_STALE");
        return next();
      }
      if (body.task_id !== undefined) {
        if (!isValidIdSegment(body.task_id)) throw new CoreAclError(400, "invalid task selector");
        const task = await client.post<{ team_id: string }>("task/get", { task_id: body.task_id });
        if (body.team_id !== task.team_id) throw new CoreAclError(403, "task team mismatch");
      }
      if (body.agent_id !== undefined) {
        if (!isValidIdSegment(body.agent_id)) throw new CoreAclError(400, "invalid agent selector");
        const agent = await client.post<{ team_id: string }>("agent/get", { agent_id: body.agent_id });
        if (body.team_id !== agent.team_id) throw new CoreAclError(403, "agent team mismatch");
      }
      const read = /^\/(wiki|code-graph)\/(get|list|search|graph|export|raw\/(ls|read)|page\/(ls|read)|edit\/read|status|files|node|explore|callers|callees|impact)$/.test(route) || family === "tools";
      const action = read ? "read" : "write";
      const pageRevisionOperation = route.startsWith('/wiki/page/revision/');
      if (route.endsWith("/create")) {
        if (!isValidIdSegment(body.team_id)) throw new CoreAclError(400, "team_id required");
        await client.team(actor, body.team_id);
        if (body.visibility !== undefined && !["private", "team"].includes(String(body.visibility))) throw new CoreAclError(400, "create visibility must be private or explicit team");
        // Existing services derive owner from the validated body; never from telemetry.
        body.user_id = actor.user_id;
        // Hono json() reparses cached text on every call. Mutating this local
        // object does not authenticate the downstream producer's request body.
        (c as unknown as { set(name: string, value: unknown): void }).set("knowledgeVerifiedActor", actor);
      } else if (route.endsWith("/list") && ["wiki", "code-graph"].includes(family)) {
        if (!isValidIdSegment(body.team_id)) throw new CoreAclError(400, "team_id required");
        await client.team(actor, body.team_id);
        const all: unknown[] = [];
        const limit = typeof body.limit === "number" ? body.limit : 20;
        const offset = typeof body.offset === "number" ? body.offset : 0;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) throw new CoreAclError(400, "invalid pagination");
        const svc = family === "wiki" ? deps.wikiService : deps.cgService;
        // Apply ACL before pagination and totals, not after leaking private metadata/counts.
        for (let start = 0; ; start += 100) {
          const rows = svc.list(serviceId, body.team_id, { limit: 100, offset: start });
          for (const row of rows) {
            if (body.status && row.status !== body.status) continue;
            const id = "wiki_id" in row ? row.wiki_id : row.code_graph_id;
            try {
              await client.asset(actor, id, row.team_id, family === "wiki" ? "llm_wiki" : "code_graph", "read");
              if (family === 'wiki' && deps.assertPublishedProjection) deps.assertPublishedProjection(serviceId, await client.post<PublishedAsset>('asset/get', {asset_id:id}));
              all.push(family === "wiki" ? toWikiDetail(row as Parameters<typeof toWikiDetail>[0]) : toCodeGraphDetail(row as Parameters<typeof toCodeGraphDetail>[0]));
            } catch (error) { if (!(error instanceof CoreAclError) || ![403, 404].includes(error.status)) throw error; }
          }
          if (rows.length < 100) break;
        }
        const current = await client.actor();
        if (current.auth_epoch !== actor.auth_epoch) throw new CoreAclError(403, "AUTH_EPOCH_STALE");
        await client.team(current, body.team_id);
        return c.json(wrapOk({ items: all.slice(offset, offset + limit), total: all.length }));
      } else {
        // Authorize precisely the selector the downstream handler consumes; never let
        // a second identifier authorize an unrelated batch/resource.
        const wikiFamily = family === "wiki" || family === "wiki-source";
        const ids = family === "tools" ? [body.knowledge_id] : wikiFamily ? (route.endsWith("/delete") ? body.wiki_ids : [body.wiki_id]) : (route.endsWith("/delete") ? body.code_graph_ids : [body.code_graph_id]);
        if ((family === "tools" && [body.wiki_id, body.code_graph_id, body.wiki_ids, body.code_graph_ids].some((v) => v !== undefined)) || (wikiFamily && [body.knowledge_id, body.code_graph_id, body.code_graph_ids].some((v) => v !== undefined)) || (family === "code-graph" && [body.knowledge_id, body.wiki_id, body.wiki_ids].some((v) => v !== undefined))) throw new CoreAclError(400, "conflicting asset selectors");
        if (!Array.isArray(ids) || !ids.length || ids.length > 100) throw new CoreAclError(400, "asset id required");
        const offline: Array<{ id: string; version: number }> = [];
        for (const id of ids) {
          if (!isValidIdSegment(id)) throw new CoreAclError(400, "invalid asset id");
          const wiki = deps.wikiService.getById(serviceId, id);
          const cg = wiki ? null : deps.cgService.getById(serviceId, id);
          const row = wiki ?? cg;
          if ((wikiFamily && !wiki) || (family === "code-graph" && !cg)) throw new CoreAclError(404, "knowledge type mismatch");
          if (!row) throw new CoreAclError(404, "knowledge not found");
          if ((body.team_id && body.team_id !== row.team_id) || (headerTeam && headerTeam !== row.team_id)) throw new CoreAclError(403, "team selector mismatch");
          await client.asset(actor, id, row.team_id, wiki ? "llm_wiki" : "code_graph", action, family === "tools");
          if (wiki && !pageRevisionOperation && route !== '/wiki/edit/recover' && deps.assertPublishedProjection) deps.assertPublishedProjection(serviceId, await client.post<PublishedAsset>('asset/get', {asset_id:id}));
          if (/\/(ingest|build|sync)$/.test(route)) {
            const operationId = c.req.header("x-tdai-operation-id") ?? randomUUID();
            if (!/^[A-Za-z0-9._:-]{8,200}$/.test(operationId)) throw new CoreAclError(400, "invalid operation id");
            c.header("x-tdai-operation-id", operationId);
            const nextVersion = Number(row.version) + 1;
            if (!Number.isSafeInteger(nextVersion) || nextVersion < 1) throw new CoreAclError(503, "unsafe knowledge generation");
            const grant = await client.post<{ grant_id: string }>("grant/create", { team_id: row.team_id, asset_id: id, operation_id: operationId, source: "knowledge", source_version: String(nextVersion) }, true);
            if (!grant.grant_id) throw new CoreAclError(503, "worker authorization unavailable");
            (c as unknown as { set(name: string, value: unknown): void }).set("knowledgeWorkerGrant", grant);
          }
          if (route.endsWith("/delete")) {
            const member = await client.post<{ role: string }>("team-member/get", { team_id: row.team_id, user_id: actor.user_id });
            if (member.role !== "admin") throw new CoreAclError(403, "team admin required to offline");
            const asset = await client.post<{ version: number }>("asset/get", { asset_id: id });
            offline.push({ id, version: asset.version });
          }
        }
        if (offline.length) {
          const current = await client.actor();
          if (current.auth_epoch !== actor.auth_epoch) throw new CoreAclError(403, "AUTH_EPOCH_STALE");
          const offlineIds: string[] = [];
          for (const asset of offline) {
            await client.post("asset/offline", { asset_id: asset.id, expected_version: asset.version, reason: "Knowledge logical delete" });
            offlineIds.push(asset.id);
          }
          // Never invoke Knowledge store.delete: bytes, provenance and history are retained.
          return c.json(wrapOk({ deleted_ids: offlineIds, offline_ids: offlineIds, failed: [], deletion_mode: "logical_offline", storage_retained: true }));
        }
      }
      const current = await client.actor();
      if (current.user_id !== actor.user_id || current.auth_epoch !== actor.auth_epoch) throw new CoreAclError(403, "AUTH_EPOCH_STALE");
      if (route.endsWith("/create")) {
        await next();
        if (c.res.status < 200 || c.res.status >= 300) return;
        const afterCreate = await client.actor();
        if (afterCreate.auth_epoch !== actor.auth_epoch) throw new CoreAclError(403, "AUTH_EPOCH_STALE");
        const envelope = await c.res.clone().json() as { code: number; data?: Record<string, unknown> };
        const id = envelope.data?.wiki_id ?? envelope.data?.code_graph_id;
        if (envelope.code !== 0 || !isValidIdSegment(id)) throw new CoreAclError(503, "knowledge creation incomplete");
        // Register as a draft owned by the verified caller. No implicit publication.
        // A failed authority write leaves an inaccessible retained draft, never a success.
        try {
          const existing = await client.post<{ owner_user_id: string; team_id: string; asset_type: string; visibility: string }>("asset/get", { asset_id: id });
          if (existing.owner_user_id !== actor.user_id || existing.team_id !== body.team_id || existing.asset_type !== (family === "wiki" ? "llm_wiki" : "code_graph")) throw new CoreAclError(403, "existing asset registration conflicts");
          // Create-time opt-in is not a private-to-team migration API. A retry
          // with another visibility must not silently change either authority.
          if (body.visibility !== undefined && existing.visibility !== body.visibility) throw new CoreAclError(409, "existing asset visibility conflicts");
          await client.asset(actor, id, String(body.team_id), family === "wiki" ? "llm_wiki" : "code_graph", "write");
        } catch (error) {
          if (!(error instanceof CoreAclError) || error.status !== 404) throw error;
          await client.post("asset/create", { asset_id: id, team_id: body.team_id, asset_type: family === "wiki" ? "llm_wiki" : "code_graph", name: body.name ?? body.repo_name ?? "Knowledge draft", owner_user_id: actor.user_id, source_type: "knowledge", visibility: body.visibility === "team" ? "team" : "private", status: "draft" });
        }
        return;
      }
      return next();
    } catch (error) {
      if (error instanceof CoreAclError) return c.json(wrapError(error.status, error.message), error.status);
      if (error instanceof SyntaxError) return c.json(wrapError(400, "invalid JSON"), 400);
      throw error;
    }
  };
}
