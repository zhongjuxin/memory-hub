import { DocumentImportError, requireBound } from "./contract.js";

/** Process-wide sticky latch, shared by every route instance/adapter/parser in this process.
 * No reset API: an unconfirmed child may still be alive. Only the external supervisor can
 * stop the whole worker/container and start a clean process. A late close never unlocks it.
 */
let quarantined = false;
let importActive = false;
export const TERMINATION_WAIT_MS = 2000;
export function isImportWorkerQuarantined(): boolean { return quarantined; }
export function assertImportWorkerHealthy(): void {
  requireBound(!quarantined, "IMPORT_WORKER_QUARANTINED_SUPERVISOR_STOP_REQUIRED", 503);
}
export function acquireImportSlot(): void {
  assertImportWorkerHealthy();
  requireBound(!importActive, "IMPORT_CAPACITY_BUSY", 429); importActive = true;
}
export function releaseImportSlot(): void {
  // Do not release the capacity of a possibly live child, even after responding with error.
  if (!quarantined) importActive = false;
}
/** Arm after requesting KILL, not after receiving close. Returning an error on this bounded
 * watchdog does NOT mean termination succeeded. The caller MUST retain child/temp capacity.
 * The optional shorter bound is used by synthetic tests only; never a request selector.
 */
export function watchTermination(onUnconfirmed: (error: DocumentImportError) => void,
  waitMs = TERMINATION_WAIT_MS): () => void {
  requireBound(Number.isInteger(waitMs) && waitMs >= 1 && waitMs <= TERMINATION_WAIT_MS, "INVALID_TERMINATION_BOUND", 503);
  const timer = setTimeout(() => {
    quarantined = true;
    onUnconfirmed(new DocumentImportError("IMPORT_TERMINATION_UNCONFIRMED_SUPERVISOR_STOP_REQUIRED", 503));
  }, waitMs);
  return () => clearTimeout(timer);
}
