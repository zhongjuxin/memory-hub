import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { LIMITS, requireBound, utf8, type OcrAdapter } from "./contract.js";
import { runOcrProcess } from "./ocr-process.js";
import { assertImportWorkerHealthy, isImportWorkerQuarantined } from "./worker-safety.js";

export interface NativeOcrConfig {
  /** Image build pins, supplied by the trusted bootstrap only; no engine discovery/PATH lookup. */
  tesseract: { path: "/opt/ocr-payload/usr/bin/tesseract"; sha256: string; version: string };
  pdftoppm: { path: "/opt/ocr-payload/usr/bin/pdftoppm"; sha256: string; version: string };
  /** Pinned absolute directory containing eng.traineddata. Language is NOT request-selectable. */
  tessdataDir: "/opt/ocr-payload/usr/share/tesseract-ocr/5/tessdata"; engSha256: string;
  maxPages?: number; timeoutMs?: number;
}
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const PIXELS = 4_000_000, RASTER_BYTES = PIXELS * 3 + 1024;

async function verifyFile(path: string, expected: string, executable: boolean, signal: AbortSignal) {
  requireBound(isAbsolute(path) && /^[a-f0-9]{64}$/.test(expected) && await realpath(path) === path, "OCR_PIN_CONFIG", 503);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    requireBound(stat.isFile() && stat.size > 0 && stat.size <= 64 * 1024 * 1024 && !(stat.mode & 0o022) &&
      (!executable || !!(stat.mode & 0o111)), "OCR_PIN_FILE_INVALID", 503);
    const hash = createHash("sha256"), chunk = Buffer.alloc(64 * 1024); let pos = 0;
    while (pos < stat.size) {
      signal.throwIfAborted(); const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, stat.size - pos), pos);
      requireBound(bytesRead > 0, "OCR_PIN_FILE_INVALID", 503); hash.update(chunk.subarray(0, bytesRead)); pos += bytesRead;
    }
    requireBound(hash.digest("hex") === expected, "OCR_PIN_MISMATCH", 503);
  } finally { await file.close(); }
}
/** Validate P6 dimensions AND exact payload, not just a filename/renderer exit status. */
export function validateOcrRaster(bytes: Buffer) {
  const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(bytes.subarray(0, 128).toString("ascii"));
  requireBound(header, "OCR_RASTER_MALFORMED");
  const width = Number(header[1]), height = Number(header[2]);
  requireBound(Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 &&
    width <= 2000 && height <= 2000 && width * height <= PIXELS &&
    bytes.length === Buffer.byteLength(header[0], "ascii") + width * height * 3, "OCR_PIXEL_LIMIT", 413);
}
/** No recursive deletion: never follow a child symlink or traverse a directory introduced by a child. */
async function cleanupOwned(dir: string, owner: { dev: number; ino: number }) {
  const current = await lstat(dir);
  requireBound(current.isDirectory() && !current.isSymbolicLink() && current.dev === owner.dev && current.ino === owner.ino,
    "OCR_TEMP_OWNERSHIP_LOST", 503);
  for (const name of await readdir(dir)) {
    const path = join(dir, name), item = await lstat(path);
    requireBound(!item.isDirectory(), "OCR_TEMP_UNEXPECTED_DIRECTORY", 503);
    await unlink(path); // unlink symlink itself, never its target
  }
  await rmdir(dir);
}

/** ISOLATED SYNTHETIC TEST ONLY. Not a production sandbox or a dpkg-install claim.
 * Fixed verified private payload prefix; one active job per instance.
 * Runtime image MUST be immutable/non-root and have network disabled and resource limits.
 * Authorization callbacks execute only in the parent; native processes see PDF/PPM bytes only.
 */
export function createNativeOcrAdapter(supplied: NativeOcrConfig): OcrAdapter {
  const config = { ...supplied, tesseract: { ...supplied.tesseract }, pdftoppm: { ...supplied.pdftoppm } };
  const maxPages = config.maxPages ?? 8, timeoutMs = config.timeoutMs ?? 25000;
  requireBound(config.tesseract.path === "/opt/ocr-payload/usr/bin/tesseract" && config.pdftoppm.path === "/opt/ocr-payload/usr/bin/pdftoppm" &&
    /^\d+\.\d+\.\d+(?:[a-zA-Z0-9.+~-]*)?$/.test(config.tesseract.version) &&
    /^\d+\.\d+\.\d+(?:[a-zA-Z0-9.+~-]*)?$/.test(config.pdftoppm.version) &&
    config.tessdataDir === "/opt/ocr-payload/usr/share/tesseract-ocr/5/tessdata" && Number.isInteger(maxPages) && maxPages >= 1 && maxPages <= Math.min(32, LIMITS.pages) &&
    Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= LIMITS.timeoutMs, "OCR_CONFIG_INVALID", 503);
  let active = false;
  return {
    engine: "tesseract", version: config.tesseract.version,
    async recognize(input) {
      assertImportWorkerHealthy();
      requireBound(!active, "OCR_CAPACITY_BUSY", 429); active = true;
      let dir: string | undefined, owner: { dev: number; ino: number } | undefined;
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)]);
      try {
        signal.throwIfAborted(); await input.assertAuthorized(); signal.throwIfAborted();
        requireBound(input.bytes.length > 0 && input.bytes.length <= LIMITS.inputBytes &&
          Buffer.from(input.bytes.subarray(0, 8)).toString("ascii").startsWith("%PDF-"), "OCR_INPUT_INVALID", 413);
        requireBound(sha256(input.bytes) === input.sourceSha256, "OCR_SOURCE_HASH_MISMATCH");
        requireBound(Number.isInteger(input.pageCount) && input.pageCount > 0 && input.pageCount <= maxPages &&
          input.pages.length > 0 && input.pages.every((page, i) => Number.isInteger(page) && page >= 1 && page <= input.pageCount &&
            (i === 0 || page > input.pages[i - 1])), "OCR_PAGE_LIMIT", 413);
        await verifyFile(config.tesseract.path, config.tesseract.sha256, true, signal);
        await verifyFile(config.pdftoppm.path, config.pdftoppm.sha256, true, signal);
        requireBound(await realpath(config.tessdataDir) === config.tessdataDir, "OCR_LANGUAGE_PATH_INVALID", 503);
        await verifyFile(join(config.tessdataDir, "eng.traineddata"), config.engSha256, false, signal);
        const root = await realpath(tmpdir()), rootStat = await lstat(root);
        requireBound(rootStat.isDirectory() && (!((rootStat.mode & 0o002)) || !!(rootStat.mode & 0o1000)), "OCR_TEMP_ROOT_INVALID", 503);
        dir = await mkdtemp(join(root, "document-ocr-")); owner = await lstat(dir);
        const env = { LANG: "C", LC_ALL: "C", HOME: dir, TMPDIR: dir, OMP_THREAD_LIMIT: "1", OMP_NUM_THREADS: "1",
          LD_LIBRARY_PATH: "/opt/ocr-payload/usr/lib/x86_64-linux-gnu:/opt/ocr-payload/lib/x86_64-linux-gnu",
          TESSDATA_PREFIX: "/opt/ocr-payload/usr/share/tesseract-ocr/5/tessdata" };
        const run = (binary: string, args: string[], bytes: Uint8Array<ArrayBufferLike> = new Uint8Array(), maxOutputBytes = 8192, captureStderr = false) =>
          runOcrProcess(binary, args, bytes, { signal, cwd: dir!, env, maxOutputBytes, timeoutMs, captureStderr });
        const tVersion = utf8(await run(config.tesseract.path, ["--version"])).split(/\r?\n/)[0].trim();
        const pVersion = utf8(await run(config.pdftoppm.path, ["-v"], undefined, 8192, true)).split(/\r?\n/)[0].trim();
        requireBound(tVersion === `tesseract ${config.tesseract.version}` && pVersion === `pdftoppm version ${config.pdftoppm.version}`,
          "OCR_ENGINE_VERSION_MISMATCH", 503);
        const pages = []; let total = 0;
        for (const page of input.pages) {
          signal.throwIfAborted(); await input.assertAuthorized(); signal.throwIfAborted();
          // One page per invocation, max 2000 x 2000 pixels, no output path or PDF-supplied argv.
          const raster = await run(config.pdftoppm.path, ["-f", String(page), "-l", String(page), "-singlefile", "-r", "150", "-scale-to", "2000", "-"], input.bytes, RASTER_BYTES);
          validateOcrRaster(raster);
          await input.assertAuthorized(); signal.throwIfAborted();
          const output = await run(config.tesseract.path, ["stdin", "stdout", "--tessdata-dir", config.tessdataDir, "-l", "eng", "--psm", "6", "txt"], raster, LIMITS.outputBytes);
          const text = utf8(output).trim();
          requireBound(text.length > 0, "OCR_EMPTY_PAGE"); total += Buffer.byteLength(text);
          requireBound(total <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413);
          pages.push({ page, text, sourceSha256: input.sourceSha256 });
        }
        await input.assertAuthorized(); signal.throwIfAborted();
        return { engine: "tesseract", version: config.tesseract.version, pages,
          provenance: { renderer: "pdftoppm", rendererVersion: config.pdftoppm.version, language: "eng",
            engineSha256: config.tesseract.sha256, rendererSha256: config.pdftoppm.sha256, languageSha256: config.engSha256 } };
      } finally {
        // If termination is unconfirmed, preserve owned temp and busy state; never race
        // a possibly live process. Only external supervisor stop can reclaim them.
        if (!isImportWorkerQuarantined()) {
          try { if (dir && owner) await cleanupOwned(dir, owner); } finally { active = false; }
        }
      }
    },
  };
}
