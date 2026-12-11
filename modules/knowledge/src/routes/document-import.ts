import { Hono, type MiddlewareHandler } from "hono";
import { createHash } from "node:crypto";
import { isValidIdSegment, wrapError, wrapOk } from "../api-helpers.js";
import { verifyBearer } from "../middleware/auth.js";
import { CoreAclClient, CoreAclError } from "../middleware/core-acl.js";
import { blockedImports, commitImport, findReceipt, importFingerprint, type ImportIdentity, type ImportWikiService } from "../document-import/commit.js";
import { BINARY_INGRESS_CONTRACT, DocumentImportError, FORMATS, LIMITS, requireBound, safeFilename, type DocumentFormat } from "../document-import/contract.js";
import { processDocument } from "../document-import/process.js";
import { assertSupervisedOcrExecutor, type OcrExecutor } from "../document-import/supervised-ocr.js";
import { acquireImportSlot, releaseImportSlot, assertImportWorkerHealthy } from "../document-import/worker-safety.js";
export interface DocumentImportRouteDeps {
  wikiService: ImportWikiService; coreEndpoint: string; serviceKey: string;
  /** Server-owned approved pdfjs-dist@4.10.38 legacy/build/pdf.mjs; NEVER request supplied. */
  pdfModulePath?: string;
  /** Trusted bootstrap only: supervised executor via inherited HOST channel.
   * No bare native adapter/config; never request-selectable. Omitted fails closed on missing PDF text. */
  ocrExecutor?: OcrExecutor;
  /** Source execution needs ['--import', absolute tsx ESM loader]; compiled runtime needs none.
   * Package/deployment must copy parser-child.mjs next to compiled converter. */
  parserExecArgv?: string[]; parserChildPath?: string;
}
async function readBounded(request: Request, signal: AbortSignal): Promise<Uint8Array> {
  const length = request.headers.get("content-length");
  requireBound(length === null || /^\d+$/.test(length) && Number(length) <= LIMITS.inputBytes, "INPUT_LIMIT", 413);
  const reader = request.body?.getReader(); requireBound(reader, "EMPTY_BODY", 400);
  const chunks: Uint8Array[] = []; let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); }; signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) { signal.throwIfAborted(); const item = await reader.read(); signal.throwIfAborted(); if (item.done) break;
      size += item.value.length; requireBound(size <= LIMITS.inputBytes, "INPUT_LIMIT", 413); chunks.push(item.value); }
    requireBound(size > 0 && (length === null || size === Number(length)), "BODY_LENGTH_INVALID", 400); return Buffer.concat(chunks, size);
  } finally { signal.removeEventListener("abort", cancel); await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
/** Mandatory registration ahead of legacy wiki/tools routes. Unknown/pending journals deny read/ingest.
 * The single-writer deployment and this hook are safety requirements, not optional optimizations. */
export function createDocumentImportSafetyMiddleware(wiki: ImportWikiService): MiddlewareHandler {
  return async (c, next) => {
    if (!/\/(wiki|tools|wiki-source)\//.test(c.req.path)) return next();
    let body: Record<string, unknown>;
    try { body = await c.req.json(); } catch { return next(); }
    const service = c.req.header("x-tdai-service-id"); if (!isValidIdSegment(service)) return next();
    const ids = [body.wiki_id, body.knowledge_id, ...(Array.isArray(body.wiki_ids) ? body.wiki_ids : [])];
    for (const id of ids) {
      if (!isValidIdSegment(id)) continue;
      const row = wiki.getById(service, id);
      if (row && blockedImports(wiki, { serviceId: service, teamId: row.team_id, wikiId: id }))
        return c.json(wrapError(409, "DOCUMENT_IMPORT_RECOVERY_REQUIRED"), 409);
    }
    return next();
  };
}
export function createDocumentImportRoutes(deps: DocumentImportRouteDeps): Hono {
  const app = new Hono();
  requireBound(!Object.hasOwn(deps, "nativeOcr"), "OCR_SUPERVISED_SANDBOX_EXECUTOR_REQUIRED", 503);
  assertSupervisedOcrExecutor(deps.ocrExecutor);
  const ocrAdapter = deps.ocrExecutor; // no executor => invokeOcr fails closed, never local spawn
  app.use("*", async (c, next) => {
    if (!deps.serviceKey) return c.json(wrapError(503, "service authentication is not configured"), 503);
    if (!verifyBearer(c.req.header("authorization"), deps.serviceKey)) return c.json(wrapError(401, "service authentication required"), 401);
    return next();
  });
  app.post("/write", async c => {
    let acquired = false;
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60000)]);
    try {
      assertImportWorkerHealthy();
      const query = new URL(c.req.url).searchParams;
      requireBound([...query.keys()].every(k => BINARY_INGRESS_CONTRACT.query.includes(k)) &&
        [...query.keys()].every(k => query.getAll(k).length === 1), "INVALID_QUERY_SELECTORS", 400);
      const serviceId = c.req.header("x-tdai-service-id"), teamId = c.req.header("x-tdai-team-id"), wikiId = query.get("wiki_id");
      requireBound(isValidIdSegment(serviceId) && isValidIdSegment(teamId) && isValidIdSegment(wikiId), "INVALID_SCOPE", 400);
      const format = query.get("format") as DocumentFormat, filename = safeFilename(query.get("filename") ?? "");
      requireBound(FORMATS.includes(format), "FORMAT_INVALID", 400);
      const version = query.get("expected_version") ?? "";
      requireBound(/^(0|[1-9]\d{0,14})$/.test(version), "EXPECTED_VERSION_REQUIRED", 400);
      const expectedVersion = Number(version), operationId = c.req.header("x-tdai-operation-id") ?? "";
      requireBound(/^[A-Za-z0-9._:-]{8,200}$/.test(operationId), "OPERATION_ID_REQUIRED", 400);
      requireBound(c.req.header("content-type")?.split(";")[0].trim().toLowerCase() === "application/octet-stream" &&
        !c.req.header("content-encoding"), "RAW_OCTET_STREAM_REQUIRED", 415);
      const client = new CoreAclClient(deps.coreEndpoint, serviceId, c.req.header("x-tdai-user-key") ?? "");
      const actor = await client.actor();
      requireBound(!c.req.header("x-tdai-user-id") || c.req.header("x-tdai-user-id") === actor.user_id, "SUBJECT_SELECTOR_MISMATCH", 403);
      const row = deps.wikiService.getById(serviceId, wikiId); requireBound(row && row.team_id === teamId, "ASSET_SCOPE_MISMATCH", 403);
      const id: ImportIdentity = { serviceId, teamId, wikiId, actorId: actor.user_id, ownerId: row.owner_user_id ?? "", epoch: actor.auth_epoch,
        operationId, expectedVersion, filename };
      const assertAuthorized = async () => {
        signal.throwIfAborted(); const current = await client.actor();
        requireBound(current.user_id === actor.user_id && current.auth_epoch === actor.auth_epoch, "AUTH_EPOCH_STALE", 403);
        await client.asset(current, wikiId, teamId, "llm_wiki", "write");
        const asset = await client.post<{ owner_user_id: string; team_id: string; status: string }>("asset/get", { asset_id: wikiId });
        requireBound(asset.owner_user_id === id.ownerId && asset.owner_user_id === current.user_id && asset.team_id === teamId, "ASSET_OWNER_SCOPE_MISMATCH", 403);
        requireBound(asset.status !== 'candidate', 'ASSET_CANDIDATE_READ_ONLY', 409);
        requireBound(['draft', 'rejected'].includes(asset.status), 'ASSET_STATE_NOT_EDITABLE', 409);
        const after = await client.actor();
        requireBound(after.user_id === current.user_id && after.auth_epoch === current.auth_epoch, "AUTH_EPOCH_STALE", 403);
        signal.throwIfAborted();
      };
      await assertAuthorized();
      acquireImportSlot(); acquired = true;
      const bytes = await readBounded(c.req.raw, signal); await assertAuthorized();
      const source = { sha256: createHash("sha256").update(bytes).digest("hex"), format, bytes: bytes.length };
      const prior = findReceipt(deps.wikiService, id);
      if (prior) {
        requireBound(prior.fingerprint === importFingerprint(id, source), "OPERATION_CONFLICT", 409);
        requireBound(prior.state === "committed", "IMPORT_UNKNOWN_REQUIRES_RECOVERY", 409);
        await assertAuthorized();
        const raw = deps.wikiService.rawRead(serviceId, teamId, wikiId, prior.raw_filename);
        requireBound(raw !== null && createHash("sha256").update(raw).digest("hex") === prior.raw_sha256, "IMPORT_SOURCE_CHANGED", 409);
        return c.json(wrapOk({ ...prior, replay: true }));
      }
      requireBound(row.version === expectedVersion, "SOURCE_VERSION_CONFLICT", 409);
      requireBound(!blockedImports(deps.wikiService, id), "IMPORT_RECOVERY_REQUIRED", 409);
      await assertAuthorized();
      const doc = await processDocument(bytes, format, { signal, assertAuthorized, ocrAdapter, pdfModulePath: deps.pdfModulePath,
        execArgv: deps.parserExecArgv, childPath: deps.parserChildPath });
      await assertAuthorized();
      const receipt = await commitImport(deps.wikiService, id, bytes, doc, assertAuthorized, signal, format);
      return c.json(wrapOk({ ...receipt, replay: false }), 201);
    } catch (error) {
      const status = error instanceof CoreAclError || error instanceof DocumentImportError ? error.status : signal.aborted ? 408 : 503;
      const code = error instanceof CoreAclError ? error.message : error instanceof DocumentImportError ? error.code : signal.aborted ? "IMPORT_CANCELLED_OR_TIMED_OUT" : "IMPORT_FAILED";
      return new Response(JSON.stringify(wrapError(status, code)), { status: status === 499 ? 408 : status, headers: { "content-type": "application/json" } });
    } finally { if (acquired) releaseImportSlot(); }
  });
  return app;
}
