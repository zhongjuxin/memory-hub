import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDocumentImportRoutes } from "../routes/document-import.js";
import { CoreAclClient, CoreAclError } from "../middleware/core-acl.js";
import { createSupervisedOcrExecutor } from "./supervised-ocr.js";
import type { ImportWikiService } from "./commit.js";
// HTTP route plumbing + revocation test using synthetic authority/parser/supervisor.
// NOT actual OCR, sandbox proof, commit success, or end-to-end production acceptance.
test("HTTP import invokes only injected supervised channel; revoked result cannot commit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ocr-route-test-")), child = join(dir, "parser.mjs");
  let revoked = false, jobs = 0, writes = 0;
  const pin = "a".repeat(64), imageId = "sha256:" + "b".repeat(64);
  const actor = mock.method(CoreAclClient.prototype, "actor", async () => {
    if (revoked) throw new CoreAclError(403, "AUTH_EPOCH_STALE"); return { user_id: "owner", auth_epoch: 1 };
  });
  const asset = mock.method(CoreAclClient.prototype, "asset", async () => {});
  const post = mock.method(CoreAclClient.prototype, "post", async () => ({ owner_user_id: "owner", team_id: "team" }) as never);
  try {
    await writeFile(child, `import{createHash}from'node:crypto';process.once('message',m=>{const b=Buffer.from(m.bytes,'base64');process.send({ok:true,result:{source:{format:m.format,sha256:createHash('sha256').update(b).digest('hex'),bytes:b.length},converter:'document-import/1',parser:'pdfjs-dist/4.10.38',units:[],text:'',warnings:[],pdf:{pageCount:1,missingPages:[1],coverage:'incomplete'}}});});`);
    const executor = createSupervisedOcrExecutor({ engine: "tesseract", version: "5.3.0", imageId,
      pins: { rendererVersion: "22.12.0", engineSha256: pin, rendererSha256: pin, languageSha256: pin },
      openChannel: async () => {
        const stream = new Duplex({ read() {}, write(chunk, _encoding, done) {
          const frame = JSON.parse(chunk.toString());
          if (frame.op === "ocr-pdf") { jobs++; revoked = true;
            queueMicrotask(() => stream.push(JSON.stringify({ id: frame.id, imageId, isolation: "fixed-docker-no-mounts-v1", terminated: true, ok: true,
              result: { engine: "tesseract", version: "5.3.0", pages: [{ page: 1, text: "synthetic", sourceSha256: frame.sourceSha256 }],
                provenance: { renderer: "pdftoppm", rendererVersion: "22.12.0", language: "eng", engineSha256: pin, rendererSha256: pin, languageSha256: pin } } }) + "\n"));
          } done();
        } }); return { stream };
      } });
    const wiki = { getById: () => ({ team_id: "team", owner_user_id: "owner", version: 0 }), dirFor: () => dir,
      rawWriteMany: () => { writes++; throw Error("MUST_NOT_COMMIT"); }, rawRead: () => null, rawLs: () => [] } as unknown as ImportWikiService;
    const app = createDocumentImportRoutes({ wikiService: wiki, coreEndpoint: "http://synthetic.invalid", serviceKey: "synthetic-service", parserChildPath: child, ocrExecutor: executor });
    const response = await app.request("http://test/write?wiki_id=wiki&expected_version=0&format=pdf&filename=scan.pdf", {
      method: "POST", headers: { authorization: "Bearer synthetic-service", "content-type": "application/octet-stream",
        "x-tdai-service-id": "service", "x-tdai-team-id": "team", "x-tdai-user-key": "synthetic-user", "x-tdai-operation-id": "synthetic-op-001" }, body: Buffer.from("%PDF-synthetic") });
    assert.equal(response.status, 403); assert.equal(jobs, 1); assert.equal(writes, 0);
  } finally { actor.mock.restore(); asset.mock.restore(); post.mock.restore(); await rm(dir, { recursive: true, force: true }); }
});
