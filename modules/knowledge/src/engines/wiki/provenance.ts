/* KP-21/KP-25: local immutable evidence and durable fail-closed withdrawal.
 * No public hash-addressed read API. Callers MUST authorize service/end-user/asset
 * status/current auth epoch before resolving a citation. This is not a Core ACL.
 * The filesystem journal and index.db are NOT one atomic transaction.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { buildPage, parseFrontmatter } from "./ingest-v2/frontmatter.js";

export class ProvenanceError extends Error { readonly status = 503; }
export const digest = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");
export interface EvidenceRange { source: string; revision: string; start: number; end: number }
export interface ClaimInput { start: number; end: number; evidence: EvidenceRange[] }
export interface Claim extends ClaimInput { id: string }
export interface PageRevision { path: string; revision: string; bodyHash: string; claims: Claim[]; complete: true }
interface SourceRevision { revision: string; locators: unknown[] }
interface State {
  schema: 1; sources: Record<string, SourceRevision>; pages: Record<string, PageRevision>;
  tombstones: Record<string, { at: string; reason: string; revision?: string; operation_id?: string }>;
  quarantined: Record<string, string>;
  pageTombstones?: Record<string, { at: string; operation_id: string; revision: string | null }>;
  pending?: { token: string; reason: string };
}
const root = (project: string) => join(project, ".llm-wiki", "provenance-v1");
const statePath = (project: string) => join(root(project), "state.json");
const empty = (): State => ({ schema: 1, sources: {}, pages: {}, tombstones: {}, quarantined: {} });
export function canonicalSource(filename: string): string {
  if (typeof filename !== "string" || !filename || filename.includes("\\") || filename.includes("\0") || filename.startsWith("/") || filename.split("/").some(p => !p || p === "." || p === "..")) throw new ProvenanceError("invalid canonical source path");
  return filename;
}
export function canonicalPage(ref: string): string {
  const p = canonicalSource(ref.replace(/^wiki\//, ""));
  return `wiki/${p.endsWith(".md") ? p : p + ".md"}`;
}
function safeFile(project: string, rel: string): string {
  const base = resolve(project), path = resolve(base, rel);
  if (!path.startsWith(base + "/")) throw new ProvenanceError("path outside project");
  let cursor = base;
  for (const part of relative(base, path).split("/")) {
    cursor = join(cursor, part);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) throw new ProvenanceError("symlink evidence path denied");
  }
  return path;
}
function syncDir(path: string): void { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function durableWrite(path: string, bytes: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path); syncDir(dirname(path));
}
function load(project: string): State {
  const path = statePath(project);
  if (!existsSync(path)) {
    // A created store losing its manifest must not silently become a fresh store.
    if (existsSync(join(root(project), "initialized"))) throw new ProvenanceError("provenance manifest missing; recovery required");
    return empty();
  }
  try {
    const env = JSON.parse(readFileSync(path, "utf8"));
    if (digest(JSON.stringify(env.state)) !== env.sha256 || env.state.schema !== 1 || !env.state.sources || !env.state.pages || !env.state.tombstones || !env.state.quarantined) throw new Error("invalid state");
    return env.state;
  } catch { throw new ProvenanceError("provenance manifest corrupt; recovery required"); }
}
function save(project: string, state: State): void {
  mkdirSync(root(project), { recursive: true });
  // Marker is durable before first manifest; interrupted initialization fails closed.
  if (!existsSync(join(root(project), "initialized"))) durableWrite(join(root(project), "initialized"), "1\n");
  durableWrite(statePath(project), JSON.stringify({ state, sha256: digest(JSON.stringify(state)) }));
}
function putBlob(project: string, content: Buffer | string): string {
  const hash = digest(content), path = join(root(project), "objects", hash);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) { if (digest(readFileSync(path)) !== hash) throw new ProvenanceError("immutable revision tampered"); return hash; }
  const fd = openSync(path, "wx", 0o400);
  try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(dirname(path)); return hash;
}
function storePageRecord(project: string, record: PageRevision): void {
  const bytes = JSON.stringify(record); putBlob(project, bytes);
  const path = join(root(project), "revisions", digest(record.path), record.revision + ".json");
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) { if (readFileSync(path, "utf8") !== bytes) throw new ProvenanceError("immutable page binding conflict"); return; }
  const fd = openSync(path, "wx", 0o400);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(dirname(path));
}
function blob(project: string, hash: string): Buffer {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new ProvenanceError("invalid revision");
  try { const bytes = readFileSync(join(root(project), "objects", hash)); if (digest(bytes) !== hash) throw new Error(); return bytes; }
  catch { throw new ProvenanceError("immutable revision missing or tampered"); }
}
function ready(s: State): void { if (s.pending) throw new ProvenanceError(`recovery required: ${s.pending.reason}`); }
export function assertProjectReadable(project: string): void { ready(load(project)); }
/** Persist observed page bytes without inventing claim bindings. Call before overwrite. */
export function snapshotPageRevision(project: string, content: string): string { return putBlob(project, content); }
export function beginMutation(project: string, reason: string): string {
  return beginMutationWithToken(project, reason, randomUUID());
}
/** Internal journal owners persist their token BEFORE creating the durable fence.
 * This never adopts an existing pending mutation, even when its token matches. */
export function beginMutationWithToken(project: string, reason: string, token: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(token)) throw new ProvenanceError('invalid mutation token');
  const s = load(project); ready(s); s.pending = { token, reason }; save(project, s); return token;
}
/** Only after files AND the derived SQLite index have been durably synchronized.
 * Failure leaves the journal. Recovery must redo synchronization, not clear blindly. */
export function finishMutation(project: string, token: string): void {
  const s = load(project); if (s.pending?.token !== token) throw new ProvenanceError("mutation token mismatch"); delete s.pending; save(project, s);
}
export function pendingMutation(project: string): { token: string; reason: string } | undefined { return load(project).pending; }
/** Internal governed-write recovery state. Never exposed by an HTTP read API. */
export function captureEditProvenance(project: string): string { const s = load(project); ready(s); return JSON.stringify(s); }
export function restoreEditProvenance(project: string, snapshot: string, token: string): void {
  const current = load(project);
  if (current.pending?.token !== token) throw new ProvenanceError('edit recovery token mismatch');
  const saved = JSON.parse(snapshot) as State;
  if (saved.schema !== 1 || saved.pending || !saved.sources || !saved.pages || !saved.tombstones || !saved.quarantined) throw new ProvenanceError('invalid edit recovery snapshot');
  save(project, { ...saved, pending: current.pending });
}
export function sourceRevisionInEdit(project: string, filename: string, content: string, token: string): string {
  const name = canonicalSource(filename), s = load(project);
  if (s.pending?.token !== token || s.pending.reason !== 'governed-edit-recovery') throw new ProvenanceError('edit mutation token required');
  if (s.tombstones[name]) throw new ProvenanceError('source withdrawn');
  const revision = putBlob(project, content); s.sources[name] = { revision, locators: [] }; save(project, s); return revision;
}
export interface TombstoneSnapshot { source: string; revision: string | null; operation_id: string | null; withdrawn_at: string }
/** Validated lifecycle metadata only; no private locator/receipt/credential payload. */
export function snapshotTombstones(project: string): TombstoneSnapshot[] {
  const s = load(project);
  return Object.keys(s.tombstones).sort().map(source => {
    canonicalSource(source); const t = s.tombstones[source];
    if (typeof t.at !== "string" || !Number.isFinite(Date.parse(t.at)) || (t.revision !== undefined && !/^[a-f0-9]{64}$/.test(t.revision)) || (t.operation_id !== undefined && !/^[a-zA-Z0-9-]{1,100}$/.test(t.operation_id))) throw new ProvenanceError("invalid tombstone metadata");
    return { source, revision: t.revision ?? null, operation_id: t.operation_id ?? null, withdrawn_at: t.at };
  });
}
export function tombstonedSources(project: string): string[] { return snapshotTombstones(project).map(t => t.source); }
/** Governed writer only: call after beginMutation and before overwriting bytes.
 * The journal token is NOT a public authorization credential. No tombstone or
 * quarantine can be cleared by editing; immutable historical bindings remain. */
export function detachCurrentPageBinding(project: string, ref: string, token: string): void {
  const s = load(project), path = canonicalPage(ref);
  if (s.pending?.token !== token) throw new ProvenanceError("current mutation token required");
  if (s.pageTombstones?.[path] || s.quarantined[path]) throw new ProvenanceError("withdrawn/quarantined page cannot be edited into publication");
  if (s.pages[path]) { delete s.pages[path]; save(project, s); }
}
export function beginPageWithdrawal(project: string, refs: string[]): string {
  const s = load(project); ready(s); const token = randomUUID();
  s.pending = { token, reason: "page-withdrawal-files-pending" }; s.pageTombstones ??= {};
  for (const ref of refs) {
    const path = canonicalPage(ref);
    const full = safeFile(project, path);
    const revision = existsSync(full) ? putBlob(project, readFileSync(full)) : s.pages[path]?.revision ?? null;
    s.pageTombstones[path] = { at: new Date().toISOString(), operation_id: token, revision };
  }
  save(project, s); return token;
}
export function pageWithdrawalFilesComplete(project: string, token: string): void {
  const s = load(project);
  if (s.pending?.token !== token || s.pending.reason !== "page-withdrawal-files-pending") throw new ProvenanceError("page withdrawal phase mismatch");
  s.pending.reason = "page-withdrawal-index-recovery"; save(project, s);
}
export function withdrawalFilesComplete(project: string, token: string): void {
  const s = load(project);
  if (s.pending?.token !== token || s.pending.reason !== "source-withdrawal-files-pending") throw new ProvenanceError("withdrawal phase mismatch");
  s.pending.reason = "source-withdrawal-index-recovery"; save(project, s);
}
export function sourceRevision(project: string, filename: string, content: Buffer | string, locators: unknown[] = []): string {
  const name = canonicalSource(filename), s = load(project); ready(s);
  if (s.tombstones[name]) throw new ProvenanceError("source withdrawn; explicit new source identity required");
  const revision = putBlob(project, content);
  putBlob(project, JSON.stringify({ source: name, revision, locators }));
  s.sources[name] = { revision, locators }; save(project, s); return revision;
}
export function assertSourceReadable(project: string, filename: string): void {
  const name = canonicalSource(filename), s = load(project); ready(s);
  safeFile(project, `raw/sources/${name}`);
  if (s.tombstones[name]) throw new ProvenanceError("source withdrawn");
}
/** Internal promotion verifier only. Never clears the fence or grants a public read. */
export function assertSourceInPromotion(project: string, filename: string, token: string): void {
  const name = canonicalSource(filename), s = load(project);
  if (!token || s.pending?.token !== token || s.pending.reason !== "published-page-promotion") throw new ProvenanceError("exact promotion mutation token required");
  safeFile(project, `raw/sources/${name}`);
  if (s.tombstones[name]) throw new ProvenanceError("source withdrawn");
}
function pageAllowed(project: string, path: string, s: State): void {
  if (s.pageTombstones?.[path]) throw new ProvenanceError("page withdrawn");
  if (s.quarantined[path]) throw new ProvenanceError("page quarantined pending verified rebuild");
  const binding = s.pages[path];
  const content = readFileSync(safeFile(project, path), "utf8");
  if (binding && digest(content) !== binding.revision) throw new ProvenanceError("page revision changed; binding invalid");
  const declared = parseFrontmatter(content).frontmatter.sources;
  const names = Array.isArray(declared) ? declared.filter((x): x is string => typeof x === "string") : [];
  if (Object.keys(s.tombstones).length && !binding && !names.length && !["wiki/schema.md", "wiki/purpose.md"].includes(path)) throw new ProvenanceError("unbound derived page after withdrawal");
  if (names.some(x => Object.keys(s.tombstones).some(t => x === t || (!x.includes("/") && t.split("/").pop() === x)))) throw new ProvenanceError("page references withdrawn source");
  if (binding) {
    blob(project, digest(JSON.stringify(binding)));
    blob(project, binding.revision);
    const body = Buffer.from(parseFrontmatter(content).body);
    if (digest(body) !== binding.bodyHash) throw new ProvenanceError("page body binding changed");
    for (const c of binding.claims) for (const e of c.evidence) verifyEvidence(project, e, range(body, c.start, c.end), s, true);
  }
}
export function assertPageReadable(project: string, ref: string): void { const s = load(project); ready(s); pageAllowed(project, canonicalPage(ref), s); }
export function pageIsReadable(project: string, ref: string): boolean { try { assertPageReadable(project, ref); return true; } catch { return false; } }
function range(bytes: Buffer, start: number, end: number): Buffer {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > bytes.length) throw new ProvenanceError("invalid UTF8 byte range");
  const part = bytes.subarray(start, end);
  if (!Buffer.from(part.toString("utf8"), "utf8").equals(part)) throw new ProvenanceError("offset splits UTF8 codepoint"); return part;
}
function verifyEvidence(project: string, e: EvidenceRange, text: Buffer, s: State, current: boolean): void {
  canonicalSource(e.source);
  if (s.tombstones[e.source]) throw new ProvenanceError("source withdrawn");
  if (!s.sources[e.source] || (current && s.sources[e.source].revision !== e.revision)) throw new ProvenanceError("source revision is not current registered evidence");
  const bytes = blob(project, e.revision);
  if (!range(bytes, e.start, e.end).equals(text)) throw new ProvenanceError("claim does not match immutable source passage");
  if (current && digest(readFileSync(safeFile(project, `raw/sources/${e.source}`))) !== e.revision) throw new ProvenanceError("current source differs from registered revision");
}
/** Extractive binding only. Offsets refer to parsed body UTF8 bytes (not JS chars).
 * Every non-whitespace body byte must be covered once. User/LLM assertions are
 * not evidence: each claim is checked against immutable AND current source bytes.
 * Binary extractors must supply their verified text projection through a separate
 * receipt-aware ingestion hook; raw binary receipts alone do not pass this API. */
export function bindPage(project: string, ref: string, expectedRevision: string, inputs: ClaimInput[]): PageRevision {
  const s = load(project); ready(s); const path = canonicalPage(ref);
  if (s.pageTombstones?.[path]) throw new ProvenanceError("page withdrawn");
  if (s.quarantined[path]) throw new ProvenanceError("quarantined pages require explicit verified rebuild");
  const content = readFileSync(safeFile(project, path), "utf8");
  if (digest(content) !== expectedRevision) throw new ProvenanceError("page revision CAS mismatch");
  const body = Buffer.from(parseFrontmatter(content).body, "utf8"); let cursor = 0;
  const claims = inputs.map(input => {
    const text = range(body, input.start, input.end);
    if (input.start < cursor || body.subarray(cursor, input.start).toString("utf8").trim()) throw new ProvenanceError("claims incomplete or overlapping");
    if (!Array.isArray(input.evidence) || !input.evidence.length) throw new ProvenanceError("claim evidence required");
    for (const e of input.evidence) verifyEvidence(project, e, text, s, true);
    cursor = input.end;
    const claim: Claim = { start: input.start, end: input.end, evidence: input.evidence.map(e => ({ ...e, source: canonicalSource(e.source) })), id: "" };
    claim.id = digest(JSON.stringify({ page: expectedRevision, ...claim })); return claim;
  });
  if (!claims.length || body.subarray(cursor).toString("utf8").trim()) throw new ProvenanceError("complete claim coverage required");
  putBlob(project, content);
  const record: PageRevision = { path, revision: expectedRevision, bodyHash: digest(body), claims, complete: true };
  storePageRecord(project, record);
  s.pages[path] = record; save(project, s); return record;
}
export function pageCitations(project: string, ref: string): { status: "verified" | "unverifiable"; revision: string; offset_unit: "utf8-byte"; claims: Claim[] } {
  const s = load(project); ready(s); const path = canonicalPage(ref); pageAllowed(project, path, s);
  const content = readFileSync(safeFile(project, path), "utf8"), record = s.pages[path];
  if (!record) return { status: "unverifiable", revision: digest(content), offset_unit: "utf8-byte", claims: [] };
  blob(project, record.revision);
  const body = Buffer.from(parseFrontmatter(content).body);
  for (const c of record.claims) for (const e of c.evidence) verifyEvidence(project, e, range(body, c.start, c.end), s, true);
  return { status: "verified", revision: record.revision, offset_unit: "utf8-byte", claims: record.claims };
}
/** Must be called only after existing service + live end-user ACL/status/epoch gate. */
export function resolveCitation(project: string, ref: string, claimId: string, revision?: string): { page_revision: string; claim: Claim; text: string; offset_unit: "utf8-byte" } {
  const s = load(project); ready(s); const path = canonicalPage(ref);
  if (s.pageTombstones?.[path]) throw new ProvenanceError("page withdrawn; historical citations restricted to audit");
  let record: PageRevision;
  if (revision !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(revision)) throw new ProvenanceError("invalid page revision");
    try { record = JSON.parse(readFileSync(join(root(project), "revisions", digest(path), revision + ".json"), "utf8")); }
    catch { throw new ProvenanceError("citation revision unverifiable"); }
    if (record.path !== path || record.revision !== revision || !record.complete) throw new ProvenanceError("citation scope mismatch");
    blob(project, digest(JSON.stringify(record)));
  } else {
    const citations = pageCitations(project, ref);
    if (citations.status !== "verified") throw new ProvenanceError("citation unverifiable");
    record = s.pages[path];
  }
  const claim = record.claims.find(c => c.id === claimId);
  if (!claim) throw new ProvenanceError("citation unverifiable or not found");
  const body = Buffer.from(parseFrontmatter(blob(project, record.revision).toString("utf8")).body);
  if (digest(body) !== record.bodyHash) throw new ProvenanceError("immutable body hash mismatch");
  const text = range(body, claim.start, claim.end);
  // Historical source bytes remain valid evidence after replacement, but never
  // after source withdrawal; current live asset ACL still governs this endpoint.
  for (const evidence of claim.evidence) verifyEvidence(project, evidence, text, s, revision === undefined);
  return { page_revision: record.revision, claim, text: text.toString("utf8"), offset_unit: "utf8-byte" };
}
export interface WithdrawalPlan { token: string; affected: string[]; projected: string[]; quarantined: string[] }
/** Durable tombstone FIRST. An incomplete operation denies the entire project.
 * All affected old files move outside wiki/ BEFORE any projected file is installed.
 * No LLM/heuristic deletion. Unknown legacy dependencies are quarantined. */
export function withdrawSources(project: string, filenames: string[], pages: string[], reason: string): WithdrawalPlan {
  const s = load(project); ready(s); const names = filenames.map(canonicalSource), token = randomUUID();
  for (const name of names) s.tombstones[name] = { at: new Date().toISOString(), reason, revision: s.sources[name]?.revision, operation_id: token };
  s.pending = { token, reason: "source-withdrawal-files-pending" }; save(project, s);
  const affected: string[] = [], projected: string[] = [], quarantined: string[] = [];
  const replacements = new Map<string, { content: string; claims: ClaimInput[] }>();
  for (const ref of pages) {
    const path = canonicalPage(ref), full = safeFile(project, path), content = readFileSync(full, "utf8"), parsed = parseFrontmatter(content);
    const sources = Array.isArray(parsed.frontmatter.sources) ? parsed.frontmatter.sources.filter((x): x is string => typeof x === "string") : [];
    const record = s.pages[path];
    const hit = !sources.length || sources.some(x => names.some(n => x === n || (!x.includes("/") && n.split("/").pop() === x))) || record?.claims.some(c => c.evidence.some(e => names.includes(e.source)));
    if (!hit) continue;
    affected.push(path); putBlob(project, content); s.quarantined[path] = "source withdrawn; unknown facts require verified rebuild";
    if (record && record.revision === digest(content) && record.complete) {
      try {
        const body = Buffer.from(parsed.body); let next = ""; const nextClaims: ClaimInput[] = [];
        for (const c of record.claims) {
          const text = range(body, c.start, c.end), evidence = c.evidence.filter(e => !s.tombstones[e.source]);
          for (const e of evidence) verifyEvidence(project, e, text, s, true);
          if (!evidence.length) continue;
          if (next) next += "\n\n";
          const start = Buffer.byteLength(next); next += text.toString("utf8"); nextClaims.push({ start, end: Buffer.byteLength(next), evidence });
        }
        if (nextClaims.length) {
          // Preserve locked, but never retain potentially withdrawn summaries/tags.
          const fm = { type: parsed.frontmatter.type, title: path.slice(5, -3), sources: [...new Set(nextClaims.flatMap(c => c.evidence.map(e => e.source)))], locked: parsed.frontmatter.locked };
          const replacement = buildPage(fm, next);
          // buildPage's body begins with a newline after frontmatter.
          const parsedBody = parseFrontmatter(replacement).body, shift = Buffer.byteLength(parsedBody) - Buffer.byteLength(next + "\n");
          replacements.set(path, { content: replacement, claims: nextClaims.map(c => ({ ...c, start: c.start + shift, end: c.end + shift })) });
        }
      } catch { /* Any incomplete/tampered binding quarantines the entire old page. */ }
    }
  }
  save(project, s);
  for (const path of affected) {
    const from = safeFile(project, path), to = join(root(project), "quarantine", token, path);
    mkdirSync(dirname(to), { recursive: true }); renameSync(from, to); syncDir(dirname(from)); syncDir(dirname(to));
    delete s.pages[path];
  }
  // Install only verified projections while project remains fail-closed.
  for (const [path, replacement] of replacements) {
    durableWrite(safeFile(project, path), replacement.content);
    const revision = putBlob(project, replacement.content);
    const claims = replacement.claims.map(c => ({ ...c, id: digest(JSON.stringify({ page: revision, ...c })) }));
    const record: PageRevision = { path, revision, bodyHash: digest(Buffer.from(parseFrontmatter(replacement.content).body)), claims, complete: true };
    storePageRecord(project, record); s.pages[path] = record; delete s.quarantined[path]; projected.push(path);
  }
  for (const path of affected) if (!projected.includes(path)) quarantined.push(path);
  save(project, s); return { token, affected, projected, quarantined };
}
/** Manager may scan verified projected files during recovery, never ordinary reads. */
export function pageReadableForIndex(project: string, ref: string): boolean {
  try { pageAllowed(project, canonicalPage(ref), load(project)); return true; } catch { return false; }
}
