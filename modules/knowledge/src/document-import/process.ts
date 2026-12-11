import { createHash } from "node:crypto";
import { invokeOcr, LIMITS, requireBound, type ConvertedDocument, type DocumentFormat, type OcrAdapter } from "./contract.js";
import { convertIsolated } from "./isolate.js";
import { validateConvertedDocument } from "./validate.js";
import { assertImportWorkerHealthy } from "./worker-safety.js";

/** Parent-only merge, also exercised with injected synthetic results; never inside parser-child.
 * Missing pages in mixed PDFs are NOT silently accepted as full conversion. Only absent-text
 * pages are rendered/recognized; text-bearing pages remain untouched. Images on a page that
 * already has embedded text are explicitly outside this fallback's completeness claim.
 */
export async function completePdfWithOcr(bytes: Uint8Array, doc: ConvertedDocument, options: {
  signal: AbortSignal; assertAuthorized: () => Promise<void>; ocrAdapter?: OcrAdapter;
}): Promise<ConvertedDocument> {
  assertImportWorkerHealthy();
  options.signal.throwIfAborted(); await options.assertAuthorized();
  requireBound(doc.source.sha256 === createHash("sha256").update(bytes).digest("hex") && doc.source.bytes === bytes.length,
    "IMPORT_SOURCE_HASH_MISMATCH");
  if (doc.source.format !== "pdf") return doc;
  const coverage = doc.pdf;
  requireBound(coverage && Number.isInteger(coverage.pageCount) && coverage.pageCount > 0 && coverage.pageCount <= LIMITS.pages &&
    Array.isArray(coverage.missingPages), "PDF_COVERAGE_INVALID");
  const represented = new Set<number>();
  for (const unit of doc.units) {
    const page = unit.locator.page;
    requireBound(typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= coverage.pageCount &&
      !represented.has(page) && unit.text.trim().length > 0 && !unit.ocr, "PDF_COVERAGE_INVALID"); represented.add(page);
  }
  const missing = Array.from({ length: coverage.pageCount }, (_, i) => i + 1).filter(p => !represented.has(p));
  requireBound(JSON.stringify(missing) === JSON.stringify(coverage.missingPages) &&
    coverage.coverage === (missing.length ? "incomplete" : "complete"), "PDF_COVERAGE_INVALID");
  if (missing.length === 0) return doc;
  // Engine absence is an error for mixed AND wholly image-only PDFs. No partial import/commit.
  const result = await invokeOcr(options.ocrAdapter, { bytes, sourceSha256: doc.source.sha256,
    pageCount: coverage.pageCount, pages: missing, signal: options.signal, assertAuthorized: options.assertAuthorized });
  const units = [...doc.units, ...result.pages.map(page => ({ text: page.text, locator: { page: page.page },
    ocr: { ...result.provenance, engine: result.engine, version: result.version, sourceSha256: page.sourceSha256 } }))]
    .sort((a, b) => a.locator.page! - b.locator.page!);
  const text = units.map(u => u.text).join("\n\n");
  requireBound(units.length === coverage.pageCount && units.length <= LIMITS.units && Buffer.byteLength(text) <= LIMITS.outputBytes,
    "OUTPUT_LIMIT", 413);
  options.signal.throwIfAborted(); await options.assertAuthorized(); options.signal.throwIfAborted();
  return { ...doc, units, text, pdf: { pageCount: coverage.pageCount, missingPages: [], coverage: "complete" },
    warnings: [...doc.warnings.filter(w => !/^PAGE_\d+_NO_TEXT_OCR_REQUIRED$/.test(w) && w !== "PDF_TEXT_ONLY_NO_JAVASCRIPT_EXECUTION_NO_OCR"),
      "PDF_OCR_MISSING_TEXT_PAGES_ONLY; IMAGES_ON_TEXT_PAGES_NOT_OCR; NO_JAVASCRIPT_OR_RESOURCE_FETCH"] };
}

export async function processDocument(bytes: Uint8Array, format: DocumentFormat, options: Parameters<typeof convertIsolated>[2] & {
  assertAuthorized: () => Promise<void>; ocrAdapter?: OcrAdapter;
}): Promise<ConvertedDocument> {
  // Explicit selection avoids sending authorization callbacks, adapter/config or credentials into IPC.
  const doc = await convertIsolated(bytes, format, { signal: options.signal, pdfModulePath: options.pdfModulePath,
    timeoutMs: options.timeoutMs, childPath: options.childPath, execArgv: options.execArgv });
  const bound = validateConvertedDocument(doc, bytes, format, "parser");
  const complete = await completePdfWithOcr(bytes, bound, options);
  assertImportWorkerHealthy();
  return validateConvertedDocument(complete, bytes, format, "commit");
}
