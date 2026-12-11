import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONVERTER_VERSION } from "./contract.js";
import { convertIsolated } from "./isolate.js";
import { validateConvertedDocument } from "./validate.js";

// Malformed IPC tests, not OCR accuracy evidence. NOT_RUN in evidence staging.
const bytes = Buffer.from("%PDF-1.4 synthetic IPC boundary");
const hash = createHash("sha256").update(bytes).digest("hex");
function valid() {
  return { source: { format: "pdf", sha256: hash, bytes: bytes.length }, converter: CONVERTER_VERSION,
    parser: "pdfjs-dist/4.10.38", units: [{ text: "one", locator: { page: 1 } }], text: "one", warnings: [],
    pdf: { pageCount: 1, missingPages: [], coverage: "complete" } };
}
async function malformedChild(value: unknown, expected: RegExp) {
  const dir = await mkdtemp(join(tmpdir(), "parser-ipc-test-")), file = join(dir, "child.mjs");
  try {
    await writeFile(file, `process.once('message',()=>process.send({ok:true,result:${JSON.stringify(value)}}));`);
    await assert.rejects(convertIsolated(bytes, "pdf", { childPath: file, signal: new AbortController().signal, timeoutMs: 2000 }), expected);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
test("IPC txt-for-pdf rejects despite same hash and bytes", async () => {
  const value: any = valid(); value.source.format = "txt"; value.parser = "bounded-local/1"; delete value.pdf;
  value.units = [{ text: "one", locator: { paragraph: 1 } }];
  await malformedChild(value, /PARSER_SOURCE_BINDING_INVALID/);
});
test("IPC PDF cannot omit mandatory coverage", async () => {
  const value: any = valid(); delete value.pdf;
  await malformedChild(value, /PARSER_SCHEMA_INVALID|PDF_COVERAGE_INVALID/);
});
test("IPC text must exactly match reconstructed validated units", async () => {
  const value = valid(); value.text = "child-injected different text";
  await malformedChild(value, /PARSER_TEXT_MISMATCH/);
});
test("IPC hash/size/duplicate pages/extra locator/coverage mismatch fail closed", async () => {
  const changes = [
    (d: any) => { d.source.sha256 = "0".repeat(64); },
    (d: any) => { d.source.bytes++; },
    (d: any) => { d.units.push({ text: "two", locator: { page: 1 } }); d.text = "one\n\ntwo"; },
    (d: any) => { d.units[0].locator.paragraph = 1; },
    (d: any) => { d.pdf.missingPages = [1]; },
    (d: any) => { d.pdf.pageCount = 501; },
  ];
  for (const change of changes) {
    const value = valid(); change(value);
    await malformedChild(value, /PARSER_SOURCE_BINDING_INVALID|PDF_PAGE_ORDER_INVALID|PARSER_SCHEMA_INVALID|PDF_COVERAGE_INVALID|PARSER_LOCATOR_INVALID/);
  }
});
test("commit validator cannot accept missing PDF coverage or incomplete pages", () => {
  const missing: any = valid(); delete missing.pdf;
  assert.throws(() => validateConvertedDocument(missing, bytes, "pdf", "commit"), /PARSER_SCHEMA_INVALID/);
  const incomplete: any = valid(); incomplete.units = []; incomplete.text = "";
  incomplete.pdf = { pageCount: 1, missingPages: [1], coverage: "incomplete" };
  assert.throws(() => validateConvertedDocument(incomplete, bytes, "pdf", "commit"), /PARSER_UNITS_INVALID|PDF_INCOMPLETE_REJECTED/);
});
test("validated result is rebuilt, not returned as raw child object", () => {
  const value = valid(), result = validateConvertedDocument(value, bytes, "pdf", "parser");
  assert.notEqual(result, value); assert.notEqual(result.source, value.source); assert.notEqual(result.units, value.units);
  assert.equal(result.text, result.units.map(u => u.text).join("\n\n"));
});
