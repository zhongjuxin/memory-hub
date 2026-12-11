import { spawn } from "node:child_process";
import { DocumentImportError, requireBound } from "./contract.js";
import { assertImportWorkerHealthy, watchTermination } from "./worker-safety.js";

/** Isolated-test local runner, NOT a production sandbox. No inherited environment or shell.
 * KILL + close/drain/reap has a hard 2s bound. Unconfirmed termination quarantines the entire
 * import worker; a late close cannot reset it. External supervisor must stop the worker.
 */
export async function runOcrProcess(binary: string, args: readonly string[], input: Uint8Array, options: {
  signal: AbortSignal; cwd: string; env: NodeJS.ProcessEnv; maxOutputBytes: number; timeoutMs: number;
  captureStderr?: boolean;
}): Promise<Buffer> {
  assertImportWorkerHealthy(); options.signal.throwIfAborted();
  requireBound(binary.startsWith("/") && options.maxOutputBytes > 0 && options.timeoutMs > 0, "OCR_PROCESS_CONFIG", 503);
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], { cwd: options.cwd, env: options.env,
      shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = []; let size = 0, stderrSize = 0, failure: Error | undefined, settled = false;
    let cancelWatch: (() => void) | undefined;
    const cleanup = () => { clearTimeout(timer); options.signal.removeEventListener("abort", cancel); };
    const kill = () => {
      if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
      child.stdin.destroy();
    };
    const awaitTermination = () => {
      cancelWatch ??= watchTermination(error => {
        if (settled) return; settled = true; cleanup(); reject(error);
        // Pipes/child remain owned and drained; no temp cleanup or capacity release is safe.
      });
    };
    const stop = (error: Error) => {
      if (settled) return;
      failure ??= error; awaitTermination(); kill();
    };
    const cancel = () => stop(new DocumentImportError("OCR_CANCELLED", 499));
    const timer = setTimeout(() => stop(new DocumentImportError("OCR_PROCESS_TIMEOUT", 408)), options.timeoutMs);
    options.signal.addEventListener("abort", cancel, { once: true });
    child.once("error", () => stop(new DocumentImportError("OCR_PROCESS_START_FAILED", 503)));
    // Exit without close can mean descendant-held pipes; bound that wait as well.
    child.once("exit", () => { if (!settled) { awaitTermination(); kill(); } });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") stop(new DocumentImportError("OCR_INPUT_PIPE_FAILED", 422));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > options.maxOutputBytes) stop(new DocumentImportError("OCR_PROCESS_OUTPUT_LIMIT", 413));
      else if (!failure && !settled) chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrSize += chunk.length;
      if (options.captureStderr) {
        size += chunk.length;
        if (size > options.maxOutputBytes) stop(new DocumentImportError("OCR_PROCESS_OUTPUT_LIMIT", 413));
        else if (!failure && !settled) chunks.push(chunk);
      }
      if (stderrSize > 64 * 1024) stop(new DocumentImportError("OCR_DIAGNOSTIC_LIMIT", 413));
    });
    child.once("close", (code, signal) => {
      cancelWatch?.(); cleanup(); if (settled) return; settled = true;
      if (failure) reject(failure);
      else if (code !== 0 || signal) reject(new DocumentImportError("OCR_PROCESS_FAILED", 422));
      else resolve(Buffer.concat(chunks, size));
    });
    if (options.signal.aborted) cancel(); else child.stdin.end(input);
  });
}
