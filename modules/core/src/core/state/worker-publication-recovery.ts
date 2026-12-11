import type { DatabaseSync } from "node:sqlite";
import type { WorkerAuthority, WorkerPublicationJournal } from "./worker-candidates.js";
import { readCandidate, saveCandidate, compensateWorkerPublication } from "./worker-candidates.js";
import { commitProfilePublication, rollbackProfilePublication } from "../memory-generation-log/profile-publication.js";
import { assertWorkerCaptureCurrent } from "./trusted-worker.js";

/** Runs from Gateway startup before serving reads. Never regenerates or republishes. */
export function recoverWorkerPublications(authority: WorkerAuthority, memoryDb: DatabaseSync, _store?: {rebuildFtsIndex?:()=>void}): number {
  memoryDb.exec("CREATE TABLE IF NOT EXISTS f2_worker_publication_journal(id TEXT PRIMARY KEY,document_json TEXT NOT NULL)");
  const rows=memoryDb.prepare("SELECT id,document_json FROM f2_worker_publication_journal").all() as Array<{id:string;document_json:string}>;
  let recovered=0;
  for (const row of rows) {
    const candidate=readCandidate(authority.db,row.id);
    const journal=JSON.parse(row.document_json) as WorkerPublicationJournal;
    if (candidate?.state==="approved") {
      // Check current lease for observability, NOT as authority to undo a durable
      // team publication. Personal consent/revocation affects future work only.
      if (candidate.context.captureConsentProof || candidate.context.captureMode==="passive") {
        try {assertWorkerCaptureCurrent(authority,candidate.context);}
        catch (error) {
          authority.db.prepare("INSERT INTO f2_operation_receipts(operation_id,response_json,created_at) VALUES(?,?,?) ON CONFLICT(operation_id) DO NOTHING").run(`worker-approved-consent-revoked:${candidate.id}`,JSON.stringify({candidateId:candidate.id,decision:"KEEP_APPROVED_ROLLFORWARD",reason:error instanceof Error?error.message:"WORKER_CAPTURE_CONSENT_REVOKED"}),new Date().toISOString());
        }
      }
      if (journal.profilePublicationId && journal.profileRoot) commitProfilePublication(journal.profileRoot,journal.profilePublicationId);
      memoryDb.prepare("DELETE FROM f2_worker_publication_journal WHERE id=?").run(row.id);
      continue;
    }
    let interruptedReason="WORKER_PUBLICATION_INTERRUPTED";
    if (candidate) {
      try {assertWorkerCaptureCurrent(authority,candidate.context);}
      catch (error) {interruptedReason=error instanceof Error?error.message:"WORKER_CAPTURE_CONSENT_REVOKED";}
    }
    memoryDb.exec("BEGIN IMMEDIATE");
    try {
      compensateWorkerPublication(memoryDb,journal);
      if (journal.profilePublicationId && journal.profileRoot) rollbackProfilePublication(journal.profileRoot,journal.profilePublicationId);
      if(memoryDb.prepare("SELECT 1 FROM sqlite_master WHERE name='f2_memory_worker_outbox'").get()) memoryDb.prepare("DELETE FROM f2_memory_worker_outbox WHERE id=?").run(`approval:${row.id}`);
      // Marker + DB undo commit together. Files use before/expected CAS, not DB/FS atomicity.
      memoryDb.prepare("DELETE FROM f2_worker_publication_journal WHERE id=?").run(row.id);
      memoryDb.exec("COMMIT");
      if(candidate) {candidate.state="quarantined";candidate.version++;candidate.error=interruptedReason;saveCandidate(authority.db,candidate);}
      recovered++;
    } catch(error) {
      memoryDb.exec("ROLLBACK");
      if(candidate) {candidate.state="quarantined";candidate.version++;candidate.error=error instanceof Error?error.message:"WORKER_PUBLICATION_RECOVERY_FAILED";saveCandidate(authority.db,candidate);}
      // Retain journal and fail startup closed rather than overwrite concurrent work
      // or pretend a legacy journal without vectors can restore the old record.
      throw error;
    }
  }
  return recovered;
}
