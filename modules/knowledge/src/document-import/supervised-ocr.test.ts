import { test } from "node:test";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { createHash } from "node:crypto";
import { createSupervisedOcrExecutor, assertSupervisedOcrExecutor, type OcrExecutor } from "./supervised-ocr.js";
import { invokeOcr } from "./contract.js";
// Injected transport/schema checks ONLY, not proof Docker ran or enforced sandbox policy.
const pin = "a".repeat(64), imageId = "sha256:" + "b".repeat(64), bytes = Buffer.from("%PDF-synthetic");
const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
const provenance = { renderer: "pdftoppm", rendererVersion: "22.12.0", language: "eng", engineSha256: pin, rendererSha256: pin, languageSha256: pin };
function executor(observe: (frame: any) => void = () => {}) {
  return createSupervisedOcrExecutor({ engine: "tesseract", version: "5.3.0", imageId,
    pins: { rendererVersion: "22.12.0", engineSha256: pin, rendererSha256: pin, languageSha256: pin },
    openChannel: async () => {
      const stream = new Duplex({ read() {}, write(chunk, _encoding, done) {
        const frame = JSON.parse(chunk.toString()); observe(frame);
        if (frame.op === "ocr-pdf") queueMicrotask(() => stream.push(JSON.stringify({ id: frame.id, imageId, terminated: true,
          isolation: "fixed-docker-no-mounts-v1", ok: true,
          result: { engine: "tesseract", version: "5.3.0", provenance,
            pages: frame.pages.map((page: number) => ({ page, sourceSha256, text: "SYNTHETIC TRANSPORT ONLY" })) } }) + "\n"));
        done();
      } });
      return { stream };
    } });
}
test("bare native-shaped adapter cannot be route executor capability", () => {
  assert.throws(() => assertSupervisedOcrExecutor({ engine: "tesseract", version: "5.3.0", recognize: async () => { throw Error(); } } as OcrExecutor), /OCR_SUPERVISED_SANDBOX_EXECUTOR_REQUIRED/);
  assertSupervisedOcrExecutor(undefined); assertSupervisedOcrExecutor(executor());
});
test("fixed channel sends no key/callback/path selector and dispatches one page per authorization boundary", async () => {
  const frames: any[] = []; let checks = 0;
  const result = await invokeOcr(executor(frame => frames.push(frame)), { bytes, sourceSha256, pageCount: 2, pages: [1, 2],
    signal: new AbortController().signal, assertAuthorized: async () => { checks++; } });
  assert.deepEqual(frames.map(f => f.pages), [[1], [2]]); assert.equal(result.pages.length, 2); assert.ok(checks >= 6);
  for (const frame of frames) assert.deepEqual(Object.keys(frame).sort(), ["op", "id", "imageId", "sourceSha256", "bytes", "pageCount", "pages"].sort());
});
