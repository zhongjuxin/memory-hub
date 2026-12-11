import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completePdfWithOcr } from "./process.js";
import { invokeOcr, LIMITS, type ConvertedDocument, type OcrAdapter } from "./contract.js";
import { createNativeOcrAdapter, validateOcrRaster } from "./native-ocr.js";
import { runOcrProcess } from "./ocr-process.js";

// Synthetic boundary tests ONLY. Injected strings are NOT real OCR evidence.
const bytes = Buffer.from("%PDF-1.7 synthetic boundary input, not a real PDF");
const hash = createHash("sha256").update(bytes).digest("hex"), pin = "a".repeat(64);
const provenance = { renderer: "pdftoppm", rendererVersion: "1.2.3", language: "eng" as const,
  engineSha256: pin, rendererSha256: pin, languageSha256: pin };
function doc(mixed = false): ConvertedDocument {
  return { source: { sha256: hash, format: "pdf", bytes: bytes.length }, converter: "synthetic", parser: "synthetic",
    units: mixed ? [{ text: "native page preserved", locator: { page: 1 } }] : [], text: mixed ? "native page preserved" : "",
    warnings: ["PAGE_2_NO_TEXT_OCR_REQUIRED"], pdf: { pageCount: mixed ? 2 : 1, missingPages: mixed ? [2] : [1], coverage: "incomplete" } };
}
function adapter(change?: (result: Awaited<ReturnType<OcrAdapter["recognize"]>>) => void): OcrAdapter {
  return { engine: "synthetic-only", version: "1.2.3", async recognize(input) {
    const result = { engine: "synthetic-only", version: "1.2.3", provenance,
      pages: input.pages.map(page => ({ page, text: `injected page ${page}`, sourceSha256: input.sourceSha256 })) };
    change?.(result); return result;
  } };
}
const options = () => ({ signal: new AbortController().signal, assertAuthorized: async () => {} });

test("image-only and mixed PDFs reject absent engine, no partial conversion", async () => {
  for (const mixed of [false, true]) await assert.rejects(completePdfWithOcr(bytes, doc(mixed), options()), /OCR_ENGINE_NOT_SUPPLIED/);
});
test("fallback fills only missing page and preserves exact provenance/page order", async () => {
  let requested: number[] = [];
  const fake = adapter(), recognize = fake.recognize;
  fake.recognize = input => { requested = input.pages; return recognize(input); };
  const result = await completePdfWithOcr(bytes, doc(true), { ...options(), ocrAdapter: fake });
  assert.deepEqual(requested, [2]); assert.equal(result.units[0].text, "native page preserved");
  assert.equal(result.units[0].ocr, undefined); assert.equal(result.units[1].ocr?.sourceSha256, hash);
  assert.equal(result.units[1].ocr?.languageSha256, pin); assert.equal(result.units[1].locator.page, 2);
  assert.equal(result.pdf?.coverage, "complete"); assert.deepEqual(result.pdf?.missingPages, []);
});
test("malformed page/source/engine/version/empty/NUL/output fail closed", async () => {
  const changes = [
    (r: any) => { r.pages = []; }, (r: any) => { r.pages[0].page = 9; },
    (r: any) => { r.pages[0].sourceSha256 = pin; }, (r: any) => { r.engine = "wrong"; },
    (r: any) => { r.version = "wrong"; }, (r: any) => { r.pages[0].text = "  "; },
    (r: any) => { r.pages[0].text = "nul\0text"; }, (r: any) => { r.pages[0].text = "x".repeat(LIMITS.outputBytes + 1); },
    (r: any) => { r.provenance = undefined; },
  ];
  for (const change of changes) await assert.rejects(completePdfWithOcr(bytes, doc(), { ...options(), ocrAdapter: adapter(change) }), /OCR_CONTRACT_INVALID|OUTPUT_LIMIT/);
});
test("revocation after recognition prevents return; aborted input never calls adapter", async () => {
  let revoked = false, calls = 0;
  const fake = adapter(() => { revoked = true; calls++; });
  await assert.rejects(completePdfWithOcr(bytes, doc(), { signal: new AbortController().signal, ocrAdapter: fake,
    assertAuthorized: async () => { if (revoked) throw Error("REVOKED"); } }), /REVOKED/);
  assert.equal(calls, 1);
  const c = new AbortController(); c.abort();
  await assert.rejects(invokeOcr(fake, { bytes, sourceSha256: hash, signal: c.signal, assertAuthorized: async () => {}, pageCount: 1, pages: [1] }));
  assert.equal(calls, 1);
});
test("coverage and source mutation reject before recognition", async () => {
  const wrong = doc(true); wrong.pdf!.missingPages = [1];
  await assert.rejects(completePdfWithOcr(bytes, wrong, { ...options(), ocrAdapter: adapter() }), /PDF_COVERAGE_INVALID/);
  await assert.rejects(completePdfWithOcr(Buffer.from("changed"), doc(), { ...options(), ocrAdapter: adapter() }), /SOURCE_HASH_MISMATCH/);
});
test("raster enforces dimensions, exact payload, and native config bounded pages", () => {
  validateOcrRaster(Buffer.concat([Buffer.from("P6\n1 1\n255\n"), Buffer.from([0, 0, 0])]));
  for (const value of [Buffer.from("P6\n2001 1\n255\n"), Buffer.from("P6\n1 1\n255\n"), Buffer.from("not an image")])
    assert.throws(() => validateOcrRaster(value), /OCR_PIXEL_LIMIT|OCR_RASTER_MALFORMED/);
  assert.throws(() => createNativeOcrAdapter({ tesseract: { path: "/opt/ocr-payload/usr/bin/tesseract", sha256: pin, version: "1.2.3" },
    pdftoppm: { path: "/opt/ocr-payload/usr/bin/pdftoppm", sha256: pin, version: "1.2.3" }, tessdataDir: "/opt/ocr-payload/usr/share/tesseract-ocr/5/tessdata", engSha256: pin, maxPages: 501 }), /OCR_CONFIG_INVALID/);
});

test("native adapter rejects budget/input and gates concurrent work before any engine execution", async () => {
  const native = createNativeOcrAdapter({ tesseract: { path: "/opt/ocr-payload/usr/bin/tesseract", sha256: pin, version: "5.3.0" },
    pdftoppm: { path: "/opt/ocr-payload/usr/bin/pdftoppm", sha256: pin, version: "22.12.0" }, tessdataDir: "/opt/ocr-payload/usr/share/tesseract-ocr/5/tessdata", engSha256: pin, maxPages: 1 });
  const input = { bytes, sourceSha256: hash, signal: new AbortController().signal, assertAuthorized: async () => {}, pageCount: 2, pages: [1] };
  await assert.rejects(native.recognize(input), /OCR_PAGE_LIMIT/);
  await assert.rejects(native.recognize({ ...input, bytes: Buffer.alloc(LIMITS.inputBytes + 1) }), /OCR_INPUT_INVALID/);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = native.recognize({ ...input, assertAuthorized: () => gate });
  await assert.rejects(native.recognize(input), /OCR_CAPACITY_BUSY/);
  release(); await assert.rejects(first, /OCR_PAGE_LIMIT/);
});

async function fixture(code: string, body: (file: string, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "ocr-boundary-test-")), file = join(dir, "fixture.mjs");
  try { await writeFile(file, code); await body(file, dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
function dead(pid: number) { assert.throws(() => process.kill(pid, 0), (e: any) => e.code === "ESRCH"); }
test("native runner actual subprocess has no parent key/env and uses stdin", async () => {
  const prior = process.env.OCR_TEST_SECRET; process.env.OCR_TEST_SECRET = "must-not-cross";
  try { await fixture(`let input=''; for await(const c of process.stdin)input+=c; if(process.env.OCR_TEST_SECRET)process.exit(9); process.stdout.write(input);`, async (file, dir) => {
    const result = await runOcrProcess(process.execPath, [file], Buffer.from("synthetic"), { signal: new AbortController().signal,
      cwd: dir, env: { LANG: "C" }, maxOutputBytes: 100, timeoutMs: 1000 }); assert.equal(result.toString(), "synthetic");
  }); } finally { if (prior === undefined) delete process.env.OCR_TEST_SECRET; else process.env.OCR_TEST_SECRET = prior; }
});
test("native subprocess timeout/output/abort kill and reap before rejection", async () => {
  for (const mode of ["timeout", "output", "abort"]) await fixture(`import{writeFileSync}from'node:fs';writeFileSync(process.argv[2],String(process.pid));${mode === "output" ? "process.stdout.write('x'.repeat(4096));" : ""}setInterval(()=>{},1000);`, async (file, dir) => {
    const c = new AbortController(), pidfile = join(dir, "pid");
    let poll: ReturnType<typeof setInterval> | undefined;
    if (mode === "abort") poll = setInterval(async () => { try { await readFile(pidfile); c.abort(); } catch {} }, 5);
    try { await assert.rejects(runOcrProcess(process.execPath, [file, pidfile], new Uint8Array(), { signal: c.signal, cwd: dir,
      env: { LANG: "C" }, maxOutputBytes: 128, timeoutMs: mode === "timeout" ? 500 : 2000 }), /OCR_PROCESS_TIMEOUT|OCR_PROCESS_OUTPUT_LIMIT|OCR_CANCELLED/);
      dead(Number(await readFile(pidfile, "utf8")));
    } finally { if (poll) clearInterval(poll); }
  });
});
test("missing native binary fails closed without a hung child", async () => {
  await fixture("", async (_file, dir) => {
    await assert.rejects(runOcrProcess(join(dir, "absent"), [], new Uint8Array(), { signal: new AbortController().signal,
      cwd: dir, env: {}, maxOutputBytes: 100, timeoutMs: 1000 }), /OCR_PROCESS_START_FAILED/);
  });
});
