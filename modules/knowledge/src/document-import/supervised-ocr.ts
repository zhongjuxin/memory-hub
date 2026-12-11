import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { DocumentImportError, invokeOcr, LIMITS, requireBound, type OcrAdapter } from "./contract.js";
import { assertImportWorkerHealthy, isImportWorkerQuarantined, watchTermination } from "./worker-safety.js";

/** Server bootstrap only: a dedicated authenticated inherited pipe/socket to a trusted HOST
 * supervisor for this one job. Never a request URL/path/command, Docker client or Docker socket.
 * Host supervisor controls a fixed image and constraints; native worker output is NOT an
 * attestation. Only host envelope after container removal can confirm termination.
 */
export interface OcrSupervisorChannel { readonly stream: Duplex }
export interface SupervisedOcrOptions {
  readonly engine: "tesseract"; readonly version: string;
  /** Local immutable image identity pinned by deployment; never image name/PATH discovery. */
  readonly imageId: string;
  readonly pins: { rendererVersion: string; engineSha256: string; rendererSha256: string; languageSha256: string };
  /** Provision a pre-established dedicated inherited channel. Must not spawn a bare OCR child.
   * This callback is trusted bootstrap authority, not a sandbox implemented by this module.
   * It must be abortable; hang is bounded here and quarantines the import worker. */
  openChannel: (signal: AbortSignal) => Promise<OcrSupervisorChannel>;
}
const supervised = Symbol("server-owned-supervised-ocr");
export interface OcrExecutor extends OcrAdapter { readonly [supervised]: true }
export function assertSupervisedOcrExecutor(value: OcrExecutor | undefined): void {
  requireBound(value === undefined || value[supervised] === true, "OCR_SUPERVISED_SANDBOX_EXECUTOR_REQUIRED", 503);
}
const FRAME_BYTES = LIMITS.outputBytes * 4 + 64 * 1024;

function createPageExecutor(options: SupervisedOcrOptions): OcrAdapter {
  const version = options.version, imageId = options.imageId, pins = { ...options.pins }, openChannel = options.openChannel;
  requireBound(/^sha256:[a-f0-9]{64}$/.test(imageId) && /^\d+\.\d+\.\d+[a-zA-Z0-9.+~-]*$/.test(version) &&
    [pins.engineSha256, pins.rendererSha256, pins.languageSha256].every(v => /^[a-f0-9]{64}$/.test(v)), "OCR_SUPERVISOR_CONFIG_INVALID", 503);
  let active = false;
  return { engine: "tesseract", version, async recognize(input) {
    assertImportWorkerHealthy(); requireBound(!active, "OCR_CAPACITY_BUSY", 429); active = true;
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30000)]);
    const id = randomUUID(); let confirmed = false, dispatched = false;
    try {
      signal.throwIfAborted(); await input.assertAuthorized(); signal.throwIfAborted();
      const frame = JSON.stringify({ op: "ocr-pdf", id, imageId, sourceSha256: input.sourceSha256,
        bytes: Buffer.from(input.bytes).toString("base64"), pageCount: input.pageCount, pages: input.pages });
      requireBound(input.bytes.length > 0 && input.bytes.length <= LIMITS.inputBytes &&
        Buffer.byteLength(frame) <= Math.ceil(LIMITS.inputBytes / 3) * 4 + 8192, "INPUT_LIMIT", 413);
      const channel = await new Promise<OcrSupervisorChannel>((resolve, reject) => {
        let settled = false;
        const cancelWatch = watchTermination(error => { if (!settled) { settled = true; reject(error); } });
        // Channel acquisition is normally immediate: inherited FD already provisioned by host.
        openChannel(signal).then(value => { if (!settled) { settled = true; cancelWatch(); resolve(value); } }, () => {
          // Cannot establish whether a supervisor/job exists; watchdog quarantines rather than retrying.
        });
      });
      const result = await new Promise<Awaited<ReturnType<OcrAdapter["recognize"]>>>((resolve, reject) => {
        const stream = channel.stream; let size = 0, chunks: Buffer[] = [], settled = false, cancelling = false;
        let cancelWatch: (() => void) | undefined;
        const cleanup = () => { signal.removeEventListener("abort", abort); };
        const uncertain = () => {
          cancelWatch ??= watchTermination(error => {
            if (settled) return; settled = true; cleanup(); reject(error);
            // Keep channel open/drained. A possibly live job retains capacity; supervisor stop required.
          });
        };
        const abort = () => {
          if (settled || cancelling) return; cancelling = true; uncertain();
          stream.write(JSON.stringify({ op: "cancel", id }) + "\n", error => { if (error) uncertain(); });
        };
        stream.on("error", uncertain);
        stream.on("close", () => { if (!confirmed) uncertain(); });
        stream.on("end", () => { if (!confirmed) uncertain(); });
        stream.on("data", (chunk: Buffer) => {
          if (settled) return;
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += data.length;
          if (size > FRAME_BYTES) { chunks = []; size = 0; abort(); return; }
          chunks.push(data);
          const bytes = Buffer.concat(chunks, size), newline = bytes.indexOf(10);
          if (newline < 0) return;
          try {
            requireBound(newline === bytes.length - 1, "OCR_SUPERVISOR_PROTOCOL_INVALID", 503);
            const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, newline)));
            requireBound(reply && reply.id === id && reply.imageId === imageId && reply.terminated === true &&
              reply.isolation === "fixed-docker-no-mounts-v1" && typeof reply.ok === "boolean", "OCR_SUPERVISOR_TERMINATION_UNCONFIRMED", 503);
            // This envelope is accepted only from the pre-established trusted HOST channel.
            confirmed = true; cancelWatch?.(); cleanup(); settled = true; stream.end();
            if (cancelling || signal.aborted) return reject(new DocumentImportError("OCR_CANCELLED", 499));
            if (!reply.ok) return reject(new DocumentImportError("OCR_SUPERVISED_JOB_FAILED", 422));
            const r = reply.result;
            requireBound(r?.engine === "tesseract" && r.version === version && r.provenance?.rendererVersion === pins.rendererVersion &&
              r.provenance.engineSha256 === pins.engineSha256 && r.provenance.rendererSha256 === pins.rendererSha256 &&
              r.provenance.languageSha256 === pins.languageSha256, "OCR_SUPERVISOR_PIN_MISMATCH", 503);
            resolve(r);
          } catch (error) {
            if (confirmed) { reject(error); return; }
            // Bad envelope never counts as termination proof. Ask host to stop, then watchdog.
            chunks = []; size = 0; abort();
          }
        });
        signal.addEventListener("abort", abort, { once: true });
        dispatched = true;
        stream.write(frame + "\n", error => { if (error) uncertain(); });
        if (signal.aborted) abort();
      });
      // Reuse contract validation here as well as the parent merge. This does NOT execute OCR.
      const fixedResult: OcrAdapter = { engine: "tesseract", version, recognize: async () => result };
      return await invokeOcr(fixedResult, input);
    } finally {
      // Failed channel open may not have dispatched a job, but do not speculate when quarantined.
      if (confirmed || !dispatched && !isImportWorkerQuarantined()) active = false;
    }
  } };
}

/** One supervisor/container job per page. Parent reauthorizes before EVERY recognition,
 * not just once for a multi-page native job. No callback or user key crosses the channel. */
export function createSupervisedOcrExecutor(options: SupervisedOcrOptions): OcrExecutor {
  const pageExecutor = createPageExecutor(options);
  return { [supervised]: true, engine: "tesseract", version: options.version, async recognize(input) {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30000)]);
    let total = 0;
    const pages: Awaited<ReturnType<OcrAdapter["recognize"]>>["pages"] = [];
    let provenance: Awaited<ReturnType<OcrAdapter["recognize"]>>["provenance"] | undefined;
    for (const page of input.pages) {
      signal.throwIfAborted(); await input.assertAuthorized(); signal.throwIfAborted();
      const result = await invokeOcr(pageExecutor, { ...input, signal, pages: [page] });
      for (const item of result.pages) { total += Buffer.byteLength(item.text); pages.push(item); }
      requireBound(total <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413); provenance = result.provenance;
    }
    requireBound(provenance, "OCR_CONTRACT_INVALID");
    await input.assertAuthorized(); signal.throwIfAborted();
    return { engine: "tesseract", version: options.version, pages, provenance };
  } };
}
