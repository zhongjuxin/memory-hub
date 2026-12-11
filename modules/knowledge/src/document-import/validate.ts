import { createHash } from "node:crypto";
import { CONVERTER_VERSION, LIMITS, requireBound, type ConvertedDocument, type DocumentFormat, type TextUnit } from "./contract.js";

type RecordValue = Record<string, unknown>;
function record(value: unknown): asserts value is RecordValue {
  requireBound(value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null), "PARSER_SCHEMA_INVALID");
}
function keys(value: RecordValue, allowed: string[], mandatory = allowed) {
  requireBound(Object.keys(value).every(k => allowed.includes(k)) && mandatory.every(k => Object.hasOwn(value, k)), "PARSER_SCHEMA_INVALID");
}
function string(value: unknown, maxBytes: number, nonempty = true): asserts value is string {
  requireBound(typeof value === "string" && !value.includes("\0") && Buffer.byteLength(value) <= maxBytes &&
    (!nonempty || value.trim().length > 0), "PARSER_SCHEMA_INVALID");
}
function positive(value: unknown, max: number): asserts value is number {
  requireBound(typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max, "PARSER_LOCATOR_INVALID");
}

/** Treat child IPC as untrusted. Rebuild a fresh document from a strict bounded schema, bind
 * source to REQUESTED format/hash/length, verify sorted PDF coverage and reconstruct text.
 * Parser children cannot mint OCR provenance. Commit uses the same validator with OCR allowed,
 * but requires the independently supplied request format and complete coverage.
 */
export function validateConvertedDocument(value: unknown, bytes: Uint8Array, requestedFormat: DocumentFormat,
  stage: "parser" | "commit"): ConvertedDocument {
  requireBound(bytes.length > 0 && bytes.length <= LIMITS.inputBytes, "INPUT_LIMIT", 413);
  record(value); keys(value, ["source", "converter", "parser", "units", "text", "warnings", "pdf"],
    ["source", "converter", "parser", "units", "text", "warnings"]);
  record(value.source); keys(value.source, ["sha256", "format", "bytes"]);
  const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
  requireBound(value.source.format === requestedFormat && value.source.sha256 === sourceSha256 &&
    value.source.bytes === bytes.length, "PARSER_SOURCE_BINDING_INVALID");
  requireBound(value.converter === CONVERTER_VERSION && value.parser === (requestedFormat === "pdf" ? "pdfjs-dist/4.10.38" : "bounded-local/1"),
    "PARSER_IDENTITY_INVALID");
  requireBound(Array.isArray(value.units) && value.units.length <= LIMITS.units &&
    (requestedFormat === "pdf" && stage === "parser" || value.units.length > 0), "PARSER_UNITS_INVALID");
  requireBound(Array.isArray(value.warnings) && value.warnings.length <= LIMITS.pages + 32, "PARSER_WARNINGS_INVALID");
  const warnings: string[] = [];
  for (const warning of value.warnings) { string(warning, 512); warnings.push(warning); }
  const units: TextUnit[] = [];
  let total = 0, lastPage = 0, lastParagraph = 0, lastRow = 0;
  for (const raw of value.units) {
    record(raw); keys(raw, ["text", "locator", "ocr"], ["text", "locator"]);
    string(raw.text, LIMITS.outputBytes, requestedFormat !== "csv" && requestedFormat !== "tsv");
    total += Buffer.byteLength(raw.text); requireBound(total <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413);
    record(raw.locator);
    const locator: TextUnit["locator"] = {};
    if (requestedFormat === "pdf") {
      keys(raw.locator, ["page"]); positive(raw.locator.page, LIMITS.pages);
      requireBound(raw.locator.page > lastPage, "PDF_PAGE_ORDER_INVALID"); lastPage = raw.locator.page; locator.page = lastPage;
    } else if (requestedFormat === "docx") {
      keys(raw.locator, ["paragraph", "part"]); positive(raw.locator.paragraph, LIMITS.nodes);
      requireBound(raw.locator.paragraph > lastParagraph && raw.locator.part === "word/document.xml", "PARSER_LOCATOR_INVALID");
      lastParagraph = raw.locator.paragraph; locator.paragraph = lastParagraph; locator.part = "word/document.xml";
    } else if (requestedFormat === "csv" || requestedFormat === "tsv") {
      keys(raw.locator, ["row"]); positive(raw.locator.row, LIMITS.units);
      requireBound(raw.locator.row === lastRow + 1, "PARSER_LOCATOR_INVALID"); lastRow = raw.locator.row; locator.row = lastRow;
    } else {
      keys(raw.locator, requestedFormat === "html" ? ["paragraph", "row"] : ["paragraph"], ["paragraph"]);
      positive(raw.locator.paragraph, LIMITS.nodes);
      requireBound(raw.locator.paragraph > lastParagraph, "PARSER_LOCATOR_INVALID"); lastParagraph = raw.locator.paragraph; locator.paragraph = lastParagraph;
      if (Object.hasOwn(raw.locator, "row")) {
        positive(raw.locator.row, LIMITS.nodes); requireBound(raw.locator.row >= lastRow, "PARSER_LOCATOR_INVALID");
        lastRow = raw.locator.row; locator.row = lastRow;
      }
    }
    const unit: TextUnit = { text: raw.text, locator };
    if (Object.hasOwn(raw, "ocr")) {
      requireBound(stage === "commit" && requestedFormat === "pdf", "PARSER_OCR_PROVENANCE_FORBIDDEN");
      record(raw.ocr); keys(raw.ocr, ["engine", "version", "sourceSha256", "renderer", "rendererVersion", "language", "engineSha256", "rendererSha256", "languageSha256"]);
      requireBound(raw.ocr.engine === "tesseract" && raw.ocr.renderer === "pdftoppm" && raw.ocr.language === "eng" &&
        raw.ocr.sourceSha256 === sourceSha256, "OCR_PROVENANCE_INVALID");
      string(raw.ocr.version, 100); string(raw.ocr.rendererVersion, 100);
      for (const key of ["engineSha256", "rendererSha256", "languageSha256"]) requireBound(typeof raw.ocr[key] === "string" && /^[a-f0-9]{64}$/.test(raw.ocr[key] as string), "OCR_PROVENANCE_INVALID");
      unit.ocr = { engine: "tesseract", version: raw.ocr.version, sourceSha256, renderer: "pdftoppm", rendererVersion: raw.ocr.rendererVersion,
        language: "eng", engineSha256: raw.ocr.engineSha256 as string, rendererSha256: raw.ocr.rendererSha256 as string, languageSha256: raw.ocr.languageSha256 as string };
    }
    units.push(unit);
  }
  let pdf: ConvertedDocument["pdf"];
  if (requestedFormat === "pdf") {
    // Presence mandatory for every PDF, including wholly text-bearing PDFs and commit callers.
    record(value.pdf); keys(value.pdf, ["pageCount", "missingPages", "coverage"]); positive(value.pdf.pageCount, LIMITS.pages);
    requireBound(lastPage <= value.pdf.pageCount && Array.isArray(value.pdf.missingPages) && value.pdf.missingPages.length <= value.pdf.pageCount,
      "PDF_COVERAGE_INVALID");
    const represented = new Set(units.map(u => u.locator.page!));
    const missing = Array.from({ length: value.pdf.pageCount }, (_, i) => i + 1).filter(page => !represented.has(page));
    const reportedMissing = value.pdf.missingPages;
    requireBound(reportedMissing.length === missing.length && missing.every((page, i) => reportedMissing[i] === page) &&
      value.pdf.coverage === (missing.length ? "incomplete" : "complete"), "PDF_COVERAGE_INVALID");
    requireBound(stage !== "commit" || missing.length === 0, "PDF_INCOMPLETE_REJECTED");
    pdf = { pageCount: value.pdf.pageCount, missingPages: missing, coverage: missing.length ? "incomplete" : "complete" };
  } else requireBound(!Object.hasOwn(value, "pdf"), "PARSER_UNEXPECTED_PDF_COVERAGE");
  const text = units.map(unit => unit.text).join("\n\n");
  requireBound(Buffer.byteLength(text) <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413);
  // Reject the mismatch, then use only our reconstructed text; never trust the IPC text field.
  requireBound(typeof value.text === "string" && value.text === text, "PARSER_TEXT_MISMATCH");
  return { source: { sha256: sourceSha256, format: requestedFormat, bytes: bytes.length }, converter: CONVERTER_VERSION,
    parser: requestedFormat === "pdf" ? "pdfjs-dist/4.10.38" : "bounded-local/1", units, text, warnings, ...(pdf ? { pdf } : {}) };
}
