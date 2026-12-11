/** Server-derived first-publication binding; never trust caller metadata for it. */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { readFileSync, realpathSync, lstatSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { StorageAdapter } from "../storage/adapter.js";
import type { SkillResourcePayload } from "./skill-resource-store.js";
import type { Skill } from "./types.js";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export interface NativeSkillInitialBinding {
  native_version: number;
  content_sha256: string;
  resources: Array<{ path: string; sha256: string; size_bytes: number; mime_type: string; is_executable: boolean }>;
}
export interface SkillCreationRegistration {
  visibility: "private" | "team";
  owner_user_id: string;
  content_ref?: string;
}
export function initialBinding(version: number, content: string, files: SkillResourcePayload[]): NativeSkillInitialBinding {
  return { native_version: version, content_sha256: sha(content), resources: files.map(file => {
    const bytes = Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf-8");
    return { path: file.path, sha256: sha(bytes), size_bytes: bytes.length, mime_type: file.mime_type ?? "application/octet-stream", is_executable: file.is_executable ?? false };
  }).sort((a,b)=>a.path.localeCompare(b.path)) };
}
export function nativeSkillInitialRef(skillId: string, binding: NativeSkillInitialBinding): string {
  return `skill-initial:${skillId}:v${binding.native_version}:${sha(JSON.stringify(binding))}`;
}
export function nativeInitialMetadata(metadata: string | undefined, binding: NativeSkillInitialBinding, visibility: "private" | "team"): string {
  const previous = JSON.parse(metadata ?? "{}");
  return JSON.stringify({ ...previous, native_initial: binding, native_creation_visibility: visibility });
}
export function inspectNativePublicationSync(db: DatabaseSync, storage: StorageAdapter, skillId: string): { native_version: number; content_ref: string; write_reserved: boolean; owner_agent_id: string; owner_user_id: string; team_id: string } {
  const row = db.prepare("SELECT * FROM skills WHERE skill_id=? AND is_head=1 AND status='active'").get(skillId);
  if (!row) throw new Error("native skill head unavailable");
  const binding = JSON.parse(String(row.metadata_json ?? "{}")).native_initial as NativeSkillInitialBinding | undefined;
  if (!binding || binding.native_version !== Number(row.version) || binding.content_sha256 !== sha(String(row.content))) throw new Error("native initial binding mismatch");
  const manifest = JSON.parse(String(row.manifest_json)) as Skill["manifest"];
  if (manifest.length !== binding.resources.length || manifest.some(entry => !binding.resources.some(file => file.path === entry.path && file.size_bytes === entry.size_bytes && file.mime_type === entry.mime_type && file.is_executable === entry.is_executable))) throw new Error("native manifest binding mismatch");
  const backend = storage.getBackend() as ReturnType<StorageAdapter["getBackend"]> & { getPublicationRoot?(): string };
  const rootValue = backend.getPublicationRoot?.();
  if (backend.type !== "local" || !rootValue) throw new Error("synchronous native resource authority requires local storage");
  const root = binding.resources.length ? realpathSync(rootValue) : resolve(rootValue);
  for (const file of binding.resources) {
    const path = resolve(root, String(row.storage_dir), "files", file.path);
    if (!path.startsWith(root + sep) || lstatSync(path).isSymbolicLink() || realpathSync(path) !== path) throw new Error("unsafe native resource path");
    const bytes = readFileSync(path);
    if (bytes.length !== file.size_bytes || sha(bytes) !== file.sha256) throw new Error("native resource hash mismatch");
  }
  return { owner_agent_id:String(row.owner_agent_id),owner_user_id:String(row.user_id),team_id:String(row.team_id),native_version: Number(row.version), content_ref: nativeSkillInitialRef(skillId,binding), write_reserved: !!db.prepare("SELECT 1 FROM skill_write_reservations WHERE skill_id=?").get(skillId) };
}

/** Management-only inspection of the exact current head under caller metadata fence.
 * Default first-publication authority remains inspectNativePublicationSync.
 */
export function inspectNativeManagementPublicationSync(
  db: DatabaseSync, storage: StorageAdapter, skillId: string,
  asset: Parameters<typeof assertNativeSkillReturnedSnapshotSync>[3],
): ReturnType<typeof inspectNativePublicationSync> {
  const raw = db.prepare("SELECT * FROM skills WHERE skill_id=? AND team_id=? AND is_head=1 AND status='active'").get(skillId,asset.team_id);
  if (!raw || asset.asset_id !== skillId) throw new Error("native management head unavailable");
  const row = {...raw,is_head:Number(raw.is_head) === 1,manifest:JSON.parse(String(raw.manifest_json))} as unknown as Skill;
  if (!Array.isArray(row.manifest) || row.user_id !== asset.owner_user_id) throw new Error("native management owner mismatch");
  const backend = storage.getBackend() as ReturnType<StorageAdapter["getBackend"]> & {getPublicationRoot?():string};
  const rootValue=backend.getPublicationRoot?.();
  if (backend.type !== "local" || !rootValue) throw new Error("synchronous native resource authority requires local storage");
  const root=row.manifest.length ? realpathSync(rootValue) : resolve(rootValue);
  const files=row.manifest.map(entry=>{
    const path=resolve(root,row.storage_dir,"files",entry.path);
    if (!path.startsWith(root+sep) || lstatSync(path).isSymbolicLink() || realpathSync(path) !== path) throw new Error("unsafe native management path");
    const bytes=readFileSync(path);
    if (bytes.length !== entry.size_bytes) throw new Error("native management resource size mismatch");
    return {path:entry.path,content:bytes.toString("base64"),encoding:"base64" as const};
  });
  // Even private promoted Skills must attest the actual metadata publication ref.
  if (!/^skill-(initial|native):/.test(asset.content_ref ?? "")) throw new Error("native management reference unavailable");
  assertNativeSkillReturnedSnapshotSync(db,storage,row,{...asset,visibility:"team"},asset.owner_user_id,false,files);
  if (asset.content_ref!.startsWith("skill-native:")) {
    const match=/^skill-native:(skr-[a-f0-9-]+):([a-f0-9]{64})$/.exec(asset.content_ref!);
    if (!match) throw new Error("invalid native management revision reference");
    const staged=db.prepare("SELECT payload_json,payload_sha256 FROM skill_content_revisions WHERE revision_id=? AND skill_id=? AND team_id=? AND state='published'").get(match[1],skillId,row.team_id);
    if (!staged || staged.payload_sha256 !== match[2] || sha(String(staged.payload_json)) !== match[2]) throw new Error("native management revision payload mismatch");
    const payload=JSON.parse(String(staged.payload_json)) as {content:string;name:string;description:string;files:SkillResourcePayload[]};
    if (payload.content !== row.content || payload.name !== row.name || payload.description !== row.description || payload.files.length !== files.length) throw new Error("native management returned revision mismatch");
    // Omitted staged MIME delegates to SkillResourceStore extension inference;
    // never invent application/octet-stream for a legitimate text/plain file.
    // Explicit MIME remains exact; actual manifest and returned bytes were fenced above.
    for (const file of payload.files) {
      const actual=files.find(value=>value.path === file.path);
      const entry=row.manifest.find(value=>value.path === file.path);
      if (!actual || !entry || (file.mime_type !== undefined && entry.mime_type !== file.mime_type) || entry.is_executable !== (file.is_executable ?? false) || !Buffer.from(actual.content,"base64").equals(Buffer.from(file.content,file.encoding === "base64" ? "base64" : "utf-8"))) throw new Error("native management revision resource mismatch");
    }
  }
  return {native_version:row.version,content_ref:asset.content_ref!,write_reserved:!!db.prepare("SELECT 1 FROM skill_write_reservations WHERE skill_id=?").get(skillId),owner_agent_id:row.owner_agent_id,owner_user_id:row.user_id,team_id:row.team_id};
}

/** Server-only capability: JSON/body/metadata cannot carry this symbol key. */
export const NATIVE_SKILL_WRITE_FENCE: unique symbol = Symbol("native Skill write fence");
export interface NativeSkillWriteFence {
  revalidate(): Promise<void>;
  /** Runs synchronous reservation admission under current metadata authority. */
  admit<T>(operation: () => T): T;
  /** No await between current metadata authorization and native head CAS. */
  commit<T>(binding: NativeSkillInitialBinding, operation: () => T): T;
}

/** Verify the exact response row, not a separately fetched/latest head. */
export function assertNativeSkillReturnedSnapshotSync(
  db: DatabaseSync, storage: StorageAdapter, row: Skill,
  asset: { asset_id: string; team_id: string; owner_user_id: string; visibility: string; content_ref?: string | null },
  actorId: string, allowHistory = false,
  returnedFiles?: ReadonlyArray<{ path: string; content: string; encoding: "base64" | "utf-8" }>,
): void {
  const denied = () => { throw new Error("native Skill returned snapshot publication mismatch"); };
  if (row.skill_id !== asset.asset_id || row.team_id !== asset.team_id) denied();
  const actual = db.prepare("SELECT * FROM skills WHERE skill_id=? AND version=? AND team_id=?").get(row.skill_id,row.version,row.team_id);
  const head = db.prepare("SELECT version FROM skills WHERE skill_id=? AND team_id=? AND is_head=1 AND status='active'").get(row.skill_id,row.team_id);
  if (!actual || !head) return denied();
  // Compare all response-bearing values. A forged/stale row cannot be authorized
  // merely because a different latest head has the right publication binding.
  for (const key of ["name","description","content","content_hash","storage_dir","metadata_json","owner_agent_id","user_id","status","is_head"] as const) if (key === "is_head" ? Number(row[key]) !== Number(actual[key]) : row[key] !== actual[key]) denied();
  if (JSON.stringify(row.manifest) !== String(actual.manifest_json)) denied();
  if (returnedFiles) {
    if (returnedFiles.length !== row.manifest.length || new Set(returnedFiles.map(f=>f.path)).size !== returnedFiles.length) denied();
    const backend = storage.getBackend() as ReturnType<StorageAdapter["getBackend"]> & { getPublicationRoot?(): string };
    const rootValue = backend.getPublicationRoot?.();
    if (backend.type !== "local" || !rootValue) return denied();
    const root = row.manifest.length ? realpathSync(rootValue) : resolve(rootValue);
    for (const entry of row.manifest) {
      const file = returnedFiles.find(f=>f.path === entry.path);
      if (!file) return denied();
      const path = resolve(root,row.storage_dir,"files",entry.path);
      if (!path.startsWith(root + sep) || lstatSync(path).isSymbolicLink() || realpathSync(path) !== path) denied();
      const actualBytes = readFileSync(path);
      const returnedBytes = Buffer.from(file.content,file.encoding === "base64" ? "base64" : "utf-8");
      if (actualBytes.length !== entry.size_bytes || !actualBytes.equals(returnedBytes)) denied();
    }
  }
  const current = row.version === Number(head.version);
  if (!current) {
    if (!allowHistory) denied();
    let lineage: { revision_id?: string; visibility?: string } | undefined;
    try { lineage = JSON.parse(row.metadata_json || "{}").native_revision; } catch { denied(); }
    if (actorId !== asset.owner_user_id && (!lineage?.revision_id || lineage.visibility === "private")) denied();
    return;
  }
  if (asset.visibility === "private") return;
  if (asset.content_ref?.startsWith("skill-initial:")) {
    const publication = inspectNativePublicationSync(db,storage,row.skill_id);
    if (publication.native_version !== row.version || publication.content_ref !== asset.content_ref) denied();
  } else if (asset.content_ref?.startsWith("skill-native:")) {
    const match = /^skill-native:(skr-[a-f0-9-]+):([a-f0-9]{64})$/.exec(asset.content_ref);
    let lineage: { revision_id?: string; payload_sha256?: string } | undefined;
    try { lineage = JSON.parse(row.metadata_json || "{}").native_revision; } catch { denied(); }
    if (!match || lineage?.revision_id !== match[1] || lineage?.payload_sha256 !== match[2]) denied();
  }
}
