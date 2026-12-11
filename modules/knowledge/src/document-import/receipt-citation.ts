/** KP-21 receipt-backed EXTRACTIVE citations. Not semantic entailment or a new authority.
 * No caller-supplied paths, quotes, locators or raw blob endpoint.
 * Producer supplies an existing Core/task gate.
 */
import { lstatSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';
import type { ImportReceipt } from './commit.js';
import type { TextUnit } from './contract.js';
import { LIMITS, FORMATS, CONVERTER_VERSION, safeFilename } from './contract.js';
import { assertProjectReadable, assertSourceReadable, assertPageReadable, canonicalSource, canonicalPage,
  sourceRevision, bindPage, digest, tombstonedSources, type ClaimInput, type PageRevision } from '../engines/wiki/provenance.js';
import { parseFrontmatter } from '../engines/wiki/ingest-v2/frontmatter.js';

export class ReceiptCitationError extends Error {
  constructor(readonly code: string, readonly status: 400 | 403 | 409 | 413 | 503 = 503) { super(code); }
}
export interface ReceiptCitationScope {
  project: string; serviceId: string; teamId: string; wikiId: string; ownerId: string;
  actorId: string; authEpoch: number;
}
/** Must run the EXISTING current Core ACL/session epoch or trusted-worker grant gate.
 * Returning this shape is not authentication; never expose it as a request body option.
 */
export type ReceiptCitationAuthority = () => Promise<Omit<ReceiptCitationScope, 'project'>>;
interface ProjectionUnit { start: number; end: number; locator: TextUnit['locator'] }
interface Projection {
  operationId: string; source: string; revision: string; originalSha256: string; converter: string; parser: string;
  text: Buffer; units: ProjectionUnit[]; receiptSha256: string;
}
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
function need(ok: unknown, code: string, status: 400 | 403 | 409 | 413 | 503 = 503): asserts ok {
  if (!ok) throw new ReceiptCitationError(code, status);
}
function file(project: string, rel: string, maxBytes: number): Buffer {
  const base = resolve(project), path = resolve(base, rel);
  need(path.startsWith(base + '/'), 'CITATION_PATH_SCOPE', 403);
  need(!lstatSync(base).isSymbolicLink(), 'CITATION_SYMLINK', 403);
  let cursor = base;
  for (const part of relative(base, path).split('/')) {
    cursor = join(cursor, part); need(!lstatSync(cursor).isSymbolicLink(), 'CITATION_SYMLINK', 403);
  }
  const st = lstatSync(path); need(st.isFile() && st.size <= maxBytes, 'CITATION_INPUT_LIMIT', 413);
  const bytes = readFileSync(path); need(bytes.length <= maxBytes, 'CITATION_INPUT_LIMIT', 413); return bytes;
}
function utf8(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ReceiptCitationError('CITATION_INVALID_UTF8'); }
}
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function object(bytes: Buffer): Record<string, unknown> {
  try { const value: unknown = JSON.parse(utf8(bytes)); need(isObject(value), 'CITATION_INVALID_MANIFEST'); return value; }
  catch (error) { if (error instanceof ReceiptCitationError) throw error; throw new ReceiptCitationError('CITATION_INVALID_MANIFEST'); }
}
function isStringArray(value: unknown): value is string[] { return Array.isArray(value) && value.every((v: unknown) => typeof v === 'string'); }
function validReceipt(value: unknown): value is ImportReceipt {
  if (!isObject(value) || !isObject(value.source)) return false;
  const v=value, src=value.source;
  return ['pending','verifying','committed','quarantined'].some(state=>state===v.state) &&
    typeof v.fingerprint==='string' && /^[a-f0-9]{64}$/.test(v.fingerprint) &&
    typeof v.operation_id==='string' && /^[A-Za-z0-9._:-]{8,200}$/.test(v.operation_id) &&
    typeof src.sha256==='string' && /^[a-f0-9]{64}$/.test(src.sha256) && FORMATS.some(format=>format===src.format) &&
    Number.isSafeInteger(src.bytes) && Number(src.bytes)>0 && Number(src.bytes)<=LIMITS.inputBytes &&
    Number.isSafeInteger(v.source_version) && Number(v.source_version)>=1 &&
    typeof v.filename==='string' && typeof v.raw_filename==='string' &&
    typeof v.raw_sha256==='string' && /^[a-f0-9]{64}$/.test(v.raw_sha256) &&
    typeof v.actor_id==='string' && v.actor_id.length>0 && typeof v.owner_user_id==='string' && v.owner_user_id.length>0 &&
    Number.isSafeInteger(v.auth_epoch) && Number(v.auth_epoch)>=1 && v.converter===CONVERTER_VERSION &&
    typeof v.parser==='string' && v.parser.length>0 && v.parser.length<=256 &&
    Array.isArray(v.locators) && v.locators.length<=LIMITS.units && v.locators.every((locator:unknown)=>validLocator(locator)) &&
    isStringArray(v.warnings) && v.warnings.length<=LIMITS.units && (v.error===undefined || typeof v.error==='string');
}
function validLocator(value: unknown): value is TextUnit['locator'] {
  if (!isObject(value)) return false;
  const v = value, keys = Object.keys(v);
  return keys.length > 0 && keys.every(k => ['page','paragraph','row','part'].includes(k)) &&
    ['page','paragraph','row'].every(k => v[k] === undefined || (Number.isSafeInteger(v[k]) && Number(v[k]) >= 1)) &&
    (v.part === undefined || typeof v.part === 'string' && v.part.length > 0 && v.part.length <= 256 && !/[\x00-\x1f]/.test(v.part));
}
async function authorize(scope: ReceiptCitationScope, authority: ReceiptCitationAuthority): Promise<void> {
  need(typeof authority === 'function', 'CITATION_CURRENT_AUTHORITY_REQUIRED', 403);
  const current = await authority();
  for (const key of ['serviceId','teamId','wikiId','ownerId','actorId','authEpoch'] as const) {
    need(current?.[key] === scope[key], 'CITATION_CURRENT_SCOPE_OR_EPOCH_CHANGED', 403);
  }
  need(Number.isSafeInteger(scope.authEpoch) && scope.authEpoch >= 1 &&
    (['serviceId','teamId','wikiId','ownerId','actorId'] as const).every(k => typeof scope[k] === 'string' && scope[k].length > 0), 'CITATION_SCOPE_REQUIRED', 403);
}
function loadProjections(scope: ReceiptCitationScope): Projection[] {
  assertProjectReadable(scope.project);
  const root = join(scope.project, 'document-imports');
  if (!existsSync(root)) return [];
  need(!lstatSync(root).isSymbolicLink(), 'CITATION_SYMLINK', 403);
  const names = readdirSync(root); need(names.length <= 128, 'CITATION_RECEIPT_LIMIT', 413);
  const projections: Projection[] = [];
  const withdrawn = new Set(tombstonedSources(scope.project));
  let totalProjectionBytes = 0;
  for (const name of names.sort()) {
    need(/^[a-f0-9]{64}$/.test(name), 'CITATION_UNKNOWN_IMPORT');
    const prefix = `document-imports/${name}/`, receiptBytes = file(scope.project, prefix+'receipt.json', 2*1024*1024);
    const receipt = object(receiptBytes);
    need(validReceipt(receipt),'CITATION_RECEIPT_CONTRACT');
    need(receipt.state === 'committed', 'CITATION_IMPORT_NOT_COMMITTED', 409);
    need(typeof receipt.operation_id === 'string' && /^[A-Za-z0-9._:-]{8,200}$/.test(receipt.operation_id) && hash(receipt.operation_id) === name, 'CITATION_OPERATION_SCOPE');
    need(Number.isSafeInteger(receipt.source_version) && receipt.source_version >= 1 && Number.isSafeInteger(receipt.auth_epoch) && receipt.auth_epoch >= 1 &&
      typeof receipt.actor_id === 'string' && !!receipt.actor_id && receipt.owner_user_id === scope.ownerId, 'CITATION_RECEIPT_IDENTITY', 403);
    safeFilename(receipt.filename);
    need(receipt.source && FORMATS.includes(receipt.source.format) && /^[a-f0-9]{64}$/.test(receipt.source.sha256) &&
      Number.isSafeInteger(receipt.source.bytes) && receipt.source.bytes > 0 && receipt.source.bytes <= LIMITS.inputBytes &&
      receipt.converter === CONVERTER_VERSION && typeof receipt.parser === 'string' && receipt.parser.length > 0 && receipt.parser.length <= 256, 'CITATION_RECEIPT_CONTRACT');
    const fingerprint = hash(JSON.stringify([scope.serviceId,scope.teamId,scope.wikiId,receipt.actor_id,receipt.operation_id,
      receipt.source_version-1,receipt.filename,receipt.source.format,receipt.source.sha256]));
    need(receipt.fingerprint === fingerprint, 'CITATION_RECEIPT_SCOPE', 403);
    const source = `document-${name}.txt`;
    need(receipt.raw_filename === source && /^[a-f0-9]{64}$/.test(receipt.raw_sha256), 'CITATION_RAW_SCOPE', 403);
    canonicalSource(source);
    // Retained receipt after explicit withdrawal is audit-only, never re-register it.
    if (withdrawn.has(source)) continue;
    assertSourceReadable(scope.project, source);
    const original = file(scope.project,prefix+'original.bin',LIMITS.inputBytes);
    need(original.length === receipt.source.bytes && hash(original) === receipt.source.sha256, 'CITATION_ORIGINAL_HASH');
    const converted = file(scope.project,prefix+'converted.txt',LIMITS.outputBytes);
    totalProjectionBytes += converted.length; need(totalProjectionBytes <= 16*1024*1024,'CITATION_TOTAL_PROJECTION_LIMIT',413);
    const raw = file(scope.project,'raw/sources/'+source,LIMITS.outputBytes);
    need(hash(converted) === receipt.raw_sha256 && raw.equals(converted), 'CITATION_CONVERSION_HASH');
    utf8(converted);
    const provenance = object(file(scope.project,prefix+'provenance.json',16*1024*1024));
    for (const key of ['fingerprint','operation_id','source_version','filename','raw_filename','raw_sha256','actor_id','owner_user_id','auth_epoch','converter','parser','source','locators'] as const) {
      need(JSON.stringify(provenance[key]) === JSON.stringify(receipt[key]), 'CITATION_PROJECTION_RECEIPT_MISMATCH');
    }
    need(Array.isArray(provenance.units) && provenance.units.length > 0 && provenance.units.length <= LIMITS.units, 'CITATION_UNITS_LIMIT');
    let offset = 0;
    const texts: string[] = [], units: ProjectionUnit[] = [];
    const untrustedUnits: unknown[] = provenance.units;
    for (const [index, unit] of untrustedUnits.entries()) {
      need(isObject(unit) && typeof unit.text === 'string' && !!unit.text.trim() && !unit.text.includes('\0') && validLocator(unit.locator), 'CITATION_UNIT_INVALID');
      need(JSON.stringify(unit.locator) === JSON.stringify(receipt.locators?.[index]), 'CITATION_LOCATOR_MISMATCH');
      const length = Buffer.byteLength(unit.text); units.push({start:offset,end:offset+length,locator:unit.locator}); texts.push(unit.text); offset += length+2;
    }
    need(receipt.locators.length === units.length && Buffer.from(texts.join('\n\n')).equals(converted), 'CITATION_UNIT_PROJECTION_MISMATCH');
    projections.push({operationId:receipt.operation_id,source,revision:receipt.raw_sha256,originalSha256:receipt.source.sha256,
      converter:receipt.converter,parser:receipt.parser,text:converted,units,receiptSha256:hash(receiptBytes)});
  }
  return projections;
}
/** Call AFTER the normal commit has durably marked receipt committed. Failures must
 * be quarantined by the existing commitImport catch, never swallowed as success. */
export async function registerReceiptProjections(scope: ReceiptCitationScope, authority: ReceiptCitationAuthority): Promise<void> {
  await authorize(scope,authority); const projections = loadProjections(scope); await authorize(scope,authority);
  // No await in the mutation region. Re-read receipt/raw/hashes after async authority.
  const current = loadProjections(scope); need(JSON.stringify(current.map(p=>p.receiptSha256)) === JSON.stringify(projections.map(p=>p.receiptSha256)), 'CITATION_RECEIPT_CHANGED',409);
  for (const p of current) sourceRevision(scope.project,p.source,p.text,p.units.map(u=>({...u,offset_unit:'utf8-byte',original_sha256:p.originalSha256,projection_sha256:p.revision,converter:p.converter,parser:p.parser})));
}
export type ReceiptClaimClassification =
  { status:'extractive-verified'; semantic_status:'not_evaluated'; binding:PageRevision } |
  { status:'semantic-unverified'; semantic_status:'unverified'; reason:'NO_RECEIPT_PROJECTION'|'NO_EXACT_QUOTE'; claims:[] };
/** Normal generation may produce paraphrases. Do NOT silently split into words,
 * remove Markdown tokens, invent original text, or mark a partial page verified.
 * Complete non-whitespace paragraphs must match exactly ONE unit passage among
 * the page's authoritative declared sources. Ambiguous evidence rejects outright.
 */
export async function bindGeneratedReceiptClaims(scope:ReceiptCitationScope,ref:string,expectedRevision:string,
  authority:ReceiptCitationAuthority):Promise<ReceiptClaimClassification> {
  await authorize(scope,authority); assertPageReadable(scope.project,ref);
  const pageRel=canonicalPage(ref), page=file(scope.project,pageRel,512*1024);
  need(/^[a-f0-9]{64}$/.test(expectedRevision) && digest(page)===expectedRevision,'CITATION_PAGE_VERSION_CONFLICT',409);
  const parsed=parseFrontmatter(utf8(page));
  const declared=parsed.frontmatter.sources;
  need(Array.isArray(declared) && declared.length>0 && declared.length<=128 && declared.every(s=>typeof s==='string'&&canonicalSource(s)===s),'CITATION_DECLARED_SOURCES_REQUIRED',400);
  const projections=loadProjections(scope).filter(p=>declared.includes(p.source));
  if (!projections.length) return {status:'semantic-unverified',semantic_status:'unverified',reason:'NO_RECEIPT_PROJECTION',claims:[]};
  const claims:ClaimInput[]=[];
  // CRLF/Unicode remain byte-exact. Only outer whitespace between paragraphs is excluded.
  const parts=parsed.body.matchAll(/[^\r\n](?:[\s\S]*?)(?=\r?\n[\t ]*\r?\n|$)/g);
  for (const part of parts) {
    const text=part[0].trim(); if (!text) continue;
    need(claims.length<1000,'CITATION_CLAIM_LIMIT',413);
    const leading=part[0].length-part[0].trimStart().length;
    const quote=Buffer.from(text);const matches:{source:string;revision:string;start:number;end:number}[]=[];
    for (const p of projections) for (const unit of p.units) {
      let cursor=unit.start;
      for (;;) { const start=p.text.indexOf(quote,cursor);if(start<0||start+quote.length>unit.end)break;
        matches.push({source:p.source,revision:p.revision,start,end:start+quote.length});cursor=start+1;
        need(matches.length<=1,'CITATION_AMBIGUOUS_QUOTE',409);
      }
    }
    if (!matches.length) return {status:'semantic-unverified',semantic_status:'unverified',reason:'NO_EXACT_QUOTE',claims:[]};
    const start=Buffer.byteLength(parsed.body.slice(0,part.index+leading));claims.push({start,end:start+quote.length,evidence:matches});
  }
  if (!claims.length) return {status:'semantic-unverified',semantic_status:'unverified',reason:'NO_EXACT_QUOTE',claims:[]};
  await authorize(scope,authority);
  // Revalidate local immutable receipts/current raw after the last asynchronous gate.
  const current=loadProjections(scope);for(const p of projections)need(current.some(c=>c.source===p.source&&c.receiptSha256===p.receiptSha256&&c.revision===p.revision),'CITATION_RECEIPT_CHANGED',409);
  need(file(scope.project,pageRel,512*1024).equals(page),'CITATION_PAGE_VERSION_CONFLICT',409);
  // Registration and existing strict binder are synchronous; binder independently
  // checks source tombstones/current bytes/page revision and complete UTF8 coverage.
  for(const p of projections)sourceRevision(scope.project,p.source,p.text,p.units.map(u=>({...u,offset_unit:'utf8-byte',original_sha256:p.originalSha256,projection_sha256:p.revision})));
  const binding=bindPage(scope.project,ref,expectedRevision,claims);
  return {status:'extractive-verified',semantic_status:'not_evaluated',binding};
}
