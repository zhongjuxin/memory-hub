import { constants, openSync, closeSync, lstatSync, chmodSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const STANDALONE_WRITER_LOCK_FILE = ".standalone-writer-lock.sqlite";

export interface StandaloneWriterLock {
  readonly root: string;
  release(): void;
}

/**
 * A process-lifetime SQLite OS lock, NOT a PID/lease file and NOT the memory DB.
 * Never unlink this file: replacing its inode would allow two owners. SQLite's
 * rollback-journal EXCLUSIVE transaction excludes other connections/processes;
 * closing the connection (including on crash) releases the kernel locks.
 * The root must be local storage with working SQLite filesystem locking.
 */
export function acquireStandaloneWriterLock(dataRoot: string): StandaloneWriterLock {
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const root = realpathSync(dataRoot);
  const lockPath = join(root, STANDALONE_WRITER_LOCK_FILE);
  // Pre-create with private permissions; do not follow a substituted lock symlink
  // or accept hardlinks to a different file. No credentials or owner data stored.
  try {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // Never open/close an existing inode with fs: closing ANY descriptor can
  // release this process's POSIX SQLite locks. Let SQLite manage its own FDs.
  const stat = lstatSync(lockPath);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid standalone writer lock file");
  if ((stat.mode & 0o777) !== 0o600) chmodSync(lockPath, 0o600);

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(lockPath);
    // WAL permits concurrent readers and is inappropriate for this lock file.
    // Do not wait: a contender must fail before any application initialization.
    db.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;");
  } catch (error) {
    db?.close();
    const sqliteCode = (error as { errcode?: number }).errcode;
    const failure = new Error(sqliteCode === 5 || sqliteCode === 6
      ? "Standalone data root already has an active writer"
      : "Cannot acquire standalone data root writer lock");
    Object.assign(failure, { code: sqliteCode === 5 || sqliteCode === 6
      ? "STANDALONE_WRITER_LOCKED" : "STANDALONE_WRITER_LOCK_UNAVAILABLE" });
    throw failure;
  }

  const connection = db;
  let released = false;
  return {
    root,
    release() {
      if (released) return;
      // close() rolls back the empty transaction. Mark released only on success.
      connection.close();
      released = true;
    },
  };
}
