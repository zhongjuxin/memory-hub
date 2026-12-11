import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DocumentImportError, LIMITS, requireBound, type ConvertedDocument, type DocumentFormat } from "./contract.js";
import { validateConvertedDocument } from "./validate.js";
import { assertImportWorkerHealthy, watchTermination } from "./worker-safety.js";
/** Parser credentials/env isolation unchanged. Validate request-bound IPC, KILL then bounded
 * close/reap wait. Unconfirmed termination permanently quarantines process-wide capacity. */
export function convertIsolated(bytes: Uint8Array, format: DocumentFormat, options: {
  pdfModulePath?: string; signal: AbortSignal; timeoutMs?: number; childPath?: string; execArgv?: string[];
}): Promise<ConvertedDocument> {
  assertImportWorkerHealthy();
  requireBound(bytes.length > 0 && bytes.length <= LIMITS.inputBytes, "INPUT_LIMIT", 413);
  options.signal.throwIfAborted();
  const ms = options.timeoutMs ?? LIMITS.timeoutMs;
  requireBound(ms >= 1 && ms <= LIMITS.timeoutMs, "INVALID_TIMEOUT", 400);
  return new Promise((resolve, reject) => {
    const child = fork(options.childPath ?? fileURLToPath(new URL("./parser-child.mjs", import.meta.url)), [], {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", DOTENV_CONFIG_PATH: "/dev/null" },
      execArgv: [...(options.execArgv ?? []), "--max-old-space-size=192"], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let stopped = false, settled = false, failure: Error | undefined, result: ConvertedDocument | undefined;
    let cancelWatch: (() => void) | undefined;
    const cleanup = () => { clearTimeout(timer); options.signal.removeEventListener("abort", cancel); };
    const stop = (error?: Error, value?: ConvertedDocument) => {
      if (stopped || settled) return; stopped = true; failure = error; result = value;
      cancelWatch = watchTermination(error => {
        if (settled) return; settled = true; cleanup(); reject(error);
        // Retain the child handle/listener and process-wide slot until supervisor stops process.
      });
      child.kill("SIGKILL");
    };
    const cancel = () => {
      failure = new DocumentImportError("IMPORT_CANCELLED", 499);
      if (!stopped) stop(failure); else child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(new DocumentImportError("PARSER_TIMEOUT", 408)), ms);
    options.signal.addEventListener("abort", cancel, { once: true });
    child.once("error", () => stop(new DocumentImportError("PARSER_START_FAILED", 503)));
    child.once("close", () => {
      cancelWatch?.(); cleanup(); if (settled) return; settled = true;
      if (failure) reject(failure);
      else if (result && !options.signal.aborted) resolve(result);
      else reject(new DocumentImportError(options.signal.aborted ? "IMPORT_CANCELLED" : "PARSER_EXIT_WITHOUT_RESULT", 422));
    });
    child.once("message", (message: unknown) => {
      try {
        requireBound(message && typeof message === "object" && !Array.isArray(message), "PARSER_MESSAGE_INVALID");
        const m = message as Record<string, unknown>;
        requireBound(Buffer.byteLength(JSON.stringify(m)) <= LIMITS.outputBytes * 4, "PARSER_RESULT_LIMIT", 413);
        if (m.ok === false) {
          requireBound(typeof m.code === "string" && /^[A-Z0-9_]{1,100}$/.test(m.code) &&
            typeof m.status === "number" && [400, 408, 413, 415, 422, 503].includes(m.status), "PARSER_MESSAGE_INVALID");
          return stop(new DocumentImportError(m.code, m.status));
        }
        requireBound(m.ok === true && Object.keys(m).every(key => ["ok", "result"].includes(key)), "PARSER_MESSAGE_INVALID");
        stop(undefined, validateConvertedDocument(m.result, bytes, format, "parser"));
      } catch (error) {
        stop(error instanceof DocumentImportError ? error : new DocumentImportError("PARSER_SCHEMA_INVALID"));
      }
    });
    if (options.signal.aborted) cancel();
    else child.send({ bytes: Buffer.from(bytes).toString("base64"), format, pdfModulePath: options.pdfModulePath },
      error => { if (error) stop(new DocumentImportError("PARSER_INPUT_FAILED", 503)); });
  });
}
