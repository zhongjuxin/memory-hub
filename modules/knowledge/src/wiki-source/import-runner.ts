/**
 * wiki 导入执行器 —— 拉取远端文档 → 写盘（不触发 ingest）。
 *
 * 文档 §3.1 第 ⑤ 步规约：
 *   - 分批拉取：每批 20 个（fetchPages 批量优先，不支持则逐个降级）
 *   - 落盘文件名 `<标题>.md`：可读优先；标题重复/为空时去重或回退外部 id（见 buildFilename）
 *   - 分批写盘：≤10 文件 / ≤5MB（受 wikiService.rawWriteMany 约束）
 *   - 文档间延迟：WIKI_IMPORT_PAGE_DELAY_MS（默认 200ms，防外部 API 限流）
 */

import type { WikiSourceRegistry } from "./registry.js";
import type { RemotePageContent, SourceContext, WikiSourceProvider } from "./types.js";
import type { RawWriteManyItem, WriteOutcome } from "../store/wiki-service.js";

/**
 * 落盘的 wiki 服务最小接口（便于测试替身）。
 *
 * 真实实现 WikiService.rawWriteMany 返回 WriteOutcome<RawWriteManyItem[]>：
 *   - 成功 → 写入项数组（长度即写入文件数）
 *   - wiki 不存在 → null
 *   - 正在处理中 → "processing"
 */
/**
 * 复用真实 WriteOutcome，避免本地枚举遗漏失败态
 * （真实定义含 null / "processing" / "invalid_path" / "forbidden_path" / "too_large"）。
 */
export type RawWriteOutcome = WriteOutcome<RawWriteManyItem[]>;

export interface WikiServiceLike {
  rawWriteMany(
    serviceId: string,
    teamId: string,
    wikiId: string,
    files: Array<{ filename: string; content: string }>,
  ): RawWriteOutcome | Promise<RawWriteOutcome>;

  /**
   * 稳定文件名映射（可选）。由 WikiService 实现：把 externalId → filename
   * 持久化到 wiki 目录，使**跨轮导入**复用同一文件名。
   *
   * 为什么需要：落盘文件名取自标题，而标题会变。定时同步每轮全量重拉、
   * usedNames 去重只在单轮内有效，远端改名会导致：
   *   新标题 → 新建文件；另一篇仍用旧标题 → 复用旧名并覆盖 → 内容串档 + 残留。
   *
   * 未实现（测试替身/旧实现）→ 退化为按标题生成的旧行为。
   */
  readImportNameMap?(
    serviceId: string,
    teamId: string,
    wikiId: string,
    providerId: string,
  ): Record<string, string>;
  writeImportNameMap?(
    serviceId: string,
    teamId: string,
    wikiId: string,
    providerId: string,
    map: Record<string, string>,
  ): void;
}

const BATCH_SIZE = 20;
const WRITE_BATCH_FILES = 10;
const WRITE_BATCH_BYTES = 5 * 1024 * 1024;

// ============================
// KP-23: local per-provider import quota
//
// F0-FUNCTION-MATRIX.md L889: "Approved provider preserves lineage, quotas and
// source authorization" — lineage and source authorization were proven by
// existing evidence; quota propagation was not asserted. This runner had
// batch-level write limits (WRITE_BATCH_FILES / WRITE_BATCH_BYTES below) but
// NO per-import quota on page count or total bytes.
//
// Boundary (declared): this enforces the LOCAL import quota only. Upstream /
// provider-side quotas (iWiki API rate limits, upstream document caps,
// licensing) belong to the real upstream provider (F3 connector boundary);
// this module does not report consumption upstream and does not model
// provider-side limits.
//
// Precedence (deterministic, highest first):
//   1. per-provider env:  WIKI_IMPORT_QUOTA_<PROVIDER>_MAX_PAGES
//                         WIKI_IMPORT_QUOTA_<PROVIDER>_MAX_TOTAL_BYTES
//   2. global env:        WIKI_IMPORT_QUOTA_MAX_PAGES
//                         WIKI_IMPORT_QUOTA_MAX_TOTAL_BYTES
//   3. defaults:          DEFAULT_IMPORT_QUOTA
// A value <= 0 at any level DISABLES that dimension; invalid values are
// ignored (fall through to the next level). Provider ids are sanitized to
// [A-Z0-9_] before interpolation, so an id can never inject an env key.
// ============================

export interface ImportQuota {
  /** Max pages per import round. 0 = unlimited. */
  maxPages: number;
  /** Max total UTF-8 bytes written per import round. 0 = unlimited. */
  maxTotalBytes: number;
}

export const DEFAULT_IMPORT_QUOTA: Readonly<ImportQuota> = Object.freeze({
  maxPages: 1000,
  maxTotalBytes: 64 * 1024 * 1024,
});

export function sanitizeProviderEnvSegment(providerId: string): string {
  return providerId.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

function parseQuotaLimit(raw: string | undefined): number | "invalid" | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return "invalid";
  return Math.floor(n);
}

function resolveQuotaDimension(
  providerSeg: string,
  suffix: string,
  fallback: number,
  env: Record<string, string | undefined>,
): number {
  const levels = [
    env[`WIKI_IMPORT_QUOTA_${providerSeg}_${suffix}`],
    env[`WIKI_IMPORT_QUOTA_${suffix}`],
  ];
  for (const raw of levels) {
    const parsed = parseQuotaLimit(raw);
    if (parsed === "invalid" || parsed === undefined) continue;
    return Math.max(0, parsed); // <= 0 disables the dimension
  }
  return fallback;
}

/** Resolve the effective quota for a provider from env (defaults to process.env). */
export function resolveImportQuota(
  providerId: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): ImportQuota {
  const seg = sanitizeProviderEnvSegment(providerId);
  return {
    maxPages: resolveQuotaDimension(seg, "MAX_PAGES", DEFAULT_IMPORT_QUOTA.maxPages, env),
    maxTotalBytes: resolveQuotaDimension(seg, "MAX_TOTAL_BYTES", DEFAULT_IMPORT_QUOTA.maxTotalBytes, env),
  };
}

/** Clamp the requested target list to the page-count quota. Order-preserving (list order = provider rank order). */
export function clampTargetsToQuota<T>(
  targets: T[],
  maxPages: number,
): { selected: T[]; skipped: number } {
  if (maxPages <= 0 || targets.length <= maxPages) return { selected: targets, skipped: 0 };
  return { selected: targets.slice(0, maxPages), skipped: targets.length - maxPages };
}

/**
 * Plan which files may be written within the remaining byte budget.
 * Deterministic stop at the first non-fitting file: it and every file after it
 * are skipped — document content is never truncated (lineage preservation).
 */
export function planFilesWithinByteBudget(
  files: Array<{ filename: string; content: string }>,
  remainingBytes: number,
): { writable: Array<{ filename: string; content: string }>; skippedByBytes: number; plannedBytes: number } {
  if (remainingBytes === Number.POSITIVE_INFINITY) {
    return {
      writable: files,
      skippedByBytes: 0,
      plannedBytes: files.reduce((s, f) => s + Buffer.byteLength(f.content, "utf-8"), 0),
    };
  }
  if (remainingBytes <= 0) {
    return { writable: [], skippedByBytes: files.length, plannedBytes: 0 };
  }
  const writable: Array<{ filename: string; content: string }> = [];
  let plannedBytes = 0;
  for (const f of files) {
    const size = Buffer.byteLength(f.content, "utf-8");
    if (plannedBytes + size > remainingBytes) {
      return { writable, skippedByBytes: files.length - writable.length, plannedBytes };
    }
    writable.push(f);
    plannedBytes += size;
  }
  return { writable, skippedByBytes: 0, plannedBytes };
}


function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function delay(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

export interface ImportParams {
  registry: WikiSourceRegistry;
  wikiService: WikiServiceLike;
  providerId: string;
  secret: string;
  username?: string;
  serviceId: string;
  teamId: string;
  wikiId: string;
  sourceUrl: string;
  /** 指定导入的页；省略 → 全部非目录节点。 */
  pageIds?: string[];
  /** Optional for interactive imports; mandatory at the scheduled importer boundary. */
  assertAuthorized?: () => Promise<void>;
  /** Durable marker before the first actual provider request; never called for local-only failures. */
  onDispatch?: () => void;
  /**
   * KP-23: local per-provider import quota. Defaults to
   * resolveImportQuota(providerId) (env-overridable, default-on).
   */
  quota?: ImportQuota;
}

export interface ImportResult {
  imported: number;
  skippedDirs: number;
  failed: Array<{ id: string; error: string }>;
  warnings: string[];
  /**
   * KP-23 quota accounting. Pages count against quota only when actually
   * imported (successfully written); failed fetches and skipped write batches
   * never consume quota.
   */
  quota: ImportQuotaAccounting;
}

export interface ImportQuotaAccounting {
  maxPages: number;
  maxTotalBytes: number;
  pagesRequested: number;
  pagesImported: number;
  bytesImported: number;
  pagesSkippedByQuota: number;
  quotaEnforced: boolean;
}

export async function runImport(p: ImportParams): Promise<ImportResult> {
  const { provider, ctx } = p.registry.contextFor(p.providerId, p.secret, p.username);
  if (p.assertAuthorized) ctx.assertAuthorized = p.assertAuthorized;
  let dispatched = false;
  const markDispatch = () => { if (!dispatched) { dispatched = true; p.onDispatch?.(); } };
  await p.assertAuthorized?.();
  markDispatch();
  const root = await provider.resolveRoot(ctx, p.sourceUrl);
  await p.assertAuthorized?.();
  const all = await provider.listPages(ctx, root);
  await p.assertAuthorized?.();

  // 目录节点不可下载
  let targets = p.pageIds?.length
    ? all.filter((n) => !n.isDir && p.pageIds!.includes(n.externalId))
    : all.filter((n) => !n.isDir);
  const skippedDirs = all.length - targets.length;

  // KP-23: resolve the per-provider local import quota (env-overridable,
  // default-on — see the quota section above). Provider-side (upstream) quotas
  // are out of scope here: they belong to the real upstream provider (F3
  // boundary).
  const quota = p.quota ?? resolveImportQuota(p.providerId);
  const pagesRequested = targets.length;
  let pagesSkippedByQuota = 0;
  const warnings: string[] = [];
  // Page-count quota: deterministic clamp keeping provider list order.
  const pageClamp = clampTargetsToQuota(targets, quota.maxPages);
  if (pageClamp.skipped > 0) {
    pagesSkippedByQuota += pageClamp.skipped;
    warnings.push(
      `import quota: page count limited to ${quota.maxPages}, ${pageClamp.skipped} pages skipped (provider '${p.providerId}')`,
    );
  }
  targets = pageClamp.selected;
  let bytesImported = 0;
  // Set when a byte-budget plan had to skip documents. Once the remaining
  // budget cannot fit a document, later batches must not be fetched at all.
  let byteBudgetExhausted = false;

  const pageDelayMs = Number(process.env.WIKI_IMPORT_PAGE_DELAY_MS ?? 200) || 0;

  const failed: Array<{ id: string; error: string }> = [];
  let imported = 0;
  // 整轮导入内保持，避免不同批次产出同名文件互相覆盖
  const usedNames = new Set<string>();
  // 列表阶段（listPages）的标题是可靠的，而 fetchPage 拿到的内容常无 title
  // （不少平台的内容接口只回正文、不带标题），故落盘优先用这里的标题兜底。
  const titleById = new Map(targets.map((t) => [t.externalId, t.title]));

  // ── 稳定文件名：externalId → filename（跨轮复用）──
  // 标题会变，不能当身份；已导入过的文档一律复用历史文件名。
  const canUseMap =
    typeof p.wikiService.readImportNameMap === "function" &&
    typeof p.wikiService.writeImportNameMap === "function";
  const nameByExternalId: Record<string, string> | null = canUseMap
    ? p.wikiService.readImportNameMap!(p.serviceId, p.teamId, p.wikiId, p.providerId)
    : null;
  if (nameByExternalId) {
    // 历史文件名先占座：防止新文档生成同名文件，顶掉旧文档的位置
    for (const fn of Object.values(nameByExternalId)) {
      if (fn) usedNames.add(fn);
    }
  }

  let processedTargets = 0;
  for (const batch of chunk(targets, BATCH_SIZE)) {
    // KP-23: byte quota exhausted — stop before fetching further batches so
    // in-flight provider work is not started for pages that cannot be stored.
    if (quota.maxTotalBytes > 0 && (byteBudgetExhausted || bytesImported >= quota.maxTotalBytes)) {
      const remaining = targets.length - processedTargets;
      pagesSkippedByQuota += remaining;
      warnings.push(
        `import quota: total bytes limit ${quota.maxTotalBytes} reached, ${remaining} pages skipped (provider '${p.providerId}')`,
      );
      break;
    }
    processedTargets += batch.length;
    const ids = batch.map((t) => t.externalId);

    let contents: RemotePageContent[];
    if (provider.fetchPages) {
      try {
        await p.assertAuthorized?.();
        contents = await provider.fetchPages(ctx, ids);
        await p.assertAuthorized?.();
      } catch (err) {
        // 批量失败 → 降级逐个
        warnings.push(
          `batch fetch failed, falling back to per-page: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        contents = await fetchOneByOne(provider, ctx, ids, failed, pageDelayMs);
      }
    } else {
      contents = await fetchOneByOne(provider, ctx, ids, failed, pageDelayMs);
    }

    for (const c of contents) {
      if (c.fidelity === "lossy") warnings.push(`${c.externalId}: content lossy`);
    }

    // 落盘：文件名用标题（可读），外部 id 仅用于重名兜底
    const files = contents
      .filter((c) => c.markdown)
      .map((c) => {
        // c.title 可能为空（provider 只回正文），用列表阶段标题兜底
        const title = c.title || titleById.get(c.externalId);
        // 已导入过 → 复用历史文件名：远端改名也不串档、不新建垃圾文件
        const known = nameByExternalId?.[c.externalId];
        const filename = known || buildFilename(title, c.externalId, usedNames);
        if (nameByExternalId) nameByExternalId[c.externalId] = filename;
        return { filename, content: c.markdown };
      });

    // KP-23: byte quota — plan writable files against the remaining budget.
    // Deterministic stop at the first non-fitting file; document content is
    // never truncated (lineage preservation), it is skipped and counted.
    const remainingBytes = quota.maxTotalBytes > 0 ? quota.maxTotalBytes - bytesImported : Number.POSITIVE_INFINITY;
    const bytePlan = planFilesWithinByteBudget(files, remainingBytes);
    if (bytePlan.skippedByBytes > 0) {
      byteBudgetExhausted = true;
      pagesSkippedByQuota += bytePlan.skippedByBytes;
      warnings.push(
        `import quota: total bytes limit ${quota.maxTotalBytes} reached, ${bytePlan.skippedByBytes} pages skipped (provider '${p.providerId}')`,
      );
    }

    for (const writeBatch of packByLimit(bytePlan.writable, WRITE_BATCH_FILES, WRITE_BATCH_BYTES)) {
      await p.assertAuthorized?.();
      const res = await p.wikiService.rawWriteMany(
        p.serviceId,
        p.teamId,
        p.wikiId,
        writeBatch,
      );
      // WriteOutcome：数组=成功；其余为失败态（null / processing / invalid_path / forbidden_path / too_large）
      if (!Array.isArray(res)) {
        if (res === "processing") {
          warnings.push(`wiki ${p.wikiId} is processing, batch skipped`);
          continue;
        }
        throw new Error(`rawWriteMany failed for wiki ${p.wikiId}: ${String(res)}`);
      }
      imported += res.length;
      // KP-23 partial-failure accounting: charge quota only for pages that
      // were actually written this call.
      for (const f of writeBatch.slice(0, res.length)) {
        bytesImported += Buffer.byteLength(f.content, "utf-8");
      }
    }
  }

  // 映射落盘：文件已写完，保存失败不阻断本轮结果（只影响下一轮复用）
  if (canUseMap && nameByExternalId) {
    await p.assertAuthorized?.();
    p.wikiService.writeImportNameMap!(
      p.serviceId,
      p.teamId,
      p.wikiId,
      p.providerId,
      nameByExternalId,
    );
  }

  return {
    imported,
    skippedDirs,
    failed,
    warnings,
    quota: {
      maxPages: quota.maxPages,
      maxTotalBytes: quota.maxTotalBytes,
      pagesRequested,
      pagesImported: imported,
      bytesImported,
      pagesSkippedByQuota,
      quotaEnforced: quota.maxPages > 0 || quota.maxTotalBytes > 0,
    },
  };
}

async function fetchOneByOne(
  provider: WikiSourceProvider,
  ctx: SourceContext,
  ids: string[],
  failed: Array<{ id: string; error: string }>,
  delayMs: number,
): Promise<RemotePageContent[]> {
  const out: RemotePageContent[] = [];
  for (const id of ids) {
    try {
      await ctx.assertAuthorized?.();
      const content = await provider.fetchPage(ctx, id);
      await ctx.assertAuthorized?.();
      out.push(content);
    } catch (err) {
      failed.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
    await delay(delayMs);
  }
  return out;
}

/**
 * 生成落盘文件名：`<标题>.md`（可读，便于用户在 raw 列表里识别）。
 *
 * 相比"用外部 id 命名"的可读性优势，代价是标题变更会产生新文件名。
 * 这里做三层防护，避免改名/重名导致丢文件或互相覆盖：
 *   1. 净化：去掉路径分隔符与控制字符，防目录穿越与非法文件名
 *   2. 截断：过长的标题截到 120 字符（文件系统常见 255 字节上限，留足中文余量）
 *   3. 去重：同名追加 -2 / -3…；标题为空则回退该页的外部 id
 *
 * `usedNames` 由调用方跨批次持有，保证整轮导入内唯一。
 */
function buildFilename(
  title: string | undefined,
  externalId: string,
  usedNames: Set<string>,
): string {
  const cleaned = (title ?? "")
    // 去掉路径分隔符与 Windows 保留字符，防目录穿越
    .replace(/[/\\:*?"<>|]/g, "")
    // 去掉控制字符（换行/制表符等），避免文件名混入不可见字符
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/^\.+/, "") // 避免 . / .. 这类特殊名
    .slice(0, 120) // 文件系统常见 255 字节上限，留足中文余量
    .trim();

  const base = cleaned || externalId;
  let name = `${base}.md`;
  let n = 2;
  while (usedNames.has(name)) {
    name = `${base}-${n}.md`;
    n += 1;
  }
  usedNames.add(name);
  return name;
}

/** 按「文件数 + 字节数」双上限分包。 */
function packByLimit(
  files: Array<{ filename: string; content: string }>,
  maxFiles: number,
  maxBytes: number,
): Array<Array<{ filename: string; content: string }>> {
  const out: Array<Array<{ filename: string; content: string }>> = [];
  let cur: Array<{ filename: string; content: string }> = [];
  let curBytes = 0;

  for (const f of files) {
    const size = Buffer.byteLength(f.content, "utf-8");
    if (
      cur.length > 0 &&
      (cur.length + 1 > maxFiles || curBytes + size > maxBytes)
    ) {
      out.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += size;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}
