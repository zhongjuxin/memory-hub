/** Operator-only offline migration. NOT imported by runtime/store/module.
 * Stop the candidate service, checkpoint/close SQLite, make an independent private byte backup,
 * then authorize BOTH exact file hashes. No discovery, automatic upgrade or network decode.
 * CLI: tsx credential-migrate-offline.ts --offline --database /candidate/db.sqlite
 *   --backup /private/backup.sqlite --database-sha256 HEX --backup-sha256 HEX --key-file /candidate/key
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TextDecoder } from "node:util";
import { createCredentialSecretBox, type CredentialScope } from "./secretbox.js";

export interface OfflineMigrationAuthorization {
  offline: true;
  database: string;
  backup: string;
  databaseSha256: string;
  backupSha256: string;
  keyFile: string;
}

function fail(): never { throw new Error("CREDENTIAL_OFFLINE_MIGRATION_REFUSED"); }
function privateSnapshot(path: string): { hash: string; dev: number; ino: number } {
  let fd: number | undefined;
  try {
    if (!isAbsolute(path) || realpathSync(path) !== resolve(path)) fail();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o777) !== 0o600 || st.uid !== process.getuid?.()) fail();
    return { hash: createHash("sha256").update(readFileSync(fd)).digest("hex"), dev: st.dev, ino: st.ino };
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function migrateCredentialsOffline(auth: OfflineMigrationAuthorization): { migrated: number; alreadyEncrypted: number } {
  if (auth.offline !== true || !/^[a-f0-9]{64}$/.test(auth.databaseSha256) ||
    !/^[a-f0-9]{64}$/.test(auth.backupSha256) || auth.databaseSha256 !== auth.backupSha256) fail();
  // A hot WAL cannot be authorized by the main database file hash. Require checkpoint + service stop.
  for (const base of [auth.database, auth.backup]) {
    if (existsSync(base + "-wal") && statSync(base + "-wal").size !== 0) fail();
  }
  const source = privateSnapshot(auth.database), backup = privateSnapshot(auth.backup);
  if ((source.dev === backup.dev && source.ino === backup.ino) || source.hash !== auth.databaseSha256 ||
    backup.hash !== auth.backupSha256) fail();
  const box = createCredentialSecretBox({ serverKeyFile: auth.keyFile });
  const db = new Database(auth.database, { fileMustExist: true });
  try {
    return db.transaction(() => {
      // IMMEDIATE lock acquired before rechecking authorized main-file bytes.
      if (privateSnapshot(auth.database).hash !== source.hash || privateSnapshot(auth.backup).hash !== backup.hash) fail();
      const rows = db.prepare("SELECT * FROM knowledge_source_credential").all() as Array<Record<string, string | null>>;
      let migrated = 0, alreadyEncrypted = 0;
      for (const row of rows) {
        const type = row.resource_type;
        if (type !== "wiki" && type !== "code-graph") fail();
        const table = type === "wiki" ? "knowledge_wiki" : "knowledge_code_graph";
        const id = type === "wiki" ? "wiki_id" : "code_graph_id";
        const owner = db.prepare(`SELECT team_id FROM ${table} WHERE service_id = ? AND ${id} = ? AND deleted_at IS NULL`)
          .get(row.service_id, row.resource_id) as { team_id: string } | undefined;
        if (!owner) fail();
        const scope: CredentialScope = { serviceId: row.service_id!, teamId: owner.team_id,
          resourceType: type, resourceId: row.resource_id!, providerId: row.provider_id! };
        const encoded = row.cred_secret;
        if (!encoded) fail();
        if (encoded.startsWith("ksc:")) {
          box.open(encoded, scope); // A wrong key must not silently skip encrypted rows.
          alreadyEncrypted++;
          continue;
        }
        if (encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) fail();
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.toString("base64") !== encoded) fail();
        let secret: string;
        try { secret = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { fail(); }
        if (!secret || !["bearer", "basic"].includes(row.cred_kind!)) fail();
        let extra: unknown;
        if (row.cred_extra_json) {
          extra = JSON.parse(row.cred_extra_json);
          if (!extra || typeof extra !== "object" || Array.isArray(extra)) fail();
        }
        const envelope = box.seal(JSON.stringify({ kind: row.cred_kind, secret,
          username: row.cred_username ?? undefined, extra }), scope);
        db.prepare("UPDATE knowledge_source_credential SET cred_secret = ?, cred_username = NULL, cred_extra_json = NULL WHERE service_id = ? AND resource_type = ? AND resource_id = ?")
          .run(envelope, row.service_id, type, row.resource_id);
        migrated++;
      }
      return { migrated, alreadyEncrypted };
    }).immediate();
  } catch {
    // Transaction rollback retains every original credential; never log native SQL or plaintext errors.
    fail();
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 11 || args[0] !== "--offline") fail();
    const expected = ["--database", "--backup", "--database-sha256", "--backup-sha256", "--key-file"];
    const values = expected.map((name, i) => { if (args[1 + i * 2] !== name) fail(); return args[2 + i * 2]!; });
    const result = migrateCredentialsOffline({ offline: true, database: values[0]!, backup: values[1]!,
      databaseSha256: values[2]!, backupSha256: values[3]!, keyFile: values[4]! });
    console.log(JSON.stringify(result));
  } catch {
    console.error("CREDENTIAL_OFFLINE_MIGRATION_REFUSED");
    process.exitCode = 1;
  }
}
