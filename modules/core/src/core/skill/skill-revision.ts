/** Native Skill content staging. No user paths, model calls or cross-database atomicity claim. */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MetadataService } from "../../metadata/service/metadata-service.js";
import type { SkillCore } from "./skill-core.js";
import type { Skill } from "./types.js";
import type { ISkillStore } from "./skill-store.interface.js";
import type { SkillResourcePayload } from "./skill-resource-store.js";
import { parseSkillFile, validateSkillFile } from "./skill-format.js";

export interface SkillRevisionActor { userId: string; authEpoch: number; keyId?: string; revalidate(): Promise<unknown> }
export interface NativeSkillRevisionInput {
  skill_id: string; team_id: string; expected_version: number; expected_asset_version: number;
  content: string; files?: SkillResourcePayload[]; remove_paths?: string[]; source_refs: string[]; operation_id: string;
}
interface StagedPayload { content: string; name: string; description: string; files: SkillResourcePayload[]; source_refs: string[]; request_sha256: string }
interface RevisionRow {
  revision_id: string; skill_id: string; team_id: string; operation_id: string; submitter_id: string;
  submitter_epoch: number; submitter_key_id: string; base_native_version: number; base_asset_version: number;
  payload_json: string; payload_sha256: string; metadata_revision_id: string | null; state: string;
  reviewer_id: string | null; reviewer_epoch: number | null; reviewer_key_id: string | null;
  receipt_json: string | null; error: string | null;
}
export class SkillRevisionError extends Error {
  constructor(public readonly code: number, message: string) { super(message); }
}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const context = async (metadata: MetadataService, actor: SkillRevisionActor) => {
  const user = await metadata.getUserById(actor.userId);
  if (!user || user.status !== "active" || user.auth_epoch !== actor.authEpoch) throw new SkillRevisionError(403, "actor authority revoked");
  return { token: "", userId: actor.userId, authEpoch: actor.authEpoch, isAdmin: user.user_type === "system_admin", isSystemAdmin: user.user_type === "system_admin" };
};

export class NativeSkillRevisions {
  private readonly db: DatabaseSync;
  private readonly backend: ReturnType<SkillCore["getRevisionBackend"]>;
  private readonly metaDb: DatabaseSync;
  constructor(private readonly core: SkillCore, private readonly metadata: MetadataService) {
    this.backend = core.getRevisionBackend();
    const store = this.backend.store as ISkillStore & { getRawDb?: () => DatabaseSync };
    if (!store.getRawDb) throw new SkillRevisionError(501, "native revisions require SQLite staging");
    this.db = store.getRawDb();
    this.metaDb = metadata.getWorkerFenceAuthority().db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS skill_content_revisions (
      revision_id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, team_id TEXT NOT NULL,
      operation_id TEXT NOT NULL, submitter_id TEXT NOT NULL, submitter_epoch INTEGER NOT NULL,
      submitter_key_id TEXT NOT NULL, base_native_version INTEGER NOT NULL, base_asset_version INTEGER NOT NULL,
      payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL, metadata_revision_id TEXT,
      state TEXT NOT NULL, reviewer_id TEXT, reviewer_epoch INTEGER, reviewer_key_id TEXT,
      receipt_json TEXT, error TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      UNIQUE(skill_id, operation_id)
    );
    CREATE TABLE IF NOT EXISTS skill_content_revision_audit (
      event_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, event TEXT NOT NULL,
      actor_id TEXT NOT NULL, detail_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS skill_content_revision_audit_no_update BEFORE UPDATE ON skill_content_revision_audit
      BEGIN SELECT RAISE(ABORT, 'immutable skill revision audit'); END;
    CREATE TRIGGER IF NOT EXISTS skill_content_revision_audit_no_delete BEFORE DELETE ON skill_content_revision_audit
      BEGIN SELECT RAISE(ABORT, 'immutable skill revision audit'); END;
    CREATE TRIGGER IF NOT EXISTS skill_content_revision_payload_no_update BEFORE UPDATE ON skill_content_revisions
      WHEN NEW.payload_json != OLD.payload_json OR NEW.payload_sha256 != OLD.payload_sha256 OR
        NEW.skill_id != OLD.skill_id OR NEW.team_id != OLD.team_id OR NEW.submitter_id != OLD.submitter_id OR
        NEW.base_native_version != OLD.base_native_version OR NEW.base_asset_version != OLD.base_asset_version
      BEGIN SELECT RAISE(ABORT, 'immutable skill revision payload'); END;`);
  }
  private event(row: RevisionRow, event: string, actor: string, detail: unknown = {}): void {
    this.db.prepare("INSERT INTO skill_content_revision_audit VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), row.revision_id, event, actor, JSON.stringify(detail), Date.now());
  }
  private row(id: string): RevisionRow {
    const row = this.db.prepare("SELECT * FROM skill_content_revisions WHERE revision_id=?").get(id) as unknown as RevisionRow | undefined;
    if (!row) throw new SkillRevisionError(404, "revision not found");
    if (hash(row.payload_json) !== row.payload_sha256) throw new SkillRevisionError(503, "staged payload integrity mismatch");
    return row;
  }
  private keyCurrent(id: string, actor: string, epoch: number): void {
    const key = this.metaDb.prepare("SELECT * FROM meta_user_keys WHERE key_id=? AND user_id=? AND status='active'").get(id, actor);
    const user = this.metaDb.prepare("SELECT * FROM meta_users WHERE user_id=? AND status='active'").get(actor);
    if (!key || !user || Number(user.auth_epoch) !== epoch || (key.expires_at && Date.parse(String(key.expires_at)) <= Date.now())) {
      throw new SkillRevisionError(403, "revision authority revoked");
    }
  }
  private async authorize(row: RevisionRow, actor: SkillRevisionActor, review = false): Promise<void> {
    await actor.revalidate();
    if (!actor.keyId) throw new SkillRevisionError(503, "trusted key identity required");
    this.keyCurrent(actor.keyId, actor.userId, actor.authEpoch);
    const asset = await this.metadata.getAssetForCaller(row.skill_id, await context(this.metadata, actor));
    if (!asset || asset.asset_type !== "skill" || asset.team_id !== row.team_id) throw new SkillRevisionError(404, "revision not found");
    const member = await this.metadata.getTeamMember(row.team_id, actor.userId);
    if (review ? (!member || !["admin", "reviewer"].includes(member.role) || actor.userId === row.submitter_id || asset.visibility === "private")
      : (actor.userId !== row.submitter_id && !["admin", "reviewer"].includes(member?.role ?? ""))) {
      throw new SkillRevisionError(403, "independent authorized reviewer required");
    }
    if (review) {
      this.keyCurrent(row.submitter_key_id, row.submitter_id, row.submitter_epoch);
      this.metadata.getWorkerFenceAuthority().assertCurrent({
        actorId: row.submitter_id, teamId: row.team_id, assetIds: [row.skill_id], actions: ["read", "write"],
        authEpoch: row.submitter_epoch, operationId: row.operation_id,
        reviewer: { actorId: actor.userId, authEpoch: actor.authEpoch },
      });
    }
  }
  async get(id: string, actor: SkillRevisionActor): Promise<Record<string, unknown>> {
    const row = this.row(id); await this.authorize(row, actor);
    return { revision_id: id, skill_id: row.skill_id, state: row.state, payload_sha256: row.payload_sha256,
      base_native_version: row.base_native_version, base_asset_version: row.base_asset_version,
      metadata_revision_id: row.metadata_revision_id, payload: JSON.parse(row.payload_json), receipt: row.receipt_json ? JSON.parse(row.receipt_json) : null };
  }
  async submit(input: NativeSkillRevisionInput, actor: SkillRevisionActor): Promise<Record<string, unknown>> {
    await actor.revalidate();
    if (!actor.keyId) throw new SkillRevisionError(503, "trusted key identity required");
    this.keyCurrent(actor.keyId, actor.userId, actor.authEpoch);
    const asset = await this.metadata.getAssetForCaller(input.skill_id, await context(this.metadata, actor));
    if (!asset || asset.team_id !== input.team_id || asset.asset_type !== "skill" || asset.owner_user_id !== actor.userId) throw new SkillRevisionError(404, "skill not found");
    if (!["approved", "active"].includes(asset.status) || asset.visibility === "private") throw new SkillRevisionError(403, "published non-private Skill required; private review policy is unchanged");
    const permission = await this.metadata.checkAssetPermissionForCaller({ user_id: actor.userId, asset_id: input.skill_id, action: "write" }, await context(this.metadata, actor));
    if (!permission.allowed) throw new SkillRevisionError(403, "skill write denied");
    // Source references are identifiers, never filesystem paths or unverified caller lineage.
    for (const source of input.source_refs) {
      const match = /^asset:([A-Za-z0-9_-]+):v([1-9][0-9]*)$/.exec(source);
      if (!match) throw new SkillRevisionError(400, "source_ref must be an authorized asset ID/version");
      const sourceAsset = await this.metadata.getAssetForCaller(match[1], await context(this.metadata, actor));
      if (!sourceAsset || sourceAsset.team_id !== input.team_id || sourceAsset.version !== Number(match[2]) ||
        !(await this.metadata.checkAssetPermissionForCaller({ user_id: actor.userId, asset_id: sourceAsset.asset_id, action: "read" }, await context(this.metadata, actor))).allowed) {
        throw new SkillRevisionError(403, "source reference unavailable");
      }
    }
    const existing = this.db.prepare("SELECT revision_id FROM skill_content_revisions WHERE skill_id=? AND operation_id=?").get(input.skill_id, input.operation_id) as { revision_id: string } | undefined;
    if (existing) {
      const row = this.row(existing.revision_id), p = JSON.parse(row.payload_json) as StagedPayload;
      if (row.submitter_id !== actor.userId || row.base_native_version !== input.expected_version || row.base_asset_version !== input.expected_asset_version || p.request_sha256 !== hash(JSON.stringify(input))) throw new SkillRevisionError(409, "operation payload mismatch");
      return this.get(existing.revision_id, actor);
    }
    const head = await this.backend.store.getHead(input.skill_id, input.team_id);
    if (!head || head.version !== input.expected_version || asset.version !== input.expected_asset_version) throw new SkillRevisionError(409, "native/asset expected_version conflict");
    const parsed = parseSkillFile(input.content); validateSkillFile(parsed);
    if (parsed.frontmatter.name !== head.name) throw new SkillRevisionError(400, "skill name cannot change");
    const files = new Map<string, SkillResourcePayload>();
    for (const entry of head.manifest) {
      const file = await this.backend.resources.readResource(head.skill_id, head.version, entry.path, "base64");
      if (!file) throw new SkillRevisionError(503, "base resource missing");
      files.set(entry.path, { path: entry.path, content: file.content, encoding: "base64", mime_type: entry.mime_type, is_executable: entry.is_executable });
    }
    for (const path of input.remove_paths ?? []) files.delete(path);
    for (const file of input.files ?? []) {
      if (!file.path || file.path.startsWith("/") || file.path.startsWith("\\") || file.path.includes("\0") || file.path.split(/[\\/]/).some(p => p === ".." || p === "." || !p)) throw new SkillRevisionError(400, "invalid resource path");
      files.set(file.path, { ...file, content: Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf-8").toString("base64"), encoding: "base64" });
    }
    const payload: StagedPayload = { content: input.content, name: head.name, description: parsed.frontmatter.description,
      files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)), source_refs: input.source_refs, request_sha256: hash(JSON.stringify(input)) };
    this.backend.resources.assertTotalSize([], payload.files, []);
    const json = JSON.stringify(payload), sha = hash(json), id = `skr-${randomUUID()}`, now = Date.now();
    await actor.revalidate();
    this.db.prepare("INSERT INTO skill_content_revisions(revision_id,skill_id,team_id,operation_id,submitter_id,submitter_epoch,submitter_key_id,base_native_version,base_asset_version,payload_json,payload_sha256,state,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,'submitting',?,?)")
      .run(id,input.skill_id,input.team_id,input.operation_id,actor.userId,actor.authEpoch,actor.keyId,input.expected_version,input.expected_asset_version,json,sha,now,now);
    let row = this.row(id); this.event(row, "submit.staged", actor.userId, { sha256: sha, source_refs: input.source_refs });
    const revision = await this.metadata.submitNativeSkillRevisionForCaller(input.skill_id, input.expected_asset_version,
      { content_ref: `skill-native:${id}:${sha}`, source_ref: JSON.stringify(input.source_refs) }, await context(this.metadata, actor));
    this.db.prepare("UPDATE skill_content_revisions SET metadata_revision_id=?,state='candidate',updated_at_ms=? WHERE revision_id=?").run(String(revision.revision_id),Date.now(),id);
    row=this.row(id);this.event(row,"submit.candidate",actor.userId,{metadata_revision_id:row.metadata_revision_id});
    return this.get(id, actor);
  }
  async review(id: string, expectedAsset: number, action: "approve" | "reject", note: string | undefined, actor: SkillRevisionActor): Promise<Record<string, unknown>> {
    let row = this.row(id); await this.authorize(row, actor, true);
    if (row.receipt_json) return JSON.parse(row.receipt_json);
    if (!row.metadata_revision_id) throw new SkillRevisionError(409, "submission journal requires explicit recovery");
    if (row.state === "rejected") throw new SkillRevisionError(409, "revision rejected");
    if (action === "reject") {
      await this.metadata.reviewAssetRevisionForCaller(row.metadata_revision_id, expectedAsset, "reject", note, await context(this.metadata, actor));
      const receipt = { revision_id: id, state: "rejected", native_version: row.base_native_version, asset_version: row.base_asset_version };
      this.db.prepare("UPDATE skill_content_revisions SET state='rejected',reviewer_id=?,reviewer_epoch=?,reviewer_key_id=?,receipt_json=?,updated_at_ms=? WHERE revision_id=?")
        .run(actor.userId,actor.authEpoch,actor.keyId!,JSON.stringify(receipt),Date.now(),id);
      this.event(row,"review.reject",actor.userId,{note}); return receipt;
    }
    const asset = await this.metadata.getAssetById(row.skill_id);
    const metaRevision = this.metaDb.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id=?").get(row.metadata_revision_id);
    const ref = `skill-native:${id}:${row.payload_sha256}`;
    const alreadyApproved = metaRevision?.status === "approved" && asset?.content_ref === ref && asset?.version === row.base_asset_version + 1;
    if (expectedAsset !== (alreadyApproved ? row.base_asset_version + 1 : row.base_asset_version) || asset?.version !== expectedAsset) throw new SkillRevisionError(409,"asset CAS conflict");
    const head = await this.backend.store.getHead(row.skill_id,row.team_id);
    if (!head || head.version !== row.base_native_version) throw new SkillRevisionError(409,"native CAS conflict");
    this.db.prepare("UPDATE skill_content_revisions SET state='promoting',reviewer_id=?,reviewer_epoch=?,reviewer_key_id=?,updated_at_ms=? WHERE revision_id=?")
      .run(actor.userId,actor.authEpoch,actor.keyId!,Date.now(),id);
    row=this.row(id); this.event(row,"promote.prepared",actor.userId,{base_native:head.version,expected_asset:expectedAsset});
    const store = this.backend.store as ISkillStore & { acquireVersionWrite(id:string,token:string):void;releaseVersionWrite(id:string,token:string):void;appendVersionSync(input:unknown):Skill };
    const token=randomUUID();store.acquireVersionWrite(row.skill_id,token);
    let transaction=false;
    try {
      // Existing destination bytes are allowed ONLY when identical to this immutable staging payload.
      const payload=JSON.parse(row.payload_json) as StagedPayload,version=head.version+1;
      const present=await this.backend.resources.listResources(row.skill_id,version);
      const wanted=new Map(payload.files.map(f=>[f.path,f]));
      for(const entry of present){const file=wanted.get(entry.path);const bytes=await this.backend.resources.readResource(row.skill_id,version,entry.path,"base64");if(!file||!bytes||bytes.content!==file.content)throw new SkillRevisionError(409,"unowned version directory; operator recovery required");}
      for(const file of payload.files)await this.backend.resources.writeResource(row.skill_id,version,file);
      const manifest=await this.backend.resources.listResources(row.skill_id,version);
      await this.authorize(row,actor,true);
      // No asynchronous work inside the native SQLite transaction. Metadata commit
      // comes first; the explicit promoting journal/fence covers its cross-DB gap.
      if(!alreadyApproved)await this.metadata.reviewAssetRevisionForCaller(row.metadata_revision_id!,expectedAsset,"approve",note,await context(this.metadata, actor));
      this.keyCurrent(row.submitter_key_id,row.submitter_id,row.submitter_epoch);
      this.keyCurrent(actor.keyId!,actor.userId,actor.authEpoch);
      this.db.exec("BEGIN IMMEDIATE");transaction=true;
      const fresh=this.db.prepare("SELECT version FROM skills WHERE skill_id=? AND team_id=? AND is_head=1 AND status='active'").get(row.skill_id,row.team_id);
      if(!fresh||Number(fresh.version)!==row.base_native_version)throw new SkillRevisionError(409,"native CAS conflict");
      const native=store.appendVersionSync({user_id:row.submitter_id,team_id:row.team_id,skill_id:row.skill_id,
        name:payload.name,description:payload.description,content:payload.content,content_hash:createHash("md5").update(payload.content).digest("hex"),
        manifest,storage_dir:this.backend.resources.versionDir(row.skill_id,version),owner_agent_id:head.owner_agent_id,
        metadata_json:JSON.stringify({...JSON.parse(head.metadata_json||"{}"),native_revision:{revision_id:id,payload_sha256:row.payload_sha256,source_refs:payload.source_refs,visibility:asset!.visibility}}),expected_version:head.version,write_token:token});
      // A crash after metadata approval and before native COMMIT leaves the previous
      // head intact and promoting+content_ref as an explicit recoverable fence.
      const receipt={revision_id:id,state:"published",native_version:native.version,asset_version:row.base_asset_version+1,payload_sha256:row.payload_sha256};
      this.db.prepare("UPDATE skill_content_revisions SET state='published',receipt_json=?,error=NULL,updated_at_ms=? WHERE revision_id=?").run(JSON.stringify(receipt),Date.now(),id);
      this.event(row,"promote.committed",actor.userId,receipt);
      this.db.exec("COMMIT");transaction=false;return receipt;
    }catch(error){
      if(transaction){try{this.db.exec("ROLLBACK");}catch{/* original failure */}}
      this.db.prepare("UPDATE skill_content_revisions SET error=?,updated_at_ms=? WHERE revision_id=?").run(String(error),Date.now(),id);
      this.event(row,"promote.interrupted",actor.userId,{error:String(error)});throw error;
    }finally{store.releaseVersionWrite(row.skill_id,token);}
  }
}
