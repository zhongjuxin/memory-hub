import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite';
// Node's real built-in SQLite (also on Node 22, where older Vite builtin lists omit sqlite).
// Keep the runtime resolution native rather than letting a bundler rewrite node:sqlite.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export interface SessionUser {
  user_id: string;
  username?: string;
  display_name?: string;
  email?: string;
  user_type?: string;
  status?: string;
}

/** Explicit public projection: never serialize a Core response or session wholesale. */
export function publicSessionUser(user: SessionUser | undefined): SessionUser | undefined {
  if (!user) return undefined;
  const result: SessionUser = { user_id: user.user_id };
  for (const key of ['username', 'display_name', 'email', 'user_type', 'status'] as const) {
    if (typeof user[key] === 'string') result[key] = user[key];
  }
  return result;
}

export interface IdpSession {
  token: string;
  instanceId: string;
  coreUserId: string;
  /** RAM only. Neither this key nor the session bearer is persisted by the ledger. */
  userKey: string;
  /** Server-only Core authentication generation, never part of publicSessionUser. */
  coreAuthEpoch: number;
  revocationEpoch: number;
  providerId: string;
  externalSubject: string;
  displayName?: string;
  user?: SessionUser;
  createdAt: number;
  expiresAt: number;
}

type SessionInput = Omit<IdpSession, 'token' | 'createdAt' | 'expiresAt' | 'revocationEpoch'>;
export interface SessionRevokeActor { session: IdpSession; scope: 'self' | 'instance'; requestId?: string }

export interface SessionStore {
  create(input: SessionInput): IdpSession;
  get(token: string | undefined): IdpSession | null;
  destroy(token: string | undefined): void;
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

/** Independent revocation ledger, NOT a persistent session/key store.
 * Shared mode requires the SAME file on a filesystem supporting SQLite locks.
 * It does not provide bearer roaming, session recovery, or arbitrary multi-host consensus.
 */
class RevocationLedger {
  private readonly db: SqliteDatabase;
  private readonly fileIdentity?: { dev: number; ino: number };

  constructor(private readonly path?: string) {
    if (path) {
      if (!isAbsolute(path) || path === ':memory:') throw new Error('session revocation ledger requires an absolute file path');
      const root = parse(path).root;
      let current = root;
      const directories = relative(root, dirname(path)).split(sep).filter(Boolean);
      for (const part of directories) {
        current = join(current, part);
        try { mkdirSync(current, { mode: 0o700 }); } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
        const stat = lstatSync(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe ledger directory');
      }
      const directory = lstatSync(dirname(path));
      if ((directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()) throw new Error('ledger directory must be owner-only (0700)');
      const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
          throw new Error('ledger must be an owner-only regular file (0600), without hardlinks');
        }
        this.fileIdentity = { dev: stat.dev, ino: stat.ino };
      } finally { closeSync(fd); }
      this.checkPath();
    }
    this.db = new DatabaseSync(path ?? ':memory:');
    this.db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS session_epochs (
        instance_id TEXT NOT NULL, user_id TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch >= 0),
        PRIMARY KEY(instance_id,user_id));
      CREATE TABLE IF NOT EXISTS session_hashes (
        token_hash TEXT PRIMARY KEY, instance_id TEXT NOT NULL, user_id TEXT NOT NULL,
        epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS session_revocations (
        id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL, target_user_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL, actor_token_hash TEXT NOT NULL, scope TEXT NOT NULL,
        epoch INTEGER NOT NULL, created_at INTEGER NOT NULL, request_id TEXT);
    `);
  }

  private checkPath(): void {
    if (!this.path) return;
    // Detect removed/replaced files, links, and unsafe SQLite sidecars before each operation.
    let current = parse(this.path).root;
    for (const part of relative(current, dirname(this.path)).split(sep).filter(Boolean)) {
      current = join(current, part);
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe ledger directory');
    }
    const directory = lstatSync(dirname(this.path));
    if ((directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()) throw new Error('unsafe ledger directory permissions');
    const stat = lstatSync(this.path);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() ||
        stat.dev !== this.fileIdentity?.dev || stat.ino !== this.fileIdentity?.ino) throw new Error('unsafe or replaced ledger file');
    for (const suffix of ['-journal', '-wal', '-shm']) {
      try {
        const sidecar = lstatSync(this.path + suffix);
        if (!sidecar.isFile() || sidecar.nlink !== 1 || (sidecar.mode & 0o077) !== 0 || sidecar.uid !== process.getuid?.()) {
          throw new Error('unsafe ledger sidecar');
        }
      } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    }
  }

  private epoch(instanceId: string, userId: string): number {
    const row = this.db.prepare('SELECT epoch FROM session_epochs WHERE instance_id=? AND user_id=?').get(instanceId, userId);
    const epoch = row ? Number(row.epoch) : 0;
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('invalid ledger epoch');
    return epoch;
  }

  private transaction<T>(work: () => T): T {
    this.checkPath();
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.db.exec('COMMIT'); return result; }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  register(session: Omit<IdpSession, 'revocationEpoch'>): number {
    return this.transaction(() => {
      const epoch = this.epoch(session.instanceId, session.coreUserId);
      this.db.prepare('INSERT INTO session_hashes(token_hash,instance_id,user_id,epoch,expires_at) VALUES(?,?,?,?,?)')
        .run(tokenHash(session.token), session.instanceId, session.coreUserId, epoch, session.expiresAt);
      return epoch;
    });
  }

  current(session: IdpSession): boolean {
    this.checkPath();
    // One statement/snapshot: never cache epochs across requests or SQLite connections.
    const row = this.db.prepare(`SELECT h.epoch, h.revoked_at, h.expires_at, COALESCE(e.epoch,0) AS current_epoch
      FROM session_hashes h LEFT JOIN session_epochs e ON e.instance_id=h.instance_id AND e.user_id=h.user_id
      WHERE h.token_hash=? AND h.instance_id=? AND h.user_id=?`).get(tokenHash(session.token), session.instanceId, session.coreUserId);
    return !!row && row.revoked_at === null && Number(row.expires_at) > Date.now() &&
      Number(row.epoch) === session.revocationEpoch && Number(row.current_epoch) === session.revocationEpoch;
  }

  destroy(token: string): void {
    this.checkPath();
    this.db.prepare('UPDATE session_hashes SET revoked_at=COALESCE(revoked_at,?) WHERE token_hash=?').run(Date.now(), tokenHash(token));
  }

  revokeAll(instanceId: string, userId: string, actor: SessionRevokeActor): number {
    return this.transaction(() => {
      if (!this.current(actor.session) || actor.session.instanceId !== instanceId) throw new Error('revocation actor session is stale');
      const epoch = this.epoch(instanceId, userId) + 1;
      if (!Number.isSafeInteger(epoch)) throw new Error('ledger epoch exhausted');
      this.db.prepare(`INSERT INTO session_epochs(instance_id,user_id,epoch) VALUES(?,?,?)
        ON CONFLICT(instance_id,user_id) DO UPDATE SET epoch=excluded.epoch`).run(instanceId, userId, epoch);
      this.db.prepare(`INSERT INTO session_revocations(instance_id,target_user_id,actor_user_id,actor_token_hash,scope,epoch,created_at,request_id)
        VALUES(?,?,?,?,?,?,?,?)`).run(instanceId, userId, actor.session.coreUserId, tokenHash(actor.session.token), actor.scope, epoch, Date.now(), actor.requestId ?? null);
      return epoch;
    });
  }

  close(): void { this.db.close(); }
}

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, IdpSession>();
  private readonly ledger: RevocationLedger;
  readonly profile: 'shared-sqlite-ledger' | 'process-local';

  constructor(private readonly ttlSeconds: number, ledgerPath?: string) {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) throw new Error('session TTL must be positive');
    this.ledger = new RevocationLedger(ledgerPath);
    this.profile = ledgerPath ? 'shared-sqlite-ledger' : 'process-local';
  }

  create(input: SessionInput): IdpSession {
    if (!Number.isSafeInteger(input.coreAuthEpoch) || input.coreAuthEpoch < 1) throw new Error('verified Core epoch required');
    const now = Date.now();
    const prepared = { ...input, token: randomUUID(), createdAt: now, expiresAt: now + this.ttlSeconds * 1000 };
    const session: IdpSession = { ...prepared, revocationEpoch: this.ledger.register(prepared) };
    this.sessions.set(session.token, session);
    return session;
  }

  get(token: string | undefined): IdpSession | null {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    try {
      if (session.expiresAt > Date.now() && this.ledger.current(session)) return session;
    } catch { /* An unavailable/replaced/corrupt ledger must never authenticate. */ }
    this.sessions.delete(token);
    return null;
  }

  destroy(token: string | undefined): void {
    if (!token) return;
    this.sessions.delete(token);
    // Also supports logout on another replica without knowing its RAM credentials.
    this.ledger.destroy(token);
  }

  revokeAll(instanceId: string, userId: string, actor: SessionRevokeActor): number {
    return this.ledger.revokeAll(instanceId, userId, actor);
  }

  close(): void { this.sessions.clear(); this.ledger.close(); }
}
