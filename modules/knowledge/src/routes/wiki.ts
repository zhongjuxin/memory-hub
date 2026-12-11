/**
 * Wiki Routes — 15 endpoints (Hono rewrite).
 *
 * Asset (5): create / get / list / delete / ingest
 * File (8): raw/{ls,read,write,rm} + page/{ls,read,write,rm}
 * Derived (2): graph / search
 *
 * All POST, unified ApiResponseEnvelope.
 * Routes are defined WITHOUT /v2 prefix — the prefix is applied once at server.ts mount level.
 *
 * Multi-tenancy (001): `service_id` is REQUIRED via the `x-tdai-service-id` header on
 * EVERY endpoint (unified with the kernel routing key). id-only endpoints resolve
 * `getById(service_id, wiki_id)` so a foreign tenant's resource is never exposed (R1).
 * service_id / wiki_id are validated as safe path segments before use (R5).
 *
 * 细粒度 ingest progress 不在 KS 暴露：由 Panel 收 ingest_progress 回调并在 wiki/get 聚合。
 */

import { Hono } from "hono";
import { CoreAclError, type CoreAclClient, type CoreActor } from "../middleware/core-acl.js";
import { parseWikiSearchGraphParams } from "./search-params.js";
import { bindPage, pageCitations, resolveCitation, assertProjectReadable, ProvenanceError, type ClaimInput } from "../engines/wiki/provenance.js";

import type { WikiService } from "../store/index.js";
import { EditMutationError } from "../store/wiki-service.js";
import { randomUUID } from "node:crypto";
import type { WikiSourceManager } from "../engines/wiki/index.js";
import type { WikiStatus } from "../store/index.js";
import {
  extractIdFields,
  isValidIdSegment,
  wrapOk,
  wrapError,
  toWikiDetail,
  type BatchDeleteResult,
} from "../api-helpers.js";

export interface WikiRouteDeps {
  wikiService: WikiService;
  wikiMgr: WikiSourceManager;
  /** Public base URL for service_url; should already include the API prefix (e.g. http://host:8421/v3). */
  publicBaseUrl: string;
}

/** Handle WriteOutcome error codes → HTTP response. Returns Response if handled, null otherwise. */
function maybeWriteError(outcome: unknown): Response | null {
  if (outcome === null) return Response.json(wrapError(404, "wiki not found"), { status: 404 });
  if (outcome === "processing") return Response.json(wrapError(409, "wiki is processing; cannot write/delete"), { status: 409 });
  if (outcome === "invalid_path") return Response.json(wrapError(400, "invalid path: traversal detected"), { status: 400 });
  if (outcome === "forbidden_path") return Response.json(wrapError(400, "forbidden path (structural file or outside wiki/)"), { status: 400 });
  if (outcome === "too_large") return Response.json(wrapError(413, "content exceeds size limit"), { status: 413 });
  return null;
}

export function createWikiRoutes(deps: WikiRouteDeps): Hono {
  const app = new Hono();
  const { wikiService, wikiMgr, publicBaseUrl } = deps;
  app.onError((error, c) => {
    const status = error instanceof ProvenanceError ? 503 : 500;
    return c.json(wrapError(status, status === 503 ? "revision unavailable; recovery required" : "wiki operation failed; recovery may be required"), status);
  });
  function syncOrThrow(wikiId: string, projectPath?: string): void {
    if (!wikiMgr.get(wikiId)) {
      if (!projectPath) throw new ProvenanceError("index registration missing; authoritative project path required");
      const registered = wikiMgr.init({ name: wikiId, path: projectPath });
      if (registered.status !== "ready") throw new ProvenanceError(`index registration failed: ${registered.error ?? "unknown"}`);
    }
    const state = wikiMgr.sync(wikiId);
    if (state.status !== "ready") throw new ProvenanceError(`index synchronization failed: ${state.error ?? "unknown"}`);
  }

  function editError(error: unknown): Response {
    const status = error instanceof CoreAclError ? error.status : 503;
    const code = error instanceof CoreAclError && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'EDIT_RECOVERY_REQUIRED';
    return Response.json({...wrapError(status, code), data: error instanceof EditMutationError && error.operationId ? {operation_id: error.operationId} : null}, {status});
  }
  function authority(c: {get(name: string): unknown}) {
    const actor = c.get('knowledgeVerifiedActor') as CoreActor | undefined;
    const coreClient = c.get('knowledgeCoreAclClient') as CoreAclClient | undefined;
    if (!actor || !coreClient) throw new CoreAclError(401, 'ORIGINAL_USER_AUTHORITY_REQUIRED');
    return {actor, coreClient};
  }
  for (const operation of ['read', 'recover'] as const) app.post('/edit/' + operation, async c => {
    try {
      const body = await c.req.json<Record<string, unknown>>(), serviceId = c.req.header('x-tdai-service-id');
      if (!isValidIdSegment(serviceId) || !isValidIdSegment(body.wiki_id)) throw new CoreAclError(400, 'INVALID_WIKI_SELECTOR');
      const row = wikiService.getById(serviceId, body.wiki_id);
      if (!row) throw new CoreAclError(404, 'WIKI_NOT_FOUND');
      const {coreClient} = authority(c as unknown as {get(name: string): unknown});
      if (operation === 'read') {
        if ((body.kind !== 'page' && body.kind !== 'raw') || typeof body.ref !== 'string') throw new CoreAclError(400, 'INVALID_EDIT_REF');
        return c.json(wrapOk(await wikiService.editRead(serviceId, row.team_id, row.wiki_id, body.kind, body.ref, coreClient)));
      }
      if (typeof body.operation_id !== 'string') throw new CoreAclError(400, 'INVALID_OPERATION_ID');
      c.header('x-tdai-operation-id', body.operation_id);
      return c.json(wrapOk(await wikiService.editRecover(serviceId, row.team_id, row.wiki_id, body.operation_id, coreClient,
        () => syncOrThrow(row.wiki_id, wikiService.dirFor(serviceId, row.team_id, row.wiki_id)))));
    } catch (error) { return editError(error); }
  });

  // ═══════════════════ Asset Layer ═══════════════════

  // ── id-only (service_id + wiki_id) ──

  app.post("/get", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);

    const row = wikiService.getById(serviceId, wikiId);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);
    return c.json(wrapOk(toWikiDetail(row)));
  });

  app.post("/ingest", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);
    const requesterUserId = typeof body.user_id === "string" && body.user_id ? body.user_id : undefined;
    // 设计 2026-09-21 §3.3：可选 on_busy，默认 'reject' 保持原并发拒绝语义；
    // 'replace' 由 Panel 复合端点专用（取消旧任务 + 排队新任务）。
    const onBusy = body.on_busy === "replace" ? "replace" : "reject";

    const row = wikiService.getById(serviceId, wikiId);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);

    // 空 wiki 禁止 ingest：无源文件时拒绝（避免静默成功 pageCount=0）
    const sources = wikiService.rawLs(serviceId, row.team_id, wikiId);
    if (!sources || sources.length === 0) {
      return c.json(wrapError(400, "wiki has no source files, upload before ingest"), 400);
    }

    const trustedGrant = (c as unknown as { get(name: string): { grant_id: string } | undefined }).get("knowledgeWorkerGrant");
    const result = wikiService.ingest(serviceId, row.team_id, wikiId, requesterUserId, { onBusy, trustedGrantId: trustedGrant?.grant_id });
    if (result.kind === "not_found") return c.json(wrapError(404, "wiki not found"), 404);
    if (result.kind === "busy") {
      // 并发拒绝：干净最小的 409 响应体（调用方用 code 判断，不 parse message）。
      return c.json({ code: 409, message: "busy", data: { status: result.status, step: result.step } }, 409);
    }
    // ok = 直接入队；queued = 已有在途任务，按 replace 取消旧任务后排队新任务。
    return c.json(
      wrapOk({
        wiki_id: result.row.wiki_id,
        status: result.row.status,
        queued: result.kind === "queued",
      }),
      202,
    );
  });

  app.post("/delete", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const wikiIds = body.wiki_ids;
    if (!Array.isArray(wikiIds) || wikiIds.length === 0) {
      return c.json(wrapError(400, "wiki_ids is required (non-empty array)"), 400);
    }
    if (wikiIds.length > 100) {
      return c.json(wrapError(400, "wiki_ids exceeds max 100"), 400);
    }

    const result: BatchDeleteResult = { deleted_ids: [], failed: [] };
    for (const id of wikiIds) {
      if (!isValidIdSegment(id)) {
        result.failed.push({ id: String(id), reason: "invalid id" });
        continue;
      }
      const row = wikiService.getById(serviceId, id);
      if (!row) {
        result.failed.push({ id, reason: "not found" });
        continue;
      }
      const ok = wikiService.delete(serviceId, row.team_id, id);
      if (ok) {
        // wiki engine manager 注册清理仍由路由负责（wikiMgr 未注入 service）；
        // 连接/元数据/磁盘四类清理已在 service.cleanupResources 内完成。
        try { wikiMgr.remove(id); } catch (err) { console.warn(`[wiki] wikiMgr.remove(${id}) failed:`, err); }
        result.deleted_ids.push(id);
      } else {
        result.failed.push({ id, reason: "delete failed" });
      }
    }
    return c.json(wrapOk(result));
  });

  app.post("/update-meta", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);

    const patch: { name?: string; summary?: string | null } = {};
    if (typeof body.name === "string" && body.name) patch.name = body.name;
    if (body.summary !== undefined) {
      patch.summary = typeof body.summary === "string" ? body.summary : null;
    }
    if (!patch.name && patch.summary === undefined) {
      return c.json(wrapError(400, "at least one of name/summary must be provided"), 400);
    }

    const updated = wikiService.updateMeta(serviceId, wikiId, patch);
    if (!updated) return c.json(wrapError(404, "wiki not found"), 404);
    return c.json(wrapOk(toWikiDetail(updated)));
  });

  // ── WITH-IdFields (service_id + team_id) ──

  app.post("/create", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const name = body.name;
    if (typeof name !== "string" || !name) return c.json(wrapError(400, "name is required"), 400);

    // 外部来源（iWiki 等）：source_type 决定详情页 UI 走「上传文件」还是「从外部拉取」。
    // 二者必须成对出现：有 URL 无类型 → 前端无法判断来源；有类型无 URL → 导入无从下手。
    const sourceType =
      typeof body.source_type === "string" && body.source_type ? body.source_type : undefined;
    const sourceUrl =
      typeof body.source_url === "string" && body.source_url ? body.source_url : undefined;
    if (sourceType && !sourceUrl) {
      return c.json(wrapError(400, "source_url is required when source_type is set"), 400);
    }
    if (sourceUrl && !sourceType) {
      return c.json(wrapError(400, "source_type is required when source_url is set"), 400);
    }

    const actor = (c as unknown as { get(name: string): { user_id: string } | undefined }).get("knowledgeVerifiedActor");
    if (!actor?.user_id) return c.json(wrapError(401, "verified create caller required"), 401);
    const { row, existed } = wikiService.create({
      service_id: ids.service_id,
      team_id: ids.team_id,
      name,
      source_type: sourceType,
      source_url: sourceUrl,
      owner_user_id: actor.user_id,
      visibility: body.visibility === "team" ? "team" : "private",
      user_id: actor.user_id,
      agent_id: ids.agent_id,
      task_id: ids.task_id,
    });

    // Persist service_url (tools self-discovery base; resource selected via
    // knowledge_id in request body, so the URL is service-level, not
    // resource-scoped). publicBaseUrl already includes the API prefix; proxy
    // appends `/tools/list` | `/tools/call` directly.
    if (!existed && publicBaseUrl) {
      const serviceUrl = publicBaseUrl;
      const updated = wikiService.updateServiceUrl(ids.service_id, row.wiki_id, serviceUrl);
      if (updated) return c.json(wrapOk(toWikiDetail(updated)), 201);
    }

    return c.json(wrapOk(toWikiDetail(row)), existed ? 200 : 201);
  });

  app.post("/list", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const status = typeof body.status === "string" ? (body.status as WikiStatus) : undefined;
    const limit = typeof body.limit === "number" ? body.limit : 20;
    const offset = typeof body.offset === "number" ? body.offset : 0;

    const items = wikiService.list(ids.service_id, ids.team_id, { syncStatus: status, limit, offset });
    const total = wikiService.count(ids.service_id, ids.team_id, status ? { syncStatus: status } : undefined);
    return c.json(wrapOk({ items: items.map(toWikiDetail), total }));
  });

  // ═══════════════════ File Layer raw/* ═══════════════════

  // ── id-only ──

  app.post("/raw/ls", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);

    const row = wikiService.getById(serviceId, wikiId);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);

    const items = wikiService.rawLs(serviceId, row.team_id, wikiId);
    if (items === null) return c.json(wrapError(404, "wiki not found"), 404);
    return c.json(wrapOk({ items }));
  });

  app.post("/raw/read", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const filenames = body.filenames;
    if (!Array.isArray(filenames) || filenames.length === 0) {
      return c.json(wrapError(400, "filenames is required (non-empty array)"), 400);
    }
    if (!filenames.every((s): s is string => typeof s === "string")) {
      return c.json(wrapError(400, "filenames must be string[]"), 400);
    }

    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);

    const row = wikiService.getById(serviceId, wikiId);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);

    try {
      const result = wikiService.rawReadMany(serviceId, row.team_id, wikiId, filenames);
      const err = maybeWriteError(result);
      if (err) return err;
      return c.json(wrapOk({ items: result }));
    } catch (err) {
      if (err instanceof CoreAclError) {
        if (err.status === 401) return c.json(wrapError(401, "active end-user authorization required"), 401);
        if (err.status === 403) return c.json(wrapError(403, "asset operation denied"), 403);
        if (err.status === 404) return c.json(wrapError(404, "wiki not found"), 404);
        if (err.status === 409) return c.json(wrapError(409, "version conflict"), 409);
        return c.json(wrapError(503, "authority unavailable; recovery may be required"), 503);
      }
      if (err instanceof ProvenanceError) return c.json(wrapError(503, "revision unavailable; recovery required"), 503);
      const governed = err as { status?: number };
      if (governed.status === 409) return c.json(wrapError(409, err instanceof Error ? err.message : "revision conflict"), 409);
      if (governed.status === 503) return c.json(wrapError(503, "operation incomplete; recovery required"), 503);
      const msg = err instanceof Error ? err.message : String(err);
      if (/^(?:filenames|refs|pages) exceeds max /.test(msg)) return c.json(wrapError(400, msg), 400);
      return c.json(wrapError(503, "operation incomplete; recovery required"), 503);
    }
  });

  // ── WITH-IdFields ──

  for (const mode of ["write", "import"] as const) app.post("/raw/" + mode, async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const wikiId = body.wiki_id;
    const files = body.files;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);
    if (!Array.isArray(files) || files.length === 0) {
      return c.json(wrapError(400, "files is required (non-empty array)"), 400);
    }

    // 上传大小限制（防御纵深，Panel 侧已有同样校验）
    const MAX_FILE_SIZE = 512 * 1024;
    const MAX_FILES = 10;
    const MAX_TOTAL = 5 * 1024 * 1024;
    if (files.length > MAX_FILES) {
      return c.json(wrapError(413, `too many files (max ${MAX_FILES})`), 413);
    }
    let totalSize = 0;

    const validated: { filename: string; content: string }[] = [];
    for (const item of files) {
      if (!item || typeof item !== "object") {
        return c.json(wrapError(400, "files items must be {filename, content}"), 400);
      }
      const r = item as Record<string, unknown>;
      if (typeof r.filename !== "string" || !r.filename) {
        return c.json(wrapError(400, "filename is required for each file"), 400);
      }
      if (typeof r.content !== "string") {
        return c.json(wrapError(400, "content must be string for each file"), 400);
      }
      const size = Buffer.byteLength(r.content, "utf-8");
      if (size > MAX_FILE_SIZE) {
        return c.json(wrapError(413, `file too large: ${r.filename} (max ${MAX_FILE_SIZE} bytes)`), 413);
      }
      totalSize += size;
      validated.push({ filename: r.filename, content: r.content });
    }
    if (totalSize > MAX_TOTAL) {
      return c.json(wrapError(413, `total too large (max ${MAX_TOTAL} bytes)`), 413);
    }

    try {
      const {actor, coreClient} = authority(c as unknown as {get(name: string): unknown});
      if (mode === 'import') {
        await wikiService.assertRawImportAuthority(ids.service_id, ids.team_id, wikiId, actor.user_id, coreClient);
        const result = wikiService.rawWriteMany(ids.service_id, ids.team_id, wikiId, validated, actor.user_id);
        const err = maybeWriteError(result); if (err) return err;
        return c.json(wrapOk({items: result}));
      }
      const operationId = c.req.header('x-tdai-operation-id') ?? randomUUID(); c.header('x-tdai-operation-id', operationId);
      const result = await wikiService.rawWriteGoverned(ids.service_id, ids.team_id, wikiId, validated, {
        expectedVersion: body.expected_version as number, expectedAssetVersion: body.expected_asset_version as number,
        operationId, actorId: actor.user_id, coreClient,
        syncIndex: () => syncOrThrow(wikiId, wikiService.dirFor(ids.service_id, ids.team_id, wikiId)),
      });
      return c.json(wrapOk(result));
    } catch (err) { return editError(err); }
  });

  app.post("/raw/rm", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const wikiId = body.wiki_id;
    const filenames = body.filenames;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);
    if (!Array.isArray(filenames) || filenames.length === 0) {
      return c.json(wrapError(400, "filenames is required (non-empty array)"), 400);
    }
    if (!filenames.every((s): s is string => typeof s === "string")) {
      return c.json(wrapError(400, "filenames must be string[]"), 400);
    }

    try {
      // B1治理修复：raw/rm 旧入口必须走与 raw/write 相同的 owner+draft/rejected 授权。
      const {actor, coreClient} = authority(c as unknown as {get(name: string): unknown});
      await wikiService.assertRawImportAuthority(ids.service_id, ids.team_id, wikiId, actor.user_id, coreClient);
      const result = await wikiService.rawRm(ids.service_id, ids.team_id, wikiId, filenames);
      const err = maybeWriteError(result);
      if (err) return err;
      syncOrThrow(wikiId, wikiService.dirFor(ids.service_id, ids.team_id, wikiId));
      return c.json(wrapOk(result));
    } catch (err) {
      if (err instanceof CoreAclError) {
        if (err.status === 401) return c.json(wrapError(401, "active end-user authorization required"), 401);
        if (err.status === 403) return c.json(wrapError(403, "asset operation denied"), 403);
        if (err.status === 404) return c.json(wrapError(404, "wiki not found"), 404);
        if (err.status === 409) return c.json(wrapError(409, "version conflict"), 409);
        return c.json(wrapError(503, "authority unavailable; recovery may be required"), 503);
      }
      if (err instanceof ProvenanceError) return c.json(wrapError(503, "revision unavailable; recovery required"), 503);
      const governed = err as { status?: number };
      if (governed.status === 409) return c.json(wrapError(409, err instanceof Error ? err.message : "revision conflict"), 409);
      if (governed.status === 503) return c.json(wrapError(503, "operation incomplete; recovery required"), 503);
      const msg = err instanceof Error ? err.message : String(err);
      if (/^(?:filenames|refs|pages) exceeds max /.test(msg)) return c.json(wrapError(400, msg), 400);
      return c.json(wrapError(503, "operation incomplete; recovery required"), 503);
    }
  });

  // ═══════════════════ File Layer page/* ═══════════════════

  // ── id-only ──

  app.post("/page/ls", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);

    const row = wikiService.getById(serviceId, wikiId);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);

    const items = wikiService.pageLs(serviceId, row.team_id, wikiId);
    if (items === null) return c.json(wrapError(404, "wiki not found"), 404);
    return c.json(wrapOk({ items }));
  });

  app.post("/page/read", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const refs = body.refs;
    if (!Array.isArray(refs) || refs.length === 0) {
      return c.json(wrapError(400, "refs is required (non-empty array)"), 400);
    }
    if (!refs.every((s): s is string => typeof s === "string")) {
      return c.json(wrapError(400, "refs must be string[]"), 400);
    }

    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);

    const row = wikiService.getById(serviceId, wikiId);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);

    try {
      const result = wikiService.pageReadMany(serviceId, row.team_id, wikiId, refs);
      const err = maybeWriteError(result);
      if (err) return err;
      const project = wikiService.dirFor(serviceId, row.team_id, wikiId);
      if (body.citation_id !== undefined) {
        if (typeof body.citation_id !== "string" || refs.length !== 1) return c.json(wrapError(400, "citation_id requires exactly one page ref"), 400);
        if (body.page_revision !== undefined && typeof body.page_revision !== "string") return c.json(wrapError(400, "page_revision must be a revision hash"), 400);
        return c.json(wrapOk(resolveCitation(project, refs[0], body.citation_id, body.page_revision as string | undefined)));
      }
      const items = Array.isArray(result) ? result.map(item => ({ ...item, ...("content" in item ? { citation: pageCitations(project, item.ref) } : {}) })) : result;
      return c.json(wrapOk({ items }));
    } catch (err) {
      if (err instanceof CoreAclError) {
        if (err.status === 401) return c.json(wrapError(401, "active end-user authorization required"), 401);
        if (err.status === 403) return c.json(wrapError(403, "asset operation denied"), 403);
        if (err.status === 404) return c.json(wrapError(404, "wiki not found"), 404);
        if (err.status === 409) return c.json(wrapError(409, "version conflict"), 409);
        return c.json(wrapError(503, "authority unavailable; recovery may be required"), 503);
      }
      if (err instanceof ProvenanceError) return c.json(wrapError(503, "revision unavailable; recovery required"), 503);
      const governed = err as { status?: number };
      if (governed.status === 409) return c.json(wrapError(409, err instanceof Error ? err.message : "revision conflict"), 409);
      if (governed.status === 503) return c.json(wrapError(503, "operation incomplete; recovery required"), 503);
      const msg = err instanceof Error ? err.message : String(err);
      if (/^(?:filenames|refs|pages) exceeds max /.test(msg)) return c.json(wrapError(400, msg), 400);
      return c.json(wrapError(503, "operation incomplete; recovery required"), 503);
    }
  });

  // Extractive claim registration does not write/publish pages. Existing middleware
  // treats this route as WRITE and verifies service, live actor/epoch and asset ACL.
  app.post("/page/bind", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId) || !isValidIdSegment(body.wiki_id)) return c.json(wrapError(400, "service and wiki_id required"), 400);
    const row = wikiService.getById(serviceId, body.wiki_id);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);
    if (typeof body.ref !== "string" || typeof body.expected_revision !== "string" || !Array.isArray(body.claims)) return c.json(wrapError(400, "ref, expected_revision and complete claims required"), 400);
    if (body.claims.length > 1000) return c.json(wrapError(413, "too many claims"), 413);
    // Resolve through the existing service first (no hash-only/private blob API).
    const current = wikiService.pageReadMany(serviceId, row.team_id, row.wiki_id, [body.ref]);
    const err = maybeWriteError(current); if (err) return err;
    const project = wikiMgr.get(row.wiki_id)?.path;
    if (!project) throw new ProvenanceError("wiki revision store unavailable");
    return c.json(wrapOk(bindPage(project, body.ref, body.expected_revision, body.claims as ClaimInput[])));
  });

  // ── WITH-IdFields ──

  app.post("/page/write", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const wikiId = body.wiki_id;
    const pages = body.pages;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);
    if (!Array.isArray(pages) || pages.length === 0) {
      return c.json(wrapError(400, "pages is required (non-empty array)"), 400);
    }

    const validated: { ref: string; content: string }[] = [];
    for (const item of pages) {
      if (!item || typeof item !== "object") {
        return c.json(wrapError(400, "pages items must be {ref, content}"), 400);
      }
      const r = item as Record<string, unknown>;
      if (typeof r.ref !== "string" || !r.ref) {
        return c.json(wrapError(400, "ref is required for each page"), 400);
      }
      if (typeof r.content !== "string") {
        return c.json(wrapError(400, "content must be string for each page"), 400);
      }
      validated.push({ ref: r.ref, content: r.content });
    }

    try {
      if (!Number.isSafeInteger(body.expected_version) || !Number.isSafeInteger(body.expected_asset_version)) return c.json(wrapError(400, "expected_version and expected_asset_version are required integer CAS values"), 400);
      const context = c as unknown as { get(name: string): unknown };
      const actor = context.get("knowledgeVerifiedActor") as { user_id: string } | undefined;
      const coreClient = context.get("knowledgeCoreAclClient") as Parameters<WikiService["pageWriteGoverned"]>[4]["coreClient"] | undefined;
      if (!actor?.user_id || !coreClient) throw new ProvenanceError("trusted governed-write authority context unavailable");
      const result = await wikiService.pageWriteGoverned(ids.service_id, ids.team_id, wikiId, validated, {
        expectedVersion: body.expected_version as number,
        expectedAssetVersion: body.expected_asset_version as number,
        operationId: c.req.header("x-tdai-operation-id") ?? randomUUID(),
        actorId: actor.user_id, coreClient,
        syncIndex: () => syncOrThrow(wikiId, wikiService.dirFor(ids.service_id, ids.team_id, wikiId)),
      });
      const err = maybeWriteError(result);
      if (err) return err;
      return c.json(wrapOk(result));
    } catch (err) { return editError(err); }
  });

  app.post("/page/rm", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const wikiId = body.wiki_id;
    const refs = body.refs;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);
    if (!Array.isArray(refs) || refs.length === 0) {
      return c.json(wrapError(400, "refs is required (non-empty array)"), 400);
    }
    if (!refs.every((s): s is string => typeof s === "string")) {
      return c.json(wrapError(400, "refs must be string[]"), 400);
    }

    try {
      // B1治理修复：page/rm 旧入口必须与 page/write governed 路径保持同一 owner+draft/rejected 授权。
      const {actor, coreClient} = authority(c as unknown as {get(name: string): unknown});
      await wikiService.assertRawImportAuthority(ids.service_id, ids.team_id, wikiId, actor.user_id, coreClient);
      const result = await wikiService.pageRm(ids.service_id, ids.team_id, wikiId, refs);
      const err = maybeWriteError(result);
      if (err) return err;
      syncOrThrow(wikiId, wikiService.dirFor(ids.service_id, ids.team_id, wikiId));
      return c.json(wrapOk(result));
    } catch (err) {
      if (err instanceof CoreAclError) {
        if (err.status === 401) return c.json(wrapError(401, "active end-user authorization required"), 401);
        if (err.status === 403) return c.json(wrapError(403, "asset operation denied"), 403);
        if (err.status === 404) return c.json(wrapError(404, "wiki not found"), 404);
        if (err.status === 409) return c.json(wrapError(409, "version conflict"), 409);
        return c.json(wrapError(503, "authority unavailable; recovery may be required"), 503);
      }
      if (err instanceof ProvenanceError) return c.json(wrapError(503, "revision unavailable; recovery required"), 503);
      const governed = err as { status?: number };
      if (governed.status === 409) return c.json(wrapError(409, err instanceof Error ? err.message : "revision conflict"), 409);
      if (governed.status === 503) return c.json(wrapError(503, "operation incomplete; recovery required"), 503);
      const msg = err instanceof Error ? err.message : String(err);
      if (/^(?:filenames|refs|pages) exceeds max /.test(msg)) return c.json(wrapError(400, msg), 400);
      return c.json(wrapError(503, "operation incomplete; recovery required"), 503);
    }
  });

  // Authorized export uses the same middleware read/epoch gate as raw/page reads.
  app.post("/export", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId) || !isValidIdSegment(body.wiki_id)) return c.json(wrapError(400, "service and wiki_id required"), 400);
    const row = wikiService.getById(serviceId, body.wiki_id);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);
    const raw = wikiService.rawLs(serviceId, row.team_id, row.wiki_id) ?? [];
    const pages = wikiService.pageLs(serviceId, row.team_id, row.wiki_id) ?? [];
    return c.json(wrapOk({ wiki: toWikiDetail(row), raw: raw.length ? wikiService.rawReadMany(serviceId, row.team_id, row.wiki_id, raw.map((f) => f.filename)) : [], pages: pages.length ? wikiService.pageReadMany(serviceId, row.team_id, row.wiki_id, pages.map((p) => p.id)) : [], export_format: "knowledge-json-v1" }));
  });

  // ═══════════════════ Derived Views (id-only) ═══════════════════

  app.post("/graph", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);

    const row = wikiService.getById(serviceId, wikiId);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);

    assertProjectReadable(wikiService.dirFor(serviceId, row.team_id, wikiId));
    if (row.status !== "ready") {
      return c.json(wrapOk({ nodes: [], edges: [], communities: [] }));
    }
    const graphData = wikiMgr.graph(wikiId);
    return c.json(wrapOk(graphData));
  });

  app.post("/search", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const query = body.query;
    if (typeof query !== "string" || !query) return c.json(wrapError(400, "query is required"), 400);

    const wikiId = body.wiki_id;
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"), 400);

    const row = wikiService.getById(serviceId, wikiId);
    if (!row) return c.json(wrapError(404, "wiki not found"), 404);

    assertProjectReadable(wikiService.dirFor(serviceId, row.team_id, wikiId));
    if (row.status !== "ready") {
      // KP-20: not-ready (e.g. indexing in progress, index not queryable yet) must be
      // distinguishable from a genuine completed search with zero hits — the latter
      // keeps its exact envelope shape without the not_ready flag.
      return c.json(wrapOk({ results: [], links: [], count: 0, not_ready: true }));
    }

    const limit = typeof body.limit === "number" ? body.limit : 20;

    // Optional graph-expansion params (PRD §4.1), shared with the tools route so
    // the same request cannot be accepted on one path and dropped on another.
    const graphParams = parseWikiSearchGraphParams(body);
    if (!graphParams.ok) return c.json(wrapError(400, graphParams.message), 400);

    const response = wikiMgr.search(wikiId, query, limit, graphParams.params);
    return c.json(wrapOk(response));
  });

  return app;
}
