import { createHash } from "node:crypto";
import type { MemoryRecord } from "../record/l1-writer.js";
import type { IMemoryStore } from "../store/types.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { currentWorker } from "../state/trusted-worker.js";

const prefix = ".metadata/l1-replacements/";
const safeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export interface L1ReplacementJournal {
  schemaVersion: 1;
  operationId: string;
  state: "PREPARED" | "COMMITTED" | "ROLLED_BACK";
  workerOwned?: boolean;
  recordId: string;
  recordKey: string;
  recordSha256: string;
  targets: Array<{ recordId: string; version: number; updatedAt: string }>;
}
export function replacementRecordHash(record: MemoryRecord): string {
  return createHash("sha256").update(JSON.stringify(record)).digest("hex");
}
export function replacementJournalKey(operationId: string): string {
  if (!safeId.test(operationId)) throw new Error("L1_REPLACEMENT_OPERATION_INVALID");
  return `${prefix}${operationId}.json`;
}
async function readJournal(storage: StorageAdapter, operationId: string): Promise<L1ReplacementJournal | null> {
  const bytes = await storage.readFile(replacementJournalKey(operationId));
  if (bytes === null) return null;
  const journal = JSON.parse(bytes) as L1ReplacementJournal;
  if (journal.schemaVersion !== 1 || journal.operationId !== operationId || !["PREPARED", "COMMITTED", "ROLLED_BACK"].includes(journal.state) || !Array.isArray(journal.targets) || !journal.recordId || !/^[a-f0-9]{64}$/.test(journal.recordSha256)) throw new Error("L1_REPLACEMENT_JOURNAL_INVALID");
  if (!/^records\/\d{4}-\d{2}-\d{2}\.jsonl$/.test(journal.recordKey) || journal.targets.length === 0 || new Set(journal.targets.map(t => t.recordId)).size !== journal.targets.length || journal.targets.some(t => !t || typeof t.recordId !== "string" || !t.recordId || !Number.isSafeInteger(t.version) || t.version < 0 || typeof t.updatedAt !== "string" || !Number.isFinite(Date.parse(t.updatedAt)))) throw new Error("L1_REPLACEMENT_JOURNAL_TARGET_INVALID");
  return journal;
}
export async function writeReplacementJournal(storage: StorageAdapter, journal: L1ReplacementJournal): Promise<void> {
  await currentWorker()?.check();
  await storage.writeFile(replacementJournalKey(journal.operationId), JSON.stringify(journal));
}
/** JSONL contains the immutable history; only a durably committed operation can be replayed. */
export async function isCommittedL1Replacement(storage: StorageAdapter, record: MemoryRecord): Promise<boolean> {
  if (!record.replacementOperationId) return true;
  const journal = await readJournal(storage, record.replacementOperationId);
  if (!journal) throw new Error("L1_REPLACEMENT_JOURNAL_MISSING");
  if (journal.recordId !== record.id || journal.recordSha256 !== replacementRecordHash(record)) throw new Error("L1_REPLACEMENT_RECORD_DIGEST_MISMATCH");
  return journal.state === "COMMITTED";
}
export async function committedReplacementTargets(storage: StorageAdapter): Promise<Set<string>> {
  const targets = new Set<string>();
  for (const file of await storage.readdirNames(prefix, ".json")) {
    const operationId = file.replace(/\.json$/, "");
    const journal = await readJournal(storage, operationId);
    if (!journal) throw new Error("L1_REPLACEMENT_JOURNAL_MISSING");
    if (journal.state === "COMMITTED") {
      await verifyPublishedRecord(storage, journal);
      for (const target of journal.targets) targets.add(target.recordId);
    }
  }
  return targets;
}
async function verifyPublishedRecord(storage: StorageAdapter, journal: L1ReplacementJournal): Promise<void> {
  const shard = await storage.readFile(journal.recordKey);
  if (shard === null) throw new Error("L1_REPLACEMENT_COMMITTED_RECORD_MISSING");
  let found = false;
  for (const line of shard.split("\n").filter(Boolean)) {
    let record: MemoryRecord;
    try { record = JSON.parse(line) as MemoryRecord; } catch { continue; }
    if (record.id === journal.recordId && record.replacementOperationId === journal.operationId && replacementRecordHash(record) === journal.recordSha256) found = true;
  }
  if (!found) throw new Error("L1_REPLACEMENT_COMMITTED_RECORD_MISSING_OR_CORRUPT");
}
/** Run after acquiring the sole writer lock and before exposing a restored store. No external calls, no replay.
 * PREPARED: SQLite may have applied but JSONL is fenced out; undo the store.
 * COMMITTED: JSONL publication is the commit decision; finalize durable SQLite undo state.
 * There is deliberately no claim of a transaction spanning SQLite and object storage. */
export async function recoverL1Replacements(params: { storage: StorageAdapter; store: IMemoryStore }): Promise<number> {
  if (currentWorker()) return 0; // A task-private overlay must never recover another task's operations.
  const { storage, store } = params;
  let recovered = 0;
  for (const file of await storage.readdirNames(prefix, ".json")) {
    const operationId = file.replace(/\.json$/, "");
    const journal = await readJournal(storage, operationId);
    if (!journal || journal.state === "ROLLED_BACK") continue;
    if (!store.getL1Replacement || !store.rollbackL1Replacement || !store.completeL1Replacement) throw new Error("L1_REPLACEMENT_RECOVERY_UNSUPPORTED");
    const status = await store.getL1Replacement(operationId);
    if (journal.state === "COMMITTED") {
      await verifyPublishedRecord(storage, journal);
      if (status && status.status !== "COMMITTED" && !await store.completeL1Replacement(operationId)) throw new Error("L1_REPLACEMENT_FINALIZE_FAILED");
      continue; // A rebuilt store legitimately has no undo operation; JSONL remains authoritative.
    }
    if (journal.workerOwned) throw new Error("L1_REPLACEMENT_WORKER_RECOVERY_REQUIRED");
    if (status?.status === "COMMITTED") throw new Error("L1_REPLACEMENT_COMMIT_DECISION_CONFLICT");
    if (!await store.rollbackL1Replacement(operationId)) throw new Error("L1_REPLACEMENT_RECOVERY_CONFLICT");
    await writeReplacementJournal(storage, { ...journal, state: "ROLLED_BACK" });
    recovered++;
  }
  return recovered;
}
