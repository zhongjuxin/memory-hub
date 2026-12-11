/** Explicit OFFLINE operator maintenance. Not exported as an HTTP/member API. */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { relative, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { acquireStandaloneWriterLock } from "../../gateway/standalone-writer-lock.js";
import type { SkillCore } from "./skill-core.js";
import type { MetadataService } from "../../metadata/service/metadata-service.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
export interface SkillReservationRecoveryInput {
  dataRoot: string;
  skillId: string;
  /** Exact stopped-writer reservation token; never selected by age. */
  token: string;
  /** Operator's prior cold evidence hashes; mismatches fail closed. */
  expectedHeadSha256: string;
  expectedDirectorySha256: string;
  operatorId: string;
}
export async function inspectSkillReservation(core: SkillCore, skillId: string): Promise<{ headSha256: string; directorySha256: string; reservation: unknown }> {
  const { store, resources } = core.getRevisionBackend();
  const db = (store as typeof store & { getRawDb(): DatabaseSync }).getRawDb();
  const head = await store.getHeadIncludingArchived(skillId);
  const version = (head?.version ?? 0) + 1;
  const files = await resources.listResources(skillId, version);
  const entries: Array<{ path: string; size_bytes: number; mime_type: string; is_executable: boolean; sha256: string }> = [];
  for (const file of files.sort((a,b)=>a.path.localeCompare(b.path))) {
    const bytes = await resources.readResource(skillId, version, file.path, "base64");
    if (!bytes) throw new Error("recovery resource disappeared");
    entries.push({ ...file, sha256: sha(bytes.content) });
  }
  return {
    headSha256: sha(JSON.stringify(head)), directorySha256: sha(JSON.stringify(entries)),
    reservation: db.prepare("SELECT * FROM skill_write_reservations WHERE skill_id=?").get(skillId) ?? null,
  };
}
export async function recoverSkillReservationOffline(core: SkillCore, input: SkillReservationRecoveryInput, metadata?: MetadataService): Promise<Record<string, unknown>> {
  if (!input.operatorId || !/^[a-f0-9]{64}$/.test(input.expectedHeadSha256) || !/^[a-f0-9]{64}$/.test(input.expectedDirectorySha256)) throw new Error("explicit operator and cold hashes required");
  const root = realpathSync(input.dataRoot);
  const { store } = core.getRevisionBackend();
  const db = (store as typeof store & { getRawDb(): DatabaseSync }).getRawDb();
  const main = db.prepare("PRAGMA database_list").all().find(row=>row.name === "main");
  if (!main?.file) throw new Error("offline recovery requires on-disk database");
  const rel = relative(root, realpathSync(String(main.file)));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("native database is not in the locked data root");
  const lock = acquireStandaloneWriterLock(root);
  try {
    // Possession of the OS-backed writer lock proves the prior owner is absent.
    // Never use pid reuse, wall-clock TTL or stale timestamps as proof.
    const observed = await inspectSkillReservation(core,input.skillId);
    if (observed.headSha256 !== input.expectedHeadSha256 || observed.directorySha256 !== input.expectedDirectorySha256) throw new Error("cold recovery evidence changed");
    const hasStaging = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='skill_content_revisions'").get();
    const pending = hasStaging ? db.prepare("SELECT * FROM skill_content_revisions WHERE skill_id=? AND state='promoting'").all(input.skillId) : [];
    for (const row of pending) {
      if (!metadata) throw new Error("promoting revision requires authority-aware offline recovery");
      const metaDb = metadata.getWorkerFenceAuthority().db;
      const revision = metaDb.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id=?").get(String(row.metadata_revision_id));
      const asset = await metadata.getAssetById(input.skillId);
      const payload = JSON.parse(String(row.payload_json)) as { files: Array<{path:string;content:string}> };
      if (sha(String(row.payload_json)) !== row.payload_sha256 || !asset || asset.team_id !== row.team_id ||
        asset.content_ref !== `skill-native:${row.revision_id}:${row.payload_sha256}` || Number(asset.version) !== Number(row.base_asset_version)+1 ||
        revision?.status !== "approved" || !["active","approved"].includes(asset.status)) throw new Error("promotion decision conflict; quarantine, do not clear reservation");
      for (const [actor,epoch,key] of [[row.submitter_id,row.submitter_epoch,row.submitter_key_id],[row.reviewer_id,row.reviewer_epoch,row.reviewer_key_id]]) {
        const current=metaDb.prepare("SELECT status,auth_epoch FROM meta_users WHERE user_id=?").get(String(actor));
        const credential=metaDb.prepare("SELECT status,expires_at FROM meta_user_keys WHERE key_id=? AND user_id=?").get(String(key),String(actor));
        if(!current||current.status!=="active"||Number(current.auth_epoch)!==Number(epoch)||credential?.status!=="active"||
          (credential.expires_at&&Date.parse(String(credential.expires_at))<=Date.now()))throw new Error("promotion authority revoked; quarantine without auto-resume");
      }
      metadata.getWorkerFenceAuthority().assertCurrent({actorId:String(row.submitter_id),teamId:String(row.team_id),assetIds:[input.skillId],actions:["read","write"],authEpoch:Number(row.submitter_epoch),operationId:String(row.operation_id),reviewer:{actorId:String(row.reviewer_id),authEpoch:Number(row.reviewer_epoch)}});
      const head=await store.getHead(input.skillId,String(row.team_id));
      if(head?.version!==Number(row.base_native_version))throw new Error("promotion base conflict");
      const wanted=new Map(payload.files.map(file=>[file.path,file.content]));
      for(const entry of await core.getRevisionBackend().resources.listResources(input.skillId,head.version+1)){
        const file=await core.getRevisionBackend().resources.readResource(input.skillId,head.version+1,entry.path,"base64");
        if(!file||wanted.get(entry.path)!==file.content)throw new Error("unknown promotion bytes; quarantine without deleting");
      }
    }
    const held = observed.reservation as { token?: string } | null;
    if (!held || held.token !== input.token) throw new Error("reservation token changed");
    db.exec(`CREATE TABLE IF NOT EXISTS skill_reservation_recovery_audit (
      skill_id TEXT NOT NULL, token TEXT NOT NULL, operator_id TEXT NOT NULL,
      head_sha256 TEXT NOT NULL, directory_sha256 TEXT NOT NULL, recovered_at_ms INTEGER NOT NULL,
      PRIMARY KEY(skill_id, token)
    );
    CREATE TRIGGER IF NOT EXISTS skill_reservation_recovery_audit_no_update BEFORE UPDATE ON skill_reservation_recovery_audit BEGIN SELECT RAISE(ABORT, 'immutable recovery audit'); END;
    CREATE TRIGGER IF NOT EXISTS skill_reservation_recovery_audit_no_delete BEFORE DELETE ON skill_reservation_recovery_audit BEGIN SELECT RAISE(ABORT, 'immutable recovery audit'); END;`);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO skill_reservation_recovery_audit VALUES (?,?,?,?,?,?)").run(input.skillId,input.token,input.operatorId,observed.headSha256,observed.directorySha256,Date.now());
      const changed=db.prepare("DELETE FROM skill_write_reservations WHERE skill_id=? AND token=?").run(input.skillId,input.token);
      if(Number(changed.changes)!==1)throw new Error("reservation CAS failed");
      db.exec("COMMIT");
    } catch(error) {db.exec("ROLLBACK");throw error;}
    return { skill_id: input.skillId, released: true, headSha256: observed.headSha256, directorySha256: observed.directorySha256, bodyDeleted: false };
  } finally { lock.release(); }
}
