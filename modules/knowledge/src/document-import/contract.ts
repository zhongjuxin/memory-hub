/** KP-18 / DOC-FORMATS: binary ingress, not a string-as-PDF compatibility shim. */
export const LIMITS = Object.freeze({ inputBytes: 16 * 1024 * 1024, expandedBytes: 32 * 1024 * 1024,
  entryBytes: 8 * 1024 * 1024, entries: 256, ratio: 100, outputBytes: 4 * 1024 * 1024,
  units: 12000, pages: 500, nodes: 200000, depth: 128, timeoutMs: 30000 });
export const CONVERTER_VERSION = "document-import/1";
export const FORMATS = ["pdf", "docx", "html", "csv", "tsv", "md", "txt"] as const;
export type DocumentFormat = typeof FORMATS[number];
export interface TextUnit { text: string; locator: { page?: number; paragraph?: number; row?: number; part?: string };
  ocr?: { engine: string; version: string; sourceSha256: string; renderer: string; rendererVersion: string;
    language: "eng"; engineSha256: string; rendererSha256: string; languageSha256: string } }
export interface ConvertedDocument {
  source: { sha256: string; format: DocumentFormat; bytes: number };
  converter: string; parser: string; units: TextUnit[]; text: string; warnings: string[];
  pdf?: { pageCount: number; missingPages: number[]; coverage: "complete" | "incomplete" };
}
export class DocumentImportError extends Error {
  constructor(readonly code: string, readonly status: number = 422) { super(code); this.name = "DocumentImportError"; }
}
export function requireBound(ok: unknown, code: string, status = 422): asserts ok {
  if (!ok) throw new DocumentImportError(code, status);
}
export function safeFilename(name: string): string {
  requireBound(typeof name === "string" && name.length > 0 && Buffer.byteLength(name) <= 180 &&
    !/[\x00-\x1f\x7f/\\:%]/.test(name) && !name.includes("..") && name !== "." && name.trim() === name,
  "INVALID_FILENAME", 400);
  return name;
}
export function utf8(bytes: Uint8Array): string {
  try { const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    requireBound(!text.includes("\0"), "NUL_TEXT"); return text;
  } catch (error) { if (error instanceof DocumentImportError) throw error; throw new DocumentImportError("INVALID_UTF8"); }
}
/** OCR adapters are deliberately separate from text extraction; no installed engine is implied. */
export interface OcrAdapter {
  readonly engine: string; readonly version: string;
  recognize(input: { bytes: Uint8Array; sourceSha256: string; signal: AbortSignal; pageCount: number; pages: number[];
    assertAuthorized: () => Promise<void> }): Promise<{ pages: Array<{ page: number; text: string; sourceSha256: string }>;
      engine: string; version: string; provenance: Omit<NonNullable<TextUnit["ocr"]>, "engine" | "version" | "sourceSha256"> }>;
}
export async function invokeOcr(adapter: OcrAdapter | undefined, input: Parameters<OcrAdapter["recognize"]>[0]) {
  requireBound(adapter, "OCR_ENGINE_NOT_SUPPLIED", 503);
  input.signal.throwIfAborted(); await input.assertAuthorized();
  requireBound(input.pageCount > 0 && input.pageCount <= LIMITS.pages && input.pages.length > 0 &&
    input.pages.every((page, i) => Number.isInteger(page) && page >= 1 && page <= input.pageCount &&
      (i === 0 || page > input.pages[i - 1])), "OCR_CONTRACT_INVALID");
  const result = await adapter.recognize(input);
  input.signal.throwIfAborted(); await input.assertAuthorized();
  requireBound(result && result.engine === adapter.engine && result.version === adapter.version &&
    Array.isArray(result.pages) && result.pages.length === input.pages.length && result.provenance?.language === "eng" &&
    result.provenance.renderer === "pdftoppm" && typeof result.provenance.rendererVersion === "string" &&
    [result.provenance.engineSha256, result.provenance.rendererSha256, result.provenance.languageSha256].every(v => /^[a-f0-9]{64}$/.test(v)),
    "OCR_CONTRACT_INVALID");
  let total = 0;
  for (const [i, p] of result.pages.entries()) {
    requireBound(p.page === input.pages[i] && p.sourceSha256 === input.sourceSha256 &&
      typeof p.text === "string" && p.text.trim().length > 0 && !p.text.includes("\u0000"), "OCR_CONTRACT_INVALID"); total += Buffer.byteLength(p.text);
  }
  requireBound(total <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413); return result;
}
export const BINARY_INGRESS_CONTRACT = Object.freeze({
  method: "POST", mount: "/v3/document-import", path: "/write", contentType: "application/octet-stream",
  query: ["wiki_id", "expected_version", "format", "filename"],
  headers: ["authorization (service Bearer)", "x-tdai-service-id", "x-tdai-team-id", "x-tdai-user-key", "x-tdai-operation-id"],
  maxInputBytes: LIMITS.inputBytes, implicitIngest: false, implicitPublication: false,
  actorSource: "CoreAclClient.actor(); never query/body actor", epochAtomicity: "remote epoch and local disk are NOT a distributed transaction",
  registration: "Register createDocumentImportSafetyMiddleware BEFORE existing wiki/tools handlers, and createDocumentImportRoutes at /document-import. Retain existing service auth. Single Knowledge writer required.",
  ocr: "SERVER_OWNED_SUPERVISED_EXECUTOR_ONLY; absent executor fails closed; bare native adapter test-only; no readiness claim", spreadsheetScope: "CSV/TSV text and DOCX/HTML tables; XLS/XLSX are not claimed",
});
