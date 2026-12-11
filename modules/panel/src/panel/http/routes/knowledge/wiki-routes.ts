/**
 * /api/v1/knowledge/wiki/* —— Panel Wiki 业务路由（stateless）。
 *
 * 实现冻结契约 docs/api/knowledge-panel-api.md §2.0 Wiki 最小端点集，透传
 * HttpKnowledgeClient → KS /v3/wiki/*。风格与 chat-memory.ts 一致：
 * validatePanelMetaHeaders → auth/verify(+team-member) → KS → envelope。
 *
 * 门控：
 *   - 带 team_id 的端点（list/create/raw/write）→ 要求 team 成员；
 *   - id-only 端点（get/ingest/delete/graph/page/search/raw/ls）→ 要求有效 caller，
 *     KS 按 x-tdai-service-id + team 逻辑隔离。
 */
import type { Context, Hono } from 'hono';
import { createHash } from 'node:crypto';
import { validatePanelMetaHeaders } from '../../middleware/validate-panel-headers.js';
import { respondControlError } from '../../envelope.js';
import type { PanelDeps } from '../../../panel-deps.js';
import type { WikiRawWriteFile } from '../../../kernel/ports/knowledge-client-port.js';
import { ConflictError } from '../../../domain/errors.js';
import { respondEnvelope } from '../../envelope.js';
import {
  buildCtx,
  readJson,
  str,
  strArray,
  okEnvelope,
  requireTeamMember,
  requireKnowledgeRead,
  requireWikiWritable,
  runKs,
  ensureKnowledgeAsset,
  ASSET_TYPE_WIKI,
} from './common.js';

// 上传大小限制（W9 raw/write 与 import-and-ingest 共用，避免复合端点绕过 W9 限制）
const MAX_FILE_SIZE = 512 * 1024;        // 单文件 512KB
const MAX_FILES_PER_REQUEST = 10;        // 单次最多 10 个文件
const MAX_TOTAL_SIZE = 5 * 1024 * 1024;  // 单次总大小 5MB

/** 校验一批待写文件是否满足大小限制；违规返回错误码，否则返回 null。 */
function checkFileSizes(files: WikiRawWriteFile[]): string | null {
  if (files.length > MAX_FILES_PER_REQUEST) {
    return `TOO_MANY_FILES (max ${MAX_FILES_PER_REQUEST})`;
  }
  let totalSize = 0;
  for (const f of files) {
    const size = Buffer.byteLength(f?.content ?? '', 'utf-8');
    if (size > MAX_FILE_SIZE) {
      return `FILE_TOO_LARGE (max ${MAX_FILE_SIZE} bytes, got ${size})`;
    }
    totalSize += size;
  }
  if (totalSize > MAX_TOTAL_SIZE) {
    return `TOTAL_TOO_LARGE (max ${MAX_TOTAL_SIZE} bytes, got ${totalSize})`;
  }
  return null;
}

// KP-22: generated pages have a separate, strict write contract. Wire bytes are
// bounded while streaming (Content-Length is not an authority), before JSON parse.
const MAX_PAGE_WRITE_BODY = 6 * 1024 * 1024;
const MAX_PAGE_WRITE_BATCH = 20;
const PAGE_STRUCTURAL_REFS = new Set(['index', 'schema', 'purpose']);

async function readPageWriteBody(c: Context): Promise<Record<string, unknown> | Response> {
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '') ||
      !['', 'identity'].includes(c.req.header('content-encoding') ?? '')) {
    return respondControlError(c, 415, 'JSON_BODY_REQUIRED');
  }
  const reader = c.req.raw.body?.getReader();
  if (!reader) return respondControlError(c, 400, 'INVALID_JSON_BODY');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PAGE_WRITE_BODY) {
        await reader.cancel();
        return respondControlError(c, 413, 'PAGE_WRITE_BODY_TOO_LARGE');
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return respondControlError(c, 400, 'INVALID_PAGE_WRITE_FIELDS');
    }
    return body as Record<string, unknown>;
  } catch {
    return respondControlError(c, 400, 'INVALID_JSON_BODY');
  } finally {
    reader.releaseLock();
  }
}

/** One canonical ref per target: no wiki/ prefix, optional .md suffix removed.
 * KS must additionally enforce realpath/symlink containment at the commit boundary.
 */
function canonicalPageWriteRef(value: unknown): string | null {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 512 ||
      value !== value.trim() || /[\\\\%\u0000-\u0020\u007f:?#]/u.test(value) ||
      value.startsWith('/') || value.includes('..')) return null;
  const ref = value.replace(/^wiki\//, '').replace(/\.md$/, '');
  const segments = ref.split('/');
  if (segments.some((s) => !s || s === '.' || s.startsWith('.') || s === 'media') ||
      segments[0] === 'wiki' || PAGE_STRUCTURAL_REFS.has(ref) || ref.endsWith('.md')) return null;
  return ref;
}

function isCitationObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function validCitationRange(value: Record<string, unknown>): value is Record<string, unknown> & { start: number; end: number } {
  return Number.isSafeInteger(value.start) && Number.isSafeInteger(value.end) && Number(value.start) >= 0 &&
    Number(value.end) > Number(value.start) && Number(value.end) <= 4 * 1024 * 1024;
}
function validCitationSource(value: string): boolean {
  return Buffer.byteLength(value) <= 512 && !/[\\\\%\u0000-\u0020\u007f:?#]/u.test(value) &&
    !value.startsWith('/') && !value.includes('..') && value.split('/').every(part => !!part && part !== '.' && !part.startsWith('.'));
}

export function registerKnowledgeWikiRoutes(api: Hono, deps: PanelDeps): void {
  const mw = validatePanelMetaHeaders(deps);

  // W2 list — @deprecated 面板 UI 已改用 team-assets / my-assets
  api.post('/knowledge/wiki/list', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    const opts = {
      status: str(body, 'status') ?? undefined,
      limit: typeof body.limit === 'number' ? body.limit : undefined,
      offset: typeof body.offset === 'number' ? body.offset : undefined,
    };
    return runKs(c, () => kc.wikiList(teamId, opts));
  });

  // W1 create — team 门控；KS create → 拿 wiki_id → 幂等登记 meta_asset（asset_id=wiki_id）
  api.post('/knowledge/wiki/create', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some((key) => !['team_id', 'name', 'source_url', 'source_type', 'visibility', 'user_id'].includes(key)) ||
        (body.visibility !== undefined && body.visibility !== 'private' && body.visibility !== 'team') ||
        ['team_id', 'name', 'source_url', 'source_type', 'user_id'].some((key) => body[key] !== undefined && typeof body[key] !== 'string')) {
      return respondControlError(c, 400, 'INVALID_WIKI_CREATE_FIELDS');
    }
    const visibility = body.visibility as 'private' | 'team' | undefined;
    const teamId = str(body, 'team_id');
    const name = str(body, 'name');
    const sourceUrl = str(body, 'source_url') ?? undefined;
    const sourceType = str(body, 'source_type') ?? undefined;
    // 成对校验：只给其一属前端/调用方 bug，早失败好过静默丢掉来源。
    if (!!sourceUrl !== !!sourceType) {
      return respondControlError(c, 400, 'SOURCE_TYPE_AND_URL_MUST_BE_PAIRED');
    }
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!name) return respondControlError(c, 400, 'MISSING_NAME');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    if (body.user_id !== undefined && body.user_id !== gate.userId) {
      return respondControlError(c, 403, 'SUBJECT_SELECTOR_MISMATCH');
    }
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    let detail;
    try {
      detail = await kc.wikiCreate(teamId, name, gate.userId, sourceUrl, sourceType, visibility);
    } catch (err) {
      return runKs(c, () => Promise.reject(err));
    }
    // 登记 meta_asset（权限权威）；asset_id == wiki_id（外键联查约束）
    // 创建时即注册，前端可立刻看到抽取中的 wiki；callback 回来时不再重复注册。
    const reg = await ensureKnowledgeAsset(deps, ctx, {
      assetId: detail.wiki_id,
      teamId,
      assetType: ASSET_TYPE_WIKI,
      name: detail.name,
      ownerUserId: gate.userId,
      serviceUrl: detail.service_url,
      visibility,
    });
    if (!reg.ok) return respondEnvelope(c, reg.env); // 用户重试，KS 幂等自愈
    return respondEnvelope(c, okEnvelope(c, detail));
  });

  // W4 ingest — Core write ACL + empty Wiki check; membership alone is not write permission.
  api.post('/knowledge/wiki/ingest', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    const gate = await requireWikiWritable(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    // 空 wiki 禁止 ingest：先查 raw/ls，无源文件则拒绝
    try {
      const listing = await kc.wikiRawLs(wikiId);
      if (!listing.items || listing.items.length === 0) {
        return respondControlError(c, 400, 'WIKI_EMPTY_NO_SOURCES');
      }
    } catch {
      // raw/ls 查询失败不阻塞 ingest（KS 侧也有防御）
    }
    return runKs(c, () => kc.wikiIngest(wikiId));
  });

  // W3 get — id-only（需 read 权限）；聚合 Panel 内存 ingest progress（不新增接口）
  api.post('/knowledge/wiki/get', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, async () => {
      const detail = await kc.wikiGet(wikiId);
      const status = (detail as { status?: string } | null)?.status;
      const stored =
        status === 'processing' ? deps.ingestProgressStore.get(wikiId) : null;
      return {
        ...(detail as unknown as Record<string, unknown>),
        progress: stored,
      };
    });
  });

  // W5 delete — Knowledge performs authorized logical offline; retain metadata and bytes.
  api.post('/knowledge/wiki/delete', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiIds = strArray(body, 'wiki_ids');
    if (wikiIds.length === 0) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    for (const wikiId of wikiIds) {
      const gate = await requireKnowledgeRead(deps, c, ctx, wikiId, { action: 'write' });
      if ('error' in gate) return gate.error;
    }
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, async () => {
      const result = await kc.wikiDelete(wikiIds);
      // No user-facing physical cascade, even if an older upstream omits mode flags.
      return result;
    });
  });

  // W15 graph — id-only
  api.post('/knowledge/wiki/graph', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.wikiGraph(wikiId));
  });

  // W11 page/ls — id-only
  api.post('/knowledge/wiki/page/ls', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.wikiPageLs(wikiId));
  });

  // W12 page/read — id-only
  api.post('/knowledge/wiki/page/read', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    const refs = strArray(body, 'refs');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    if (refs.length === 0) return respondControlError(c, 400, 'MISSING_REFS');
    const citationId = body.citation_id;
    const pageRevision = body.page_revision;
    if ((citationId !== undefined && (typeof citationId !== 'string' || !/^[a-f0-9]{64}$/.test(citationId) || refs.length !== 1)) ||
        (pageRevision !== undefined && (typeof pageRevision !== 'string' || !/^[a-f0-9]{64}$/.test(pageRevision) || citationId === undefined))) {
      return respondControlError(c, 400, 'INVALID_CITATION_SELECTORS');
    }
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.wikiPageRead(wikiId, refs, {
      citationId: typeof citationId === 'string' ? citationId : undefined,
      pageRevision: typeof pageRevision === 'string' ? pageRevision : undefined,
    }));
  });

  // KP-21 extractive binding only. Claims/offsets are proposals: KS independently
  // verifies immutable source bytes, complete page coverage, revision and withdrawal.
  api.post('/knowledge/wiki/page/bind', mw, async (c) => {
    const body = await readPageWriteBody(c);
    if (body instanceof Response) return body;
    if (Object.keys(body).some(key => !['wiki_id', 'ref', 'expected_revision', 'claims'].includes(key)) ||
        typeof body.wiki_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.wiki_id) ||
        typeof body.expected_revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expected_revision) ||
        !Array.isArray(body.claims) || !body.claims.length || body.claims.length > 1000) {
      return respondControlError(c, 400, 'INVALID_CITATION_BIND_FIELDS');
    }
    const ref = canonicalPageWriteRef(body.ref);
    if (!ref) return respondControlError(c, 400, 'INVALID_CITATION_REF');
    const claims: { start: number; end: number; evidence: { source: string; revision: string; start: number; end: number }[] }[] = [];
    let previousEnd = 0;
    for (const item of body.claims) {
      if (!isCitationObject(item) || Object.keys(item).some(key => !['start', 'end', 'evidence'].includes(key)) ||
          !validCitationRange(item) || item.start < previousEnd || !Array.isArray(item.evidence) ||
          item.evidence.length === 0 || item.evidence.length > 20) return respondControlError(c, 400, 'INVALID_CITATION_CLAIM');
      const evidence: { source: string; revision: string; start: number; end: number }[] = [];
      for (const proposal of item.evidence) {
        if (!isCitationObject(proposal) || Object.keys(proposal).some(key => !['source', 'revision', 'start', 'end'].includes(key)) ||
            !validCitationRange(proposal) || typeof proposal.source !== 'string' || !validCitationSource(proposal.source) ||
            typeof proposal.revision !== 'string' || !/^[a-f0-9]{64}$/.test(proposal.revision)) {
          return respondControlError(c, 400, 'INVALID_CITATION_EVIDENCE');
        }
        evidence.push({ source: proposal.source, revision: proposal.revision, start: proposal.start, end: proposal.end });
      }
      claims.push({ start: item.start, end: item.end, evidence }); previousEnd = item.end;
    }
    const ctx = buildCtx(c);
    const gate = await requireWikiWritable(deps, c, ctx, body.wiki_id);
    if ('error' in gate) return gate.error;
    if (!gate.asset || gate.asset.asset_id !== body.wiki_id || gate.asset.asset_type !== ASSET_TYPE_WIKI ||
        !gate.asset.team_id) return respondControlError(c, 403, 'KNOWLEDGE_ASSET_SCOPE_MISMATCH');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    const wikiId = body.wiki_id, expectedRevision = body.expected_revision;
    return runKs(c, () => kc.wikiPageBind(wikiId, ref, expectedRevision, claims));
  });

  api.post('/knowledge/wiki/edit/read', mw, async (c) => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !['wiki_id', 'kind', 'ref'].includes(key)) ||
        typeof body.wiki_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.wiki_id) ||
        !['page', 'raw'].includes(String(body.kind)) || typeof body.ref !== 'string' || !validCitationSource(body.ref) ||
        (body.kind === 'raw' && body.ref.startsWith('raw/'))) return respondControlError(c, 400, 'INVALID_EDIT_READ_FIELDS');
    const ctx = buildCtx(c), wikiId = body.wiki_id, kind = body.kind as 'page' | 'raw', ref = body.ref;
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    if (!gate.asset || gate.asset.asset_id !== wikiId || gate.asset.asset_type !== ASSET_TYPE_WIKI) return respondControlError(c, 404, 'KNOWLEDGE_NOT_FOUND');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, async () => {
      const result = await kc.wikiEditRead(wikiId, kind, ref);
      if (result.wiki_id !== wikiId || result.kind !== kind || typeof result.ref !== 'string' || typeof result.content !== 'string' ||
          !Number.isSafeInteger(result.expected_version) || result.expected_version < 0 ||
          !Number.isSafeInteger(result.expected_asset_version) || result.expected_asset_version < 1 ||
          result.content_sha256 !== createHash('sha256').update(result.content, 'utf8').digest('hex')) throw new Error('INVALID_EDIT_BASELINE');
      return result;
    });
  });

  api.post('/knowledge/wiki/edit/recover', mw, async (c) => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !['wiki_id', 'operation_id'].includes(key)) || typeof body.wiki_id !== 'string' ||
        typeof body.operation_id !== 'string' || !/^[A-Za-z0-9._:-]{8,200}$/.test(body.operation_id)) return respondControlError(c, 400, 'INVALID_EDIT_RECOVER_FIELDS');
    const ctx = buildCtx(c);
    const gate = await requireWikiWritable(deps, c, ctx, body.wiki_id);
    if ('error' in gate) return gate.error;
    if (gate.asset?.asset_type !== ASSET_TYPE_WIKI || gate.asset.owner_user_id !== gate.userId) return respondControlError(c, 403, 'ASSET_OWNER_REQUIRED');
    return runKs(c, () => deps.knowledgeClientFactory(ctx.instanceId).wikiEditRecover(body.wiki_id as string, body.operation_id as string));
  });

  // W13 page/write — ordinary edits only; never approve, publish, or change scope.
  // Both comparisons below are early failures, NOT CAS. KS must atomically reserve
  // the native generation + Core asset version and return an indexed revision.
  api.post('/knowledge/wiki/page/write', mw, async (c) => {
    const body = await readPageWriteBody(c);
    if (body instanceof Response) return body;
    if (Object.keys(body).some((key) => !['wiki_id', 'pages', 'expected_version', 'expected_asset_version'].includes(key)) ||
        typeof body.wiki_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.wiki_id) ||
        !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0 ||
        !Number.isSafeInteger(body.expected_asset_version) || Number(body.expected_asset_version) < 1 ||
        !Array.isArray(body.pages) || body.pages.length === 0) {
      return respondControlError(c, 400, 'INVALID_PAGE_WRITE_FIELDS');
    }
    if (body.pages.length > MAX_PAGE_WRITE_BATCH) return respondControlError(c, 413, 'TOO_MANY_PAGES');
    const pages: { ref: string; content: string }[] = [];
    const refs = new Set<string>();
    let totalSize = 0;
    for (const item of body.pages) {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          Object.keys(item).some((key) => !['ref', 'content'].includes(key)) || typeof item.content !== 'string') {
        return respondControlError(c, 400, 'INVALID_PAGE_ITEM');
      }
      const ref = canonicalPageWriteRef(item.ref);
      if (!ref || refs.has(ref)) return respondControlError(c, 400, 'INVALID_OR_DUPLICATE_PAGE_REF');
      refs.add(ref);
      const size = Buffer.byteLength(item.content, 'utf8');
      if (size > MAX_FILE_SIZE) return respondControlError(c, 413, 'PAGE_TOO_LARGE');
      totalSize += size;
      if (totalSize > MAX_TOTAL_SIZE) return respondControlError(c, 413, 'PAGES_TOTAL_TOO_LARGE');
      pages.push({ ref, content: item.content });
    }
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(c.req.header('x-tdai-operation-id') ?? '')) return respondControlError(c, 400, 'STABLE_OPERATION_ID_REQUIRED');
    const wikiId = body.wiki_id;
    const ctx = buildCtx(c);
    const gate = await requireWikiWritable(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const asset = gate.asset as (typeof gate.asset & { version?: number });
    if (!asset || asset.asset_id !== wikiId || asset.asset_type !== ASSET_TYPE_WIKI || !asset.team_id) {
      return respondControlError(c, 403, 'KNOWLEDGE_ASSET_SCOPE_MISMATCH');
    }
    // Core's governed edit semantics are owner-only draft/rejected. Write ACL by
    // itself also permits reviewers and must not become permission to edit bytes.
    if (asset.owner_user_id !== gate.userId) return respondControlError(c, 403, 'ASSET_OWNER_REQUIRED');
    if (!['draft', 'rejected'].includes(asset.status)) return respondControlError(c, 409, 'ASSET_STATE_NOT_EDITABLE');
    if (asset.version !== body.expected_asset_version) return respondControlError(c, 409, 'ASSET_VERSION_CONFLICT');
    const expectedVersion = Number(body.expected_version);
    const expectedAssetVersion = Number(body.expected_asset_version);
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, async () => {
      const native = await kc.wikiGet(wikiId);
      if (native.wiki_id !== wikiId || native.team_id !== asset.team_id || native.owner_user_id !== asset.owner_user_id) {
        return Promise.reject(new Error('KNOWLEDGE_NATIVE_SCOPE_MISMATCH'));
      }
      if (native.status === 'pending' || native.status === 'processing') {
        return Promise.reject(new ConflictError('WIKI_BUSY'));
      }
      if (Number(native.version) !== expectedVersion) {
        return Promise.reject(new ConflictError('WIKI_VERSION_CONFLICT'));
      }
      // No blind legacy call. This signature is intentionally typechecked against
      // the coordinated port/client CAS contract; do not cast away a missing arg.
      const result = await kc.wikiPageWrite(asset.team_id, wikiId, pages, gate.userId, { expectedVersion, expectedAssetVersion });
      // A legacy {items}-only 2xx is not evidence of CAS/revision/index success.
      // Never turn an incomplete upstream receipt into a successful Panel edit.
      if (result.wiki_id !== wikiId || result.version !== expectedVersion + 1 ||
          !Number.isSafeInteger(result.asset_version) || result.asset_version !== expectedAssetVersion + 1 ||
          typeof result.revision_id !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision_id) || result.index_state !== 'synced' ||
          !Array.isArray(result.items) || result.items.length !== pages.length ||
          result.items.some((item, i) => item.ref !== pages[i]?.ref)) {
        throw new Error('INVALID_PAGE_WRITE_RECEIPT');
      }
      return result;
    });
  });

  // W14 page/rm — id-only + write 权限；KS 需要 team_id，来自 meta_asset.team_id
  api.post('/knowledge/wiki/page/rm', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    const refs = strArray(body, 'refs');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    if (refs.length === 0) return respondControlError(c, 400, 'MISSING_REFS');
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId, { action: 'write' });
    if ('error' in gate) return gate.error;
    const teamId = gate.asset?.team_id;
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.wikiPageRm(teamId, wikiId, refs, gate.userId));
  });

  // W16 search — id-only
  api.post('/knowledge/wiki/search', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    const query = str(body, 'query');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    if (!query) return respondControlError(c, 400, 'MISSING_QUERY');
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const limit = typeof body.limit === 'number' ? body.limit : undefined;
    // Graph-expansion params are part of the public contract; validate them here
    // so the BFF neither silently drops them nor forwards a malformed value.
    const graph: { hop?: number; decay?: number; minScore?: number } = {};
    if (body.hop !== undefined) {
      if (typeof body.hop !== 'number' || !Number.isInteger(body.hop) || body.hop < 0 || body.hop > 5) {
        return respondControlError(c, 400, 'INVALID_HOP');
      }
      graph.hop = body.hop;
    }
    if (body.decay !== undefined) {
      if (typeof body.decay !== 'number' || body.decay < 0 || body.decay > 1 || Number.isNaN(body.decay)) {
        return respondControlError(c, 400, 'INVALID_DECAY');
      }
      graph.decay = body.decay;
    }
    if (body.minScore !== undefined) {
      if (typeof body.minScore !== 'number' || body.minScore < 0 || Number.isNaN(body.minScore)) {
        return respondControlError(c, 400, 'INVALID_MIN_SCORE');
      }
      graph.minScore = body.minScore;
    }
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.wikiSearch(wikiId, query, limit, Object.keys(graph).length > 0 ? graph : undefined));
  });

  // W7 raw/ls — id-only
  api.post('/knowledge/wiki/raw/ls', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.wikiRawLs(wikiId));
  });

  // W8 raw/read — id-only
  api.post('/knowledge/wiki/raw/read', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    const filenames = Array.isArray(body.filenames) ? (body.filenames as string[]) : [];
    if (filenames.length === 0) return respondControlError(c, 400, 'MISSING_FILENAMES');
    const gate = await requireKnowledgeRead(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.wikiRawRead(wikiId, filenames));
  });

  // W10 raw/rm — Core write ACL; team_id comes from the authoritative asset.
  api.post('/knowledge/wiki/raw/rm', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    const filenames = Array.isArray(body.filenames) ? (body.filenames as string[]) : [];
    if (filenames.length === 0) return respondControlError(c, 400, 'MISSING_FILENAMES');
    const gate = await requireWikiWritable(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const teamId = gate.asset?.team_id;
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.wikiRawRm(teamId, wikiId, filenames, gate.userId));
  });

  api.post('/knowledge/wiki/raw/import', mw, async (c) => {
    const body = await readPageWriteBody(c);
    if (body instanceof Response) return body;
    if (Object.keys(body).some(key => !['wiki_id', 'team_id', 'files'].includes(key)) || typeof body.wiki_id !== 'string' || typeof body.team_id !== 'string' ||
        !Array.isArray(body.files) || !body.files.length) return respondControlError(c, 400, 'INVALID_RAW_IMPORT_FIELDS');
    const files = body.files as WikiRawWriteFile[];
    if (files.some(file => !file || typeof file.filename !== 'string' || !validCitationSource(file.filename) || file.filename.startsWith('raw/') || typeof file.content !== 'string')) return respondControlError(c, 400, 'INVALID_FILE_ITEM');
    const sizeErr = checkFileSizes(files);
    if (sizeErr) return respondControlError(c, 413, sizeErr);
    const ctx = buildCtx(c), gate = await requireWikiWritable(deps, c, ctx, body.wiki_id);
    if ('error' in gate) return gate.error;
    if (!gate.asset || gate.asset.asset_id !== body.wiki_id || gate.asset.asset_type !== ASSET_TYPE_WIKI || gate.asset.team_id !== body.team_id) return respondControlError(c, 404, 'KNOWLEDGE_NOT_FOUND');
    if (gate.asset.owner_user_id !== gate.userId) return respondControlError(c, 403, 'ASSET_OWNER_REQUIRED');
    if (!['draft', 'rejected'].includes(gate.asset.status)) return respondControlError(c, 409, 'ASSET_STATE_NOT_EDITABLE');
    return runKs(c, () => deps.knowledgeClientFactory(ctx.instanceId).wikiRawImport(gate.asset!.team_id, body.wiki_id as string, files, gate.userId));
  });

  // Ordinary raw edits always require both baseline versions; imports are separate.
  api.post('/knowledge/wiki/raw/write', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readPageWriteBody(c);
    if (body instanceof Response) return body;
    if (Object.keys(body).some(key => !['team_id', 'wiki_id', 'files', 'expected_version', 'expected_asset_version'].includes(key)) ||
        typeof body.wiki_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.wiki_id) ||
        typeof body.team_id !== 'string' || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0 ||
        !Number.isSafeInteger(body.expected_asset_version) || Number(body.expected_asset_version) < 1 ||
        !Array.isArray(body.files) || !body.files.length) return respondControlError(c, 400, 'INVALID_RAW_WRITE_FIELDS');
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(c.req.header('x-tdai-operation-id') ?? '')) return respondControlError(c, 400, 'STABLE_OPERATION_ID_REQUIRED');
    const files = body.files as WikiRawWriteFile[];
    const names = new Set<string>();
    for (const file of files) {
      if (!file || Object.keys(file).some(key => !['filename', 'content'].includes(key)) || typeof file.filename !== 'string' ||
          !validCitationSource(file.filename) || file.filename.startsWith('raw/') || typeof file.content !== 'string' || names.has(file.filename)) {
        return respondControlError(c, 400, 'INVALID_FILE_ITEM');
      }
      names.add(file.filename);
    }
    const sizeErr = checkFileSizes(files);
    if (sizeErr) return respondControlError(c, 413, sizeErr);
    const wikiId = body.wiki_id;
    const gate = await requireWikiWritable(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    const asset = gate.asset as (typeof gate.asset & { version?: number });
    if (!asset || asset.asset_id !== wikiId || asset.asset_type !== ASSET_TYPE_WIKI || asset.team_id !== body.team_id) return respondControlError(c, 404, 'KNOWLEDGE_NOT_FOUND');
    if (asset.owner_user_id !== gate.userId) return respondControlError(c, 403, 'ASSET_OWNER_REQUIRED');
    if (!['draft', 'rejected'].includes(asset.status)) return respondControlError(c, 409, 'ASSET_STATE_NOT_EDITABLE');
    if (asset.version !== body.expected_asset_version) return respondControlError(c, 409, 'ASSET_VERSION_CONFLICT');
    const expectedVersion = Number(body.expected_version), expectedAssetVersion = Number(body.expected_asset_version);
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, async () => {
      const native = await kc.wikiGet(wikiId);
      if (native.wiki_id !== wikiId || native.team_id !== asset.team_id || native.owner_user_id !== asset.owner_user_id) throw new Error('KNOWLEDGE_NATIVE_SCOPE_MISMATCH');
      if (native.status === 'pending' || native.status === 'processing') throw new ConflictError('WIKI_BUSY');
      if (Number(native.version) !== expectedVersion) throw new ConflictError('WIKI_VERSION_CONFLICT');
      const result = await kc.wikiRawWrite(asset.team_id, wikiId, files, gate.userId, { expectedVersion, expectedAssetVersion });
      if (result.wiki_id !== wikiId || result.version !== expectedVersion + 1 || result.asset_version !== expectedAssetVersion + 1 ||
          !/^[a-f0-9]{64}$/.test(result.revision_id) || result.index_state !== 'synced' || !Array.isArray(result.items) ||
          result.items.length !== files.length || result.items.some((item, i) => item.filename !== files[i]?.filename || !Number.isSafeInteger(item.size) || item.size < 0)) throw new Error('INVALID_RAW_WRITE_RECEIPT');
      return result;
    });
  });

  // W17 import-and-ingest — 设计 2026-09-21：详情页「添加」+「Ingest」合并后的单一入口。
  //
  // 一次调用完成：写 raw（可选）→ 触发 ingest（onBusy:'replace'，KS 侧原子完成
  // "取消旧任务 + 排队新任务"）。Panel 不做独立 cancel 步骤，也不做有限重试。
  //
  // mode 与 Modal 三 tab 一一对应：
  //   files | markdown → wikiRawWrite；external → wikiSourceImport；reingest → 跳过写 raw。
  api.post('/knowledge/wiki/import-and-ingest', mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const wikiId = str(body, 'wiki_id');
    const mode = str(body, 'mode');
    if (!wikiId) return respondControlError(c, 400, 'MISSING_WIKI_ID');
    if (!mode || !['files', 'markdown', 'external', 'reingest'].includes(mode)) {
      return respondControlError(c, 400, 'INVALID_MODE');
    }
    // Content import/ingest requires Core write ACL, not merely team membership.
    const gate = await requireWikiWritable(deps, c, ctx, wikiId);
    if ('error' in gate) return gate.error;
    // 候选资产只读：导入/二次 ingest 不得成为绕过 page/write candidate 约束的入口。
    if (gate.asset?.owner_user_id !== gate.userId) return respondControlError(c, 403, 'ASSET_OWNER_REQUIRED');
    if (!gate.asset || !['draft', 'rejected'].includes(gate.asset.status)) {
      return respondControlError(c, 409, 'ASSET_STATE_NOT_EDITABLE');
    }
    // teamId 来自 meta_asset（与 page/rm、raw/rm 同款写法），不信任 body。
    const teamId = gate.asset?.team_id;
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);

    const startedAt = Date.now();
    let rawPersisted = false;
    let writeMs = 0;
    let yieldMs = 0;

    try {
      // ⓪ 无等待让位：KS 的 rawWrite/rawWriteMany 已放行 processing 状态写入
      //    （设计 2026-09-21「新导入覆盖旧导入」），因此此处不再轮询等待
      //    旧任务归位。旧任务的取消由后续 ingest(onBusy:'replace') 完成。
      // ① 写 raw（reingest 模式跳过）
      // ① 写 raw（reingest 模式跳过）
      if (mode === 'files' || mode === 'markdown') {
        const files = Array.isArray(body.files)
          ? (body.files as WikiRawWriteFile[])
          : Array.isArray(body.markdown)
            ? (body.markdown as WikiRawWriteFile[])
            : [];
        if (files.length === 0) return respondControlError(c, 400, 'MISSING_FILES');
        // 字段校验：KS 要求 { filename, content }，缺 filename 会在 KS 侧报
        // "filename is required for each file"。在 Panel 层提前拦下并给出明确错误，
        // 避免这类契约不匹配静默穿透到 KS。
        const badFile = files.find(
          (f) => !f || typeof f.filename !== 'string' || f.filename.trim() === '' || typeof f.content !== 'string',
        );
        if (badFile) return respondControlError(c, 400, 'INVALID_FILE_ITEM');
        const sizeErr = checkFileSizes(files);
        if (sizeErr) return respondControlError(c, 413, sizeErr);

        const w0 = Date.now();
        await kc.wikiRawImport(teamId, wikiId, files, gate.userId);
        writeMs = Date.now() - w0;
        rawPersisted = true;
      } else if (mode === 'external') {
        const sourceUrl = str(body, 'source_url');
        const providerId = str(body, 'provider_id');
        if (!sourceUrl) return respondControlError(c, 400, 'MISSING_SOURCE_URL');
        if (!providerId) return respondControlError(c, 400, 'MISSING_PROVIDER_ID');
        const pageIds = Array.isArray(body.page_ids)
          ? (body.page_ids as unknown[]).filter((x): x is string => typeof x === 'string')
          : undefined;

        const w0 = Date.now();
        await kc.wikiSourceImport({
          wikiId,
          sourceUrl,
          providerId,
          pageIds,
          actor: { teamId, userId: gate.userId },
        });
        writeMs = Date.now() - w0;
        rawPersisted = true;
      }

      // ② 触发 ingest：onBusy='replace' 让 KS 原子完成"取消旧任务 + 排队新任务"
      const i0 = Date.now();
      const task = await kc.wikiIngest(wikiId, { onBusy: 'replace' });
      const ingestMs = Date.now() - i0;

      deps.logger.info('[wiki.import_and_ingest] ok', {
        wiki_id: wikiId,
        mode,
        write_ms: writeMs,
        ingest_ms: ingestMs,
        total_ms: Date.now() - startedAt,
        is_replace: task.queued === true,
        yield_ms: yieldMs,
        raw_persisted: rawPersisted,
      });

      return respondEnvelope(
        c,
        okEnvelope(c, {
          ok: true,
          wiki_id: wikiId,
          ingest_task_id: task.wiki_id,
          status: task.status,
          queued: task.queued === true,
        }),
      );
    } catch (err) {
      const failedAt = rawPersisted ? 'ingest' : 'write';
      const message = err instanceof Error ? err.message : String(err);
      deps.logger.error('[wiki.import_and_ingest] failed', {
        wiki_id: wikiId,
        mode,
        write_ms: writeMs,
        yield_ms: yieldMs,
        total_ms: Date.now() - startedAt,
        failed_at: failedAt,
        raw_persisted: rawPersisted,
        error: message,
      });
      return respondEnvelope(
        c,
        okEnvelope(c, {
          ok: false,
          wiki_id: wikiId,
          failed_at: failedAt,
          error_code: 'IMPORT_AND_INGEST_FAILED',
          error_message: message,
          raw_persisted: rawPersisted,
        }),
      );
    }
  });
}
