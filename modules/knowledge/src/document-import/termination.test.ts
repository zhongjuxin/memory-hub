import { test } from "node:test";
import assert from "node:assert/strict";
import { acquireImportSlot, releaseImportSlot, isImportWorkerQuarantined, watchTermination, assertImportWorkerHealthy } from "./worker-safety.js";

// Intentional irreversible latch test. Run this file in its own node --test process.
// No live child is leaked: simulate missing termination notification, not an unkillable PID.
// Native subprocess actual kill/reap tests remain in ocr.test.ts. All NOT_RUN in stage.
test("unconfirmed termination has bounded watchdog, sticky quarantine and retained global slot", async () => {
  acquireImportSlot(); const started = Date.now();
  let lateClose!: () => void;
  const failure = await new Promise<Error>(resolve => { lateClose = watchTermination(resolve, 25); });
  assert.match(failure.message, /IMPORT_TERMINATION_UNCONFIRMED_SUPERVISOR_STOP_REQUIRED/);
  assert.ok(Date.now() - started < 2000);
  assert.equal(isImportWorkerQuarantined(), true);
  releaseImportSlot();
  assert.throws(acquireImportSlot, /IMPORT_WORKER_QUARANTINED_SUPERVISOR_STOP_REQUIRED/);
  lateClose(); // A late close must never clear the quarantine or release capacity.
  assert.equal(isImportWorkerQuarantined(), true);
  assert.throws(assertImportWorkerHealthy, /IMPORT_WORKER_QUARANTINED_SUPERVISOR_STOP_REQUIRED/);
});
