import { createRequire } from 'node:module';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

type SqlDb = { exec(sql: string): void; prepare(sql: string): { get(...args: unknown[]): any; run(...args: unknown[]): { changes: number } }; close(): void };
const require = createRequire(import.meta.url);

/** Shared SQLite path must be on one local durable volume, not an NFS lock file.
 * Receipts contain IDs/hash only: never owner keys, tokens or callback contents.
 * Core also commits an event receipt with the actual knowledge row, closing the
 * unavoidable receiver-crash-after-Core-commit-before-local-ACK window. */
export class CallbackReceipts {
  private readonly db: SqlDb;
  constructor(path: string) {
    if (!path || path === ':memory:') throw new Error('CALLBACK_DURABLE_PATH_REQUIRED');
    mkdirSync(dirname(path), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS callback_receipt(event_id TEXT PRIMARY KEY, resource_key TEXT NOT NULL,
        version INTEGER NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, completed_at TEXT);
      CREATE TABLE IF NOT EXISTS callback_resource(resource_key TEXT PRIMARY KEY, version INTEGER NOT NULL,
        terminal INTEGER NOT NULL DEFAULT 0, rank INTEGER NOT NULL DEFAULT -1, percent REAL NOT NULL DEFAULT 0,
        lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0);`);
  }
  claim(key: string, eventId: string, version: number, terminal: boolean, rank: number, percent: number):
    { kind: 'claimed'; token: string } | { kind: 'duplicate' | 'stale' | 'busy' } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const receipt = this.db.prepare('SELECT state FROM callback_receipt WHERE event_id=?').get(eventId);
      if (receipt?.state === 'completed') { this.db.exec('COMMIT'); return { kind: 'duplicate' }; }
      const row = this.db.prepare('SELECT * FROM callback_resource WHERE resource_key=?').get(key);
      if (row && (version < row.version || (version === row.version && (row.terminal ||
        (!terminal && (rank < row.rank || (rank === row.rank && percent < row.percent))))))) {
        this.db.exec('COMMIT'); return { kind: row.terminal && version === row.version && terminal ? 'duplicate' : 'stale' };
      }
      if (row?.lease_until > Date.now()) { this.db.exec('COMMIT'); return { kind: 'busy' }; }
      const token = randomUUID();
      this.db.prepare(`INSERT INTO callback_resource(resource_key,version,lease_token,lease_until) VALUES(?,?,?,?)
        ON CONFLICT(resource_key) DO UPDATE SET lease_token=excluded.lease_token,lease_until=excluded.lease_until`).run(key, version, token, Date.now()+30000);
      this.db.prepare(`INSERT INTO callback_receipt(event_id,resource_key,version,state,created_at) VALUES(?,?,?,'pending',?)
        ON CONFLICT(event_id) DO NOTHING`).run(eventId,key,version,new Date().toISOString());
      this.db.exec('COMMIT'); return { kind: 'claimed', token };
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  finish(key: string, eventId: string, token: string, version: number, terminal: boolean, rank: number, percent: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare(`UPDATE callback_resource SET version=?,terminal=?,rank=?,percent=?,lease_token=NULL,lease_until=0
        WHERE resource_key=? AND lease_token=? AND version<=?`).run(version, terminal?1:0, rank, percent, key, token, version).changes;
      if (changed) this.db.prepare("UPDATE callback_receipt SET state='completed',completed_at=? WHERE event_id=?").run(new Date().toISOString(), eventId);
      this.db.exec('COMMIT'); return changed === 1;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  release(key: string, token: string): void {
    this.db.prepare('UPDATE callback_resource SET lease_token=NULL,lease_until=0 WHERE resource_key=? AND lease_token=?').run(key, token);
  }
  close(): void { this.db.close(); }
}
