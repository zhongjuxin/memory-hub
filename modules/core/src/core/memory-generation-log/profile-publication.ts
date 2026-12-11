import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { ListEntry } from "../storage/types.js";
import type { IMemoryStore } from "../store/types.js";
import type { MemoryGenerationRefRecord } from "./types.js";
export interface ProfileRefUndo { generationRefId: string; before: MemoryGenerationRefRecord | null; after: MemoryGenerationRefRecord }

const bypass = new AsyncLocalStorage<boolean>();
export function withProfilePublicationBypass<T>(fn: () => T): T { return bypass.run(true, fn); }
const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const journalKey = ".metadata/profile-publications/current.json";
export interface ProfilePublicationChange { key: string; before: Buffer | null; after: Buffer | null }
interface EncodedChange { key: string; before: string | null; after: string | null; beforeHash: string | null; afterHash: string | null }
interface Journal { schemaVersion: 1; id: string; state: "PREPARED" | "COMMITTED" | "ROLLED_BACK"; changes: EncodedChange[]; workerOwned?: boolean; refsUndo?: ProfileRefUndo[] }
function safePath(root: string, key: string): string {
  if (!key || key.startsWith("/") || key.includes("\\") || key.includes("\0") || key.split("/").includes("..")) throw new Error("PROFILE_PUBLICATION_PATH_INVALID");
  const absRoot = path.resolve(root); const target = path.resolve(root, key);
  if (fs.existsSync(absRoot) && fs.lstatSync(absRoot).isSymbolicLink()) throw new Error("PROFILE_PUBLICATION_SYMLINK_INVALID");
  if (fs.existsSync(target) && fs.statSync(target).isFile() && fs.statSync(target).nlink !== 1) throw new Error("PROFILE_PUBLICATION_HARDLINK_INVALID");
  if (!target.startsWith(absRoot + path.sep)) throw new Error("PROFILE_PUBLICATION_PATH_INVALID");
  for (let current = target; current !== absRoot; current = path.dirname(current)) if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error("PROFILE_PUBLICATION_SYMLINK_INVALID");
  return target;
}
function bytesAt(target: string): Buffer | null { try { return fs.readFileSync(target); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } }
function equal(a: Buffer | null, b: Buffer | null): boolean { return a === null || b === null ? a === b : a.equals(b); }
function decode(value: string | null): Buffer | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 32 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error("PROFILE_PUBLICATION_BASE64_INVALID");
  return Buffer.from(value, "base64");
}
function atomicWrite(target: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, target);
  const parent = fs.openSync(path.dirname(target), "r");
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}
function readJournal(root: string, readBytes: (target: string) => Buffer | null = bytesAt): Journal | null {
  const raw = readBytes(safePath(root, journalKey));
  if (raw === null) return null;
  let journal: Journal;
  try { journal = JSON.parse(raw.toString("utf8")) as Journal; } catch { throw new Error("PROFILE_PUBLICATION_JOURNAL_CORRUPT"); }
  if (journal.schemaVersion !== 1 || !/^[a-f0-9-]{36}$/.test(journal.id) || !["PREPARED", "COMMITTED", "ROLLED_BACK"].includes(journal.state) || !Array.isArray(journal.changes) || journal.changes.length > 10000 || new Set(journal.changes.map(c => c.key)).size !== journal.changes.length) throw new Error("PROFILE_PUBLICATION_JOURNAL_INVALID");
  for (const change of journal.changes) {
    safePath(root, change.key);
    if (change.key.startsWith(".metadata/profile-publications/") || !(change.before === null || typeof change.before === "string") || !(change.after === null || typeof change.after === "string")) throw new Error("PROFILE_PUBLICATION_JOURNAL_INVALID");
    if ((change.before === null ? null : hash(decode(change.before)!)) !== change.beforeHash || (change.after === null ? null : hash(decode(change.after)!)) !== change.afterHash) throw new Error("PROFILE_PUBLICATION_JOURNAL_DIGEST_INVALID");
  }
  return journal;
}
function save(root: string, journal: Journal): void {
  // Archive immutable decisions; the bounded current pointer is the only per-read lookup.
  const historyPath = safePath(root, `.metadata/profile-publications/history/${journal.id}-${journal.state}.json`);
  const bytes = Buffer.from(JSON.stringify(journal));
  const existing = bytesAt(historyPath);
  if (existing !== null && !existing.equals(bytes)) throw new Error("PROFILE_PUBLICATION_HISTORY_CONFLICT");
  if (existing === null) atomicWrite(historyPath, bytes);
  atomicWrite(safePath(root, journalKey), Buffer.from(JSON.stringify(journal)));
}
export function prepareProfilePublication(root: string, changes: ProfilePublicationChange[], options?: { workerOwned?: boolean; refsUndo?: ProfileRefUndo[] }): string {
  if (changes.length === 0 || changes.length > 10000 || new Set(changes.map(c => c.key)).size !== changes.length || changes.reduce((n, c) => n + (c.before?.length ?? 0) + (c.after?.length ?? 0), 0) > 16 * 1024 * 1024) throw new Error("PROFILE_PUBLICATION_CHANGES_INVALID_OR_TOO_LARGE");
  const current = readJournal(root);
  if (current?.state === "PREPARED") throw new Error("PROFILE_PUBLICATION_ALREADY_PREPARED");
  const encoded = changes.map(c => {
    const actual = bytesAt(safePath(root, c.key));
    if (!equal(actual, c.before)) throw new Error("PROFILE_PUBLICATION_BASE_CONFLICT");
    return { key: c.key, before: c.before?.toString("base64") ?? null, after: c.after?.toString("base64") ?? null, beforeHash: c.before ? hash(c.before) : null, afterHash: c.after ? hash(c.after) : null };
  });
  const journal: Journal = { schemaVersion: 1, id: randomUUID(), state: "PREPARED", changes: encoded, ...(options?.workerOwned ? { workerOwned: true } : {}), ...(options?.refsUndo?.length ? { refsUndo: options.refsUndo } : {}) };
  save(root, journal);
  return journal.id;
}
export function commitProfilePublication(root: string, id: string): void {
  const journal = readJournal(root);
  if (!journal || journal.id !== id || journal.state === "ROLLED_BACK") throw new Error("PROFILE_PUBLICATION_DECISION_CONFLICT");
  for (const change of journal.changes) if (!equal(bytesAt(safePath(root, change.key)), decode(change.after))) throw new Error("PROFILE_PUBLICATION_AFTER_CONFLICT");
  if (journal.state === "COMMITTED") return;
  save(root, { ...journal, state: "COMMITTED" });
}
export function rollbackProfilePublication(root: string, id: string): void {
  const journal = readJournal(root);
  if (!journal || journal.id !== id || journal.state === "COMMITTED") throw new Error("PROFILE_PUBLICATION_DECISION_CONFLICT");
  if (journal.state === "ROLLED_BACK") return;
  // Verify ALL keys first; never partially compensate over another writer.
  for (const change of journal.changes) {
    const actual = bytesAt(safePath(root, change.key));
    if (!equal(actual, decode(change.before)) && !equal(actual, decode(change.after))) throw new Error("PROFILE_PUBLICATION_ROLLBACK_CONFLICT");
  }
  for (const change of journal.changes) {
    const target = safePath(root, change.key);
    if (change.before === null) { if (fs.existsSync(target)) fs.unlinkSync(target); }
    else atomicWrite(target, decode(change.before)!);
  }
  save(root, { ...journal, state: "ROLLED_BACK" });
}
/** Acquire sole-writer ownership first; run before starting listeners. Never reruns a model. */
export function recoverProfilePublications(root: string, store?: IMemoryStore): number {
  const journal = readJournal(root);
  if (!journal) return 0;
  if (journal.state === "PREPARED") {
    if (journal.workerOwned) throw new Error("PROFILE_PUBLICATION_WORKER_RECOVERY_REQUIRED");
    if (journal.refsUndo?.length) {
      if (!store?.restoreMemoryGenerationRefsAtomic) throw new Error("PROFILE_PUBLICATION_REFS_UNDO_REQUIRED");
      const result = store.restoreMemoryGenerationRefsAtomic(journal.refsUndo);
      if (typeof result !== "boolean") throw new Error("PROFILE_PUBLICATION_SYNC_REFS_UNDO_REQUIRED");
      if (!result) throw new Error("PROFILE_PUBLICATION_REFS_UNDO_CONFLICT");
    }
    rollbackProfilePublication(root, journal.id); return 1;
  }
  if (journal.state === "COMMITTED") for (const change of journal.changes) if (!equal(bytesAt(safePath(root, change.key)), decode(change.after))) throw new Error("PROFILE_PUBLICATION_COMMITTED_HASH_MISMATCH");
  return 0;
}
export function readProfilePublicationView(root: string, key: string, readBytes?: (target: string) => Buffer | null): { gated: boolean; bytes: Buffer | null } {
  if (bypass.getStore() || key.startsWith(".metadata/profile-publications/")) return { gated: false, bytes: null };
  const journal = readJournal(root, readBytes);
  const change = journal?.changes.find(c => c.key === key);
  if (!change || journal?.state !== "PREPARED") return { gated: false, bytes: null };
  return { gated: true, bytes: decode(change.before) };
}
export function assertProfilePublicationWritable(root: string, key: string): void {
  if (bypass.getStore() || key.startsWith(".metadata/profile-publications/")) return;
  const journal = readJournal(root);
  if (journal?.state === "PREPARED" && journal.changes.some(c => c.key === key)) throw new Error("PROFILE_PUBLICATION_WRITE_FENCED");
}
export function listProfilePublicationView(root: string, prefix: string, entries: ListEntry[], recursive: boolean, readBytes?: (target: string) => Buffer | null): ListEntry[] {
  if (bypass.getStore() || prefix.startsWith(".metadata/profile-publications/")) return entries;
  const journal = readJournal(root, readBytes);
  if (journal?.state !== "PREPARED") return entries;
  const result = new Map(entries.map(e => [e.key, e]));
  // Remove all affected physical files (including folded new-only directories), then
  // reconstruct their prepublication view. Unaffected directories retain their entries.
  const affected = journal.changes.filter(c => c.key.startsWith(prefix));
  for (const change of affected) {
    if (recursive) result.delete(change.key);
    else {
      const slash = prefix.lastIndexOf("/"); const dir = slash >= 0 ? prefix.slice(0, slash + 1) : "";
      const rest = change.key.slice(dir.length); const first = rest.split("/")[0];
      const folded = rest.includes("/") ? `${dir}${first}/` : change.key;
      if (folded.endsWith("/")) {
        const rawDir = safePath(root, folded); let hasUnchanged = false;
        if (fs.existsSync(rawDir)) {
          const walk = (dirPath: string, rel: string): void => { for (const item of fs.readdirSync(dirPath, { withFileTypes: true })) { const key = `${rel}${item.name}`; if (item.isDirectory()) walk(path.join(dirPath, item.name), `${key}/`); else if (!journal.changes.some(c => c.key === key) && !key.endsWith(".meta.json")) hasUnchanged = true; } };
          walk(rawDir, folded);
        }
        if (!hasUnchanged) result.delete(folded);
      } else result.delete(folded);
    }
  }
  for (const change of affected) if (change.before !== null) {
    const slash = prefix.lastIndexOf("/"); const dir = slash >= 0 ? prefix.slice(0, slash + 1) : "";
    const rest = change.key.slice(dir.length); const folded = !recursive && rest.includes("/") ? `${dir}${rest.split("/")[0]}/` : change.key;
    result.set(folded, { key: folded, size: folded.endsWith("/") ? 0 : decode(change.before)!.length, lastModified: new Date(0), isDirectory: folded.endsWith("/") });
  }
  return [...result.values()];
}
