import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { CONVERTER_VERSION, LIMITS, requireBound, utf8, type ConvertedDocument, type DocumentFormat, type TextUnit } from "./contract.js";
import { readBoundedZip } from "./zip.js";
import { delimitedText, docxParagraphs, htmlText, scanXml } from "./text.js";

export async function convertDocument(bytes: Uint8Array, format: DocumentFormat, pdfModulePath?: string, deferMissingPdf = false): Promise<ConvertedDocument> {
  requireBound(bytes.length > 0 && bytes.length <= LIMITS.inputBytes, "INPUT_LIMIT", 413);
  let units: TextUnit[] = [], parser = "bounded-local/1"; const warnings: string[] = [];
  let pdfCoverage: ConvertedDocument["pdf"];
  if (format === "pdf") {
    requireBound(Buffer.from(bytes.subarray(0, 8)).toString("ascii").startsWith("%PDF-"), "PDF_SIGNATURE_INVALID");
    requireBound(pdfModulePath, "PDF_PARSER_NOT_SUPPLIED", 503);
    const pdf = await import(pathToFileURL(pdfModulePath).href);
    requireBound(pdf.version === "4.10.38", "PDF_PARSER_VERSION_MISMATCH", 503); parser = `pdfjs-dist/${pdf.version}`;
    const task = pdf.getDocument({ data: Uint8Array.from(bytes), isEvalSupported: false, stopAtErrors: true,
      disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false, maxImageSize: 0, verbosity: 0 });
    try {
      const doc = await task.promise;
      requireBound(doc.numPages > 0 && doc.numPages <= LIMITS.pages, "PDF_PAGE_LIMIT", 413);
      pdfCoverage = { pageCount: doc.numPages, missingPages: [], coverage: "complete" };
      let size = 0;
      for (let page = 1; page <= doc.numPages; page++) {
        const p = await doc.getPage(page), content = await p.getTextContent({ disableNormalization: false });
        requireBound(content.items.length <= LIMITS.nodes, "PDF_ITEM_LIMIT", 413);
        const text = content.items.map((item: { str?: string; hasEOL?: boolean }) => typeof item.str === "string" ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
        size += Buffer.byteLength(text); requireBound(size <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413);
        if (text) units.push({ text, locator: { page } }); else { warnings.push(`PAGE_${page}_NO_TEXT_OCR_REQUIRED`); pdfCoverage.missingPages.push(page); pdfCoverage.coverage = "incomplete"; }
        p.cleanup();
      }
      await doc.destroy();
    } finally { await task.destroy(); }
    warnings.push("PDF_TEXT_ONLY_NO_JAVASCRIPT_EXECUTION_NO_OCR");
  } else if (format === "docx") {
    const zip = readBoundedZip(bytes);
    requireBound(zip.has("[Content_Types].xml") && zip.has("word/document.xml"), "DOCX_PARTS_MISSING");
    for (const [name, data] of zip) {
      requireBound(!/vbaProject|activeX|embeddings\//i.test(name), "DOCX_ACTIVE_CONTENT_REJECTED");
      if (/\.(xml|rels)$/i.test(name)) {
        const xml = utf8(data);
        scanXml(xml, t => {
          requireBound(!(t.attrs.TargetMode?.toLowerCase() === "external"), "DOCX_EXTERNAL_RELATIONSHIP_REJECTED");
          if (name === "[Content_Types].xml") requireBound(!Object.values(t.attrs).some(v => /macroEnabled|vbaProject/i.test(v)), "DOCX_ACTIVE_CONTENT_REJECTED");
        });
      }
    }
    units = docxParagraphs(utf8(zip.get("word/document.xml")!), "word/document.xml");
    warnings.push("DOCX_BODY_PARAGRAPHS_AND_TABLE_CELLS_ONLY_NO_IMAGES_HEADERS_OR_OCR");
  } else {
    const text = utf8(bytes);
    if (format === "html") { units = htmlText(text); warnings.push("HTML_PLAIN_TEXT_ONLY_NO_RENDERING_OR_RESOURCE_FETCH"); }
    else if (format === "csv" || format === "tsv") units = delimitedText(text, format === "csv" ? "," : "\t");
    else { requireBound(format === "txt" || format === "md", "FORMAT_INVALID", 400);
      units = text.split(/\r?\n\s*\r?\n/).map((text, i) => ({ text, locator: { paragraph: i + 1 } })).filter(u => u.text.trim()); }
  }
  requireBound(units.length > 0 || (format === "pdf" && deferMissingPdf), format === "pdf" ? "PDF_NO_TEXT_OCR_ENGINE_NOT_SUPPLIED" : "DOCUMENT_NO_TEXT");
  requireBound(units.length <= LIMITS.units, "OUTPUT_LIMIT", 413);
  const text = units.map(u => u.text).join("\n\n"); requireBound(Buffer.byteLength(text) <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413);
  return { source: { sha256: createHash("sha256").update(bytes).digest("hex"), format, bytes: bytes.length },
    converter: CONVERTER_VERSION, parser, units, text, warnings, ...(pdfCoverage ? { pdf: pdfCoverage } : {}) };
}
