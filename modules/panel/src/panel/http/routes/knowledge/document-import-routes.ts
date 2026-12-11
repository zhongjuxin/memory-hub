/** Raw binary BFF only. No implicit ingest/publication and no client credentials in URLs. */
import type { Hono } from 'hono';
import type { PanelDeps } from '../../../panel-deps.js';
import type { DocumentImportFormat } from '../../../kernel/ports/knowledge-client-port.js';
import { validatePanelMetaHeaders } from '../../middleware/validate-panel-headers.js';
import { respondControlError } from '../../envelope.js';
import { buildCtx, requireWikiWritable, runKs } from './common.js';
const MAX_BYTES = 16 * 1024 * 1024;
const formats = ['pdf', 'docx', 'html', 'csv', 'tsv', 'md', 'txt'] as const;
const validId = (s: string | null): s is string => !!s && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(s);
export function registerKnowledgeDocumentImportRoutes(api: Hono, deps: PanelDeps): void {
  api.post('/knowledge/document-import/write', validatePanelMetaHeaders(deps), async (c) => {
    const query = new URL(c.req.url).searchParams;
    const allowed = ['wiki_id', 'expected_version', 'format', 'filename'];
    if ([...query.keys()].some(k => !allowed.includes(k) || query.getAll(k).length !== 1)) return respondControlError(c, 400, 'INVALID_QUERY_SELECTORS');
    const wikiId = query.get('wiki_id'), expectedVersion = query.get('expected_version');
    const format = query.get('format'), filename = query.get('filename');
    if (!validId(wikiId) || !expectedVersion || !/^(0|[1-9]\d{0,14})$/.test(expectedVersion) ||
        !formats.includes(format as DocumentImportFormat) || !filename || Buffer.byteLength(filename) > 180 ||
        /[\x00-\x1f\x7f/\\:%]/.test(filename) || filename.includes('..') || filename === '.' || filename.trim() !== filename) {
      return respondControlError(c, 400, 'INVALID_IMPORT_SELECTORS');
    }
    // Client must retain this key on retry; middleware's generated request ID is
    // not an upload idempotency contract and must not silently substitute for it.
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(c.req.header('x-tdai-operation-id') ?? '')) return respondControlError(c, 400, 'OPERATION_ID_REQUIRED');
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream' || c.req.header('content-encoding')) return respondControlError(c, 415, 'RAW_OCTET_STREAM_REQUIRED');
    const length = c.req.header('content-length');
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) return respondControlError(c, 413, 'INPUT_LIMIT');
    const ctx = buildCtx(c), gate = await requireWikiWritable(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    if (!gate.asset?.team_id) return respondControlError(c, 403, 'ASSET_TEAM_REQUIRED');
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60_000)]);
    const reader = c.req.raw.body?.getReader();
    if (!reader) return respondControlError(c, 400, 'EMPTY_BODY');
    const chunks: Uint8Array[] = []; let size = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted(); const item = await reader.read(); signal.throwIfAborted(); if (item.done) break;
        size += item.value.byteLength;
        if (size > MAX_BYTES) return respondControlError(c, 413, 'INPUT_LIMIT');
        chunks.push(item.value);
      }
      if (!size || (length !== undefined && size !== Number(length))) return respondControlError(c, 400, 'BODY_LENGTH_INVALID');
      return await runKs(c, () => deps.knowledgeClientFactory(ctx.instanceId).documentImportWrite({
        wikiId, teamId: gate.asset!.team_id, expectedVersion, format: format as DocumentImportFormat,
        filename, bytes: Buffer.concat(chunks, size), signal,
      }));
    } catch { return respondControlError(c, signal.aborted ? 408 : 503, signal.aborted ? 'IMPORT_CANCELLED_OR_TIMED_OUT' : 'IMPORT_TRANSPORT_FAILED'); }
    finally { signal.removeEventListener('abort', cancel); await reader.cancel().catch(() => {}); reader.releaseLock(); }
  });
}
