import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { WikiService } from "../store/wiki-service.js";
import { deleteSources, withWriteDb } from "../engines/wiki/index-db.js";
import { requireBound, type ConvertedDocument, type DocumentFormat } from "./contract.js";
import { registerReceiptProjections } from "./receipt-citation.js";
import { validateConvertedDocument } from "./validate.js";
import { assertImportWorkerHealthy } from "./worker-safety.js";
export type ImportWikiService = Pick<WikiService, "getById" | "dirFor" | "rawWriteMany" | "rawRead" | "rawLs">;
export interface ImportIdentity { serviceId: string; teamId: string; wikiId: string; actorId: string; ownerId: string; epoch: number;
  operationId: string; expectedVersion: number; filename: string }
export interface ImportReceipt { state: "pending" | "verifying" | "committed" | "quarantined"; fingerprint: string;
  operation_id: string; source: ConvertedDocument["source"]; source_version: number; filename: string; raw_filename: string;
  raw_sha256: string; actor_id: string; owner_user_id: string; auth_epoch: number; converter: string; parser: string;
  locators: ConvertedDocument["units"][number]["locator"][]; warnings: string[]; error?: string;
  pdf?: ConvertedDocument["pdf"]; ocr?: { page: number; provenance: NonNullable<ConvertedDocument["units"][number]["ocr"]> }[] }
function durableFile(path: string, data: string | Uint8Array) {
  const fd = openSync(path, "wx", 0o600); try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}
function syncDir(path: string) { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function atomicJson(dir: string, value: unknown) {
  const tmp = join(dir, "receipt.next"); rmSync(tmp, { force: true }); durableFile(tmp, JSON.stringify(value)); renameSync(tmp, join(dir, "receipt.json")); syncDir(dir);
}
export function importRoot(wiki: ImportWikiService, id: Pick<ImportIdentity, "serviceId" | "teamId" | "wikiId">): string {
  return join(wiki.dirFor(id.serviceId, id.teamId, id.wikiId), "document-imports");
}
export function blockedImports(wiki: ImportWikiService, id: Pick<ImportIdentity, "serviceId" | "teamId" | "wikiId">): boolean {
  const root = importRoot(wiki, id); if (!existsSync(root)) return false;
  for (const name of readdirSync(root)) {
    if (!/^[a-f0-9]{64}$/.test(name)) return true;
    try { if ((JSON.parse(readFileSync(join(root, name, "receipt.json"), "utf8")) as ImportReceipt).state !== "committed") return true; }
    catch { return true; }
  }
  return false;
}
export function operationPath(wiki: ImportWikiService, id: ImportIdentity): string {
  return join(importRoot(wiki, id), createHash("sha256").update(id.operationId).digest("hex"));
}
export function importFingerprint(id: ImportIdentity, source: ConvertedDocument["source"]): string {
  return createHash("sha256").update(JSON.stringify([id.serviceId, id.teamId, id.wikiId, id.actorId, id.operationId,
    id.expectedVersion, id.filename, source.format, source.sha256])).digest("hex");
}
export function findReceipt(wiki: ImportWikiService, id: ImportIdentity): ImportReceipt | undefined {
  const path = operationPath(wiki, id); if (!existsSync(path)) return;
  try { return JSON.parse(readFileSync(join(path, "receipt.json"), "utf8")); }
  catch { requireBound(false, "IMPORT_UNKNOWN_REQUIRES_RECOVERY", 409); }
}
/** Single-writer synchronous local CAS + raw write. Remote Core is expressly NOT in this transaction.
 * Pending/verifying/unknown journals block legacy read/ingest through the mandatory safety hook.
 * Failures retain original bytes/provenance, remove only this import's unique raw source and index.
 */
export async function commitImport(wiki: ImportWikiService, id: ImportIdentity, bytes: Uint8Array, doc: ConvertedDocument,
  assertAuthorized: () => Promise<void>, signal: AbortSignal, requestedFormat: DocumentFormat): Promise<ImportReceipt> {
  assertImportWorkerHealthy();
  doc = validateConvertedDocument(doc, bytes, requestedFormat, "commit");
  const fingerprint = importFingerprint(id, doc.source), prior = findReceipt(wiki, id);
  if (prior) {
    requireBound(prior.fingerprint === fingerprint, "OPERATION_CONFLICT", 409);
    requireBound(prior.state === "committed", "IMPORT_UNKNOWN_REQUIRES_RECOVERY", 409);
    await assertAuthorized(); signal.throwIfAborted();
    requireBound(wiki.rawRead(id.serviceId, id.teamId, id.wikiId, prior.raw_filename) === doc.text, "IMPORT_SOURCE_CHANGED", 409);
    return prior;
  }
  requireBound(!blockedImports(wiki, id), "IMPORT_RECOVERY_REQUIRED", 409);
  await assertAuthorized(); signal.throwIfAborted();
  const dir = operationPath(wiki, id), root = importRoot(wiki, id);
  mkdirSync(root, { recursive: true, mode: 0o700 }); mkdirSync(dir, { mode: 0o700 }); syncDir(root);
  const rawFilename = `document-${createHash("sha256").update(id.operationId).digest("hex")}.txt`;
  const receipt: ImportReceipt = { state: "pending", fingerprint, operation_id: id.operationId, source: doc.source,
    source_version: id.expectedVersion + 1, filename: id.filename, raw_filename: rawFilename,
    raw_sha256: createHash("sha256").update(doc.text).digest("hex"), actor_id: id.actorId, owner_user_id: id.ownerId,
    auth_epoch: id.epoch, converter: doc.converter, parser: doc.parser, locators: doc.units.map(u => u.locator), warnings: doc.warnings, ...(doc.pdf ? { pdf: doc.pdf } : {}),
    ...(doc.units.some(u => u.ocr) ? { ocr: doc.units.filter(u => u.ocr).map(u => ({ page: u.locator.page!, provenance: u.ocr! })) } : {}) };
  let attempted = false;
  try {
    durableFile(join(dir, "original.bin"), bytes); durableFile(join(dir, "converted.txt"), doc.text);
    durableFile(join(dir, "provenance.json"), JSON.stringify({ ...receipt, units: doc.units })); atomicJson(dir, receipt);
    await assertAuthorized(); signal.throwIfAborted();
    // NO await between the authoritative local generation check and synchronous rawWriteMany.
    assertImportWorkerHealthy();
    const row = wiki.getById(id.serviceId, id.wikiId);
    requireBound(row && row.team_id === id.teamId && row.owner_user_id === id.ownerId && row.version === id.expectedVersion,
      "SOURCE_VERSION_CONFLICT", 409);
    requireBound(!["processing", "pending"].includes(row.status), "WIKI_BUSY", 409);
    requireBound(wiki.rawRead(id.serviceId, id.teamId, id.wikiId, rawFilename) === null, "RAW_FILENAME_CONFLICT", 409);
    attempted = true;
    const ack = wiki.rawWriteMany(id.serviceId, id.teamId, id.wikiId, [{ filename: rawFilename, content: doc.text }], id.actorId);
    requireBound(Array.isArray(ack) && ack.length === 1 && ack[0].filename === rawFilename && ack[0].size === Buffer.byteLength(doc.text), "RAW_ACK_INVALID", 503);
    requireBound(wiki.getById(id.serviceId, id.wikiId)?.version === receipt.source_version &&
      wiki.rawRead(id.serviceId, id.teamId, id.wikiId, rawFilename) === doc.text &&
      wiki.rawLs(id.serviceId, id.teamId, id.wikiId)?.some(item => item.filename === rawFilename && item.size === Buffer.byteLength(doc.text)),
    "RAW_PERSISTENCE_INCOMPLETE", 503);
    receipt.state = "verifying"; atomicJson(dir, receipt);
    await assertAuthorized(); signal.throwIfAborted();
    assertImportWorkerHealthy();
    receipt.state = "committed"; atomicJson(dir, receipt);
    // KP-21: register only the server-owned, committed conversion projection.
    // Keep existing live Core scope/epoch checks; this is not a second authority.
    const citationScope = { project: wiki.dirFor(id.serviceId, id.teamId, id.wikiId), serviceId: id.serviceId,
      teamId: id.teamId, wikiId: id.wikiId, ownerId: id.ownerId, actorId: id.actorId, authEpoch: id.epoch };
    await registerReceiptProjections(citationScope, async () => { await assertAuthorized(); return citationScope; });
    return receipt;
  } catch (error) {
    receipt.state = "quarantined"; receipt.error = error instanceof Error ? error.message : "IMPORT_FAILED";
    if (attempted) {
      // No unrelated files are overwritten. A cleanup failure keeps the durable fail-closed gate.
      try { rmSync(join(wiki.dirFor(id.serviceId, id.teamId, id.wikiId), "raw", "sources", rawFilename), { force: true });
        withWriteDb(wiki.dirFor(id.serviceId, id.teamId, id.wikiId), db => deleteSources(db, [rawFilename]));
      } catch { receipt.error += ":ISOLATION_REQUIRES_RECOVERY"; }
    }
    try { atomicJson(dir, receipt); } catch { /* missing/pending journal blocks the entire asset, never ordinary success */ }
    throw error;
  }
}
