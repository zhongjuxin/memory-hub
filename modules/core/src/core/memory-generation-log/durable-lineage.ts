import { authorityKey, sqliteAuthorityPath, validateDerivedInputs, withDerivedAuthorityRawRead } from "./derived-authority.js";
import { createHash } from "node:crypto";
import type { MemoryRecord } from "../record/l1-writer.js";
import type { ProfileRecord } from "../store/types.js";
import type { MemoryGenerationPromptRef, MemoryGenerationRefRecord } from "./types.js";
import type { IMemoryStore } from "../store/types.js";
import { StorageAdapter } from "../storage/adapter.js";
import type { IStorageBackend, StorageObject, ListObjectsOptions, ListResult, PutObjectOptions } from "../storage/types.js";
import { currentWorker } from "../state/trusted-worker.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { prepareProfilePublication, commitProfilePublication, rollbackProfilePublication, withProfilePublicationBypass, type ProfileRefUndo } from "./profile-publication.js";

export const lineageHash = (value: string): string => createHash("sha256").update(value).digest("hex");
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export interface DurableLineageRef {
  layer: "l1" | "l2" | "l3";
  record_id: string;
  version: number | string;
  version_kind: "store_version" | "content_sha256";
  snapshot_key: string;
  snapshot_sha256: string;
  lineage_key?: string;
}
export interface DurableLineage {
  schema_version: 1;
  layer: "l2" | "l3";
  scope: string;
  generation_id: string;
  strategy: { model?: string; prompt_mode?: string; prompt: MemoryGenerationPromptRef; config: unknown };
  strategy_sha256: string;
  input_refs: DurableLineageRef[];
  output_refs: DurableLineageRef[];
}
function refKey(scope: string, layer: string, id: string, version: number | string): string {
  return `.metadata/lineage/refs/${lineageHash(canonical([scope, layer, id, version]))}.json`;
}
async function checkFence(): Promise<void> { await currentWorker()?.check(); }
async function immutable(storage: StorageAdapter, prefix: string, value: unknown): Promise<{ key: string; hash: string }> {
  const bytes = canonical(value); const hash = lineageHash(bytes); const key = `.metadata/lineage/${prefix}/${hash}.json`;
  const previous = await storage.readFile(key);
  if (previous !== null && previous !== bytes) throw new Error("LINEAGE_IMMUTABLE_CONFLICT");
  await checkFence();
  if (previous === null) await storage.writeFile(key, bytes);
  return { key, hash };
}
/** Versions are exact store versions for L1 and content-addressed revisions for file profiles.
 * A local profile's placeholder numeric version=0 is never presented as an authoritative version. */
export async function snapshotLineageInputs(storage: StorageAdapter, scope: string, records: Array<MemoryRecord | ProfileRecord>): Promise<DurableLineageRef[]> {
  const refs: DurableLineageRef[] = [];
  for (const record of records) {
    const profile = "filename" in record;
    const layer = profile ? record.type : "l1";
    if (!profile && (!Number.isSafeInteger(record.version) || record.version! < 0)) throw new Error("LINEAGE_L1_VERSION_UNKNOWN");
    const version = profile ? `sha256:${lineageHash(record.content)}` : record.version!;
    const snapshot = await immutable(storage, "snapshots", { scope, layer, record });
    const pointer = await storage.readFile(refKey(scope, layer, record.id, version));
    let lineageKey: string | undefined;
    if (pointer !== null) {
      const parsed: unknown = JSON.parse(pointer);
      if (!parsed || typeof parsed !== "object" || !("lineage_key" in parsed) || typeof parsed.lineage_key !== "string") throw new Error("LINEAGE_POINTER_INVALID");
      lineageKey = parsed.lineage_key;
    }
    refs.push({ layer, record_id: record.id, version, version_kind: profile ? "content_sha256" : "store_version", snapshot_key: snapshot.key, snapshot_sha256: snapshot.hash, ...(lineageKey ? { lineage_key: lineageKey } : {}) });
  }
  return refs;
}
export async function persistDurableLineage(storage: StorageAdapter, input: Omit<DurableLineage, "schema_version" | "strategy_sha256" | "output_refs"> & { outputs: ProfileRecord[] }): Promise<string> {
  const outputRefs = await snapshotLineageInputs(storage, input.scope, input.outputs);
  const { outputs: _outputs, ...rest } = input;
  const manifest: DurableLineage = { ...rest, schema_version: 1, strategy_sha256: lineageHash(canonical(input.strategy)), output_refs: outputRefs };
  const saved = await immutable(storage, "generations", manifest);
  for (const ref of outputRefs) {
    await checkFence();
    await storage.writeFile(refKey(input.scope, ref.layer, ref.record_id, ref.version), canonical({ lineage_key: saved.key, lineage_sha256: saved.hash }));
  }
  if (storage.getBackend() instanceof ProfileFilePublication) await (storage.getBackend() as ProfileFilePublication).stageAuthority(input.scope, saved.key, input.outputs);
  return saved.key;
}
export async function stageLineageRefOutbox(storage: StorageAdapter, generationId: string, records: MemoryGenerationRefRecord[]): Promise<void> {
  await storage.writeFile(`.metadata/lineage/ref-outbox/${lineageHash(generationId)}.json`, canonical({ schema_version: 1, records }));
}
/** Durable refs delivery is replayable metadata-only work, never a model/external replay. */
export async function recoverLineageRefOutbox(storage: StorageAdapter, store: IMemoryStore): Promise<number> {
  let delivered = 0;
  for (const file of await storage.readdirNames(".metadata/lineage/ref-outbox/", ".json")) {
    const key = `.metadata/lineage/ref-outbox/${file}`;
    const raw = await storage.readFile(key);
    if (raw === null) throw new Error("LINEAGE_REF_OUTBOX_MISSING");
    const outbox = JSON.parse(raw) as { schema_version: number; records: MemoryGenerationRefRecord[] };
    if (outbox.schema_version !== 1 || !Array.isArray(outbox.records) || !store.upsertMemoryGenerationRefs) throw new Error("LINEAGE_REF_OUTBOX_INVALID_OR_UNSUPPORTED");
    await checkFence();
    await store.upsertMemoryGenerationRefs(outbox.records);
    // The optional getter verifies actual persistence instead of trusting a swallowed adapter error.
    if (!currentWorker() && store.getMemoryGenerationRef) for (const record of outbox.records) {
      const saved = await store.getMemoryGenerationRef(record.layer, record.memory_id);
      if (!saved || saved.generation_id !== record.generation_id || saved.generation_log_key !== record.generation_log_key) throw new Error("LINEAGE_REF_NOT_DURABLE");
    }
    await storage.unlink(key);
    delivered++;
  }
  return delivered;
}
export async function resolveDurableLineage(storage: StorageAdapter, key: string): Promise<DurableLineage> {
  if (!/^\.metadata\/lineage\/generations\/[a-f0-9]{64}\.json$/.test(key)) throw new Error("LINEAGE_KEY_INVALID");
  const bytes = await storage.readFile(key);
  if (bytes === null || !key.endsWith(`/${lineageHash(bytes)}.json`)) throw new Error("LINEAGE_MANIFEST_MISSING_OR_CORRUPT");
  const manifest = JSON.parse(bytes) as DurableLineage;
  if (manifest.schema_version !== 1 || !Array.isArray(manifest.input_refs) || !Array.isArray(manifest.output_refs) || lineageHash(canonical(manifest.strategy)) !== manifest.strategy_sha256) throw new Error("LINEAGE_MANIFEST_INVALID");
  for (const ref of [...manifest.input_refs, ...manifest.output_refs]) {
    if (!/^\.metadata\/lineage\/snapshots\/[a-f0-9]{64}\.json$/.test(ref.snapshot_key)) throw new Error("LINEAGE_SNAPSHOT_KEY_INVALID");
    const snapshot = await storage.readFile(ref.snapshot_key);
    if (snapshot === null || lineageHash(snapshot) !== ref.snapshot_sha256) throw new Error("LINEAGE_SNAPSHOT_MISSING_OR_CORRUPT");
  }
  return manifest;
}

/** File-profile publication is an undoable multi-object operation, not a cross-DB transaction.
 * Worker callers flush only into task-private staging; independent publisher owns commit fences.
 * Local callers retain exact bytes and restore already-written files on any publication failure. */
export class ProfileFilePublication implements IStorageBackend {
  readonly type = "local" as const;
  private overlay = new Map<string, Buffer | null>();
  private before = new Map<string, Buffer | null>();
  private refUndo: ProfileRefUndo[] = [];
  private refStore?: IMemoryStore;
  private authority?: { native?: import("node:sqlite").DatabaseSync; root: string; db: string; scope: string; refs: DurableLineageRef[] };
  bindAuthority(store: IMemoryStore | undefined, scope: string, refs: DurableLineageRef[], trustedDbPath = "vectors.db"): void {
    if (currentWorker()) { this.authority = { root: "", db: trustedDbPath, scope, refs }; return; }
    if (!(this.base instanceof LocalStorageBackend)) throw new Error("DERIVED_AUTHORITY_LOCAL_REQUIRED");
    const root = this.base.getPublicationRoot();
    const db = sqliteAuthorityPath(root, store);
    if (db && db !== this.base.getAuthorityDbPath()) throw new Error("DERIVED_AUTHORITY_TRUSTED_CONFIG_MISMATCH");
    if (!db && refs.length) throw new Error("DERIVED_AUTHORITY_STORE_REQUIRED");
    if (db) this.authority = { root, db, scope, refs, native: (store as IMemoryStore & { getRawDb?: () => import("node:sqlite").DatabaseSync }).getRawDb?.() };
  }
  private checkAuthority(): void {
    const a = this.authority;
    if (a?.root && !validateDerivedInputs(a.root, a.db, a.scope, a.refs, key => this.overlay.get(key)?.toString("utf8"), a.native)) throw new Error("DERIVED_SOURCE_WITHDRAWN");
  }
  async stageAuthority(scope: string, lineageKey: string, outputs: ProfileRecord[]): Promise<void> {
    const a = this.authority;
    if (!a) return;
    if (scope !== a.scope) throw new Error("DERIVED_AUTHORITY_SCOPE_MISMATCH");
    for (const profile of outputs) {
      const prefix = scope === "global" ? "" : `profiles/${encodeURIComponent(scope)}/`;
      const key = `${prefix}${profile.type === "l2" ? "scene_blocks/" : ""}${profile.filename}`;
      await this.putObject(`.metadata/lineage/tracked/${lineageHash(key)}.json`, canonical({ schema_version: 1, key }));
      await this.putObject(authorityKey(key), canonical({ schema_version: 1, key, scope, db_path: a.db, content_sha256: lineageHash(profile.content), lineage_key: lineageKey }));
    }
  }
  async captureRefUndo(store: IMemoryStore, records: MemoryGenerationRefRecord[]): Promise<void> {
    if (currentWorker()) {
      if (!store.upsertMemoryGenerationRefs) throw new Error("LINEAGE_REF_STORE_UNSUPPORTED");
      await store.upsertMemoryGenerationRefs(records); // taskStore stages the operation; independent publisher owns undo.
      return;
    }
    if (!store.getMemoryGenerationRef || !store.restoreMemoryGenerationRefsAtomic) throw new Error("LINEAGE_REF_UNDO_UNSUPPORTED");
    this.refStore = store;
    this.refUndo = await Promise.all(records.map(async after => ({ generationRefId: after.generation_ref_id, before: await store.getMemoryGenerationRef!(after.layer, after.memory_id), after })));
  }
  constructor(private readonly base: IStorageBackend) {
    if (base.type === "rowfs") throw new Error("LINEAGE_ROWFS_PUBLICATION_UNSUPPORTED");
  }
  private async remember(key: string): Promise<void> {
    if (!this.before.has(key)) this.before.set(key, (await withDerivedAuthorityRawRead(() => this.base.getObject(key)))?.content ?? null);
  }
  async getObject(key: string): Promise<StorageObject | null> {
    if (!this.overlay.has(key)) return this.base.getObject(key);
    const bytes = this.overlay.get(key);
    return bytes == null ? null : { key, content: bytes, size: bytes.length, lastModified: new Date() };
  }
  async putObject(key: string, value: string | Buffer, _options?: PutObjectOptions): Promise<void> { await this.remember(key); this.overlay.set(key, Buffer.from(value)); }
  async appendObject(key: string, value: string | Buffer): Promise<void> {
    const old = await this.getObject(key);
    const digestBackend = this.base as IStorageBackend & { getPublicationPreimageHash?: (key: string) => Promise<string | null> };
    if (old === null && !this.overlay.has(key) && digestBackend.getPublicationPreimageHash && await digestBackend.getPublicationPreimageHash(key) !== null) throw new Error("PROFILE_APPEND_WITHHELD");
    await this.putObject(key, Buffer.concat([old?.content ?? Buffer.alloc(0), Buffer.from(value)]));
  }
  async exists(key: string): Promise<boolean> { return (await this.getObject(key)) !== null; }
  async listObjects(prefix: string, options?: ListObjectsOptions): Promise<ListResult> {
    const listed = await this.base.listObjects(prefix, options); const entries = new Map(listed.entries.map(e => [e.key, e]));
    for (const [key, value] of this.overlay) if (key.startsWith(prefix)) {
      if (value === null) entries.delete(key);
      else entries.set(key, { key, size: value.length, lastModified: new Date(), isDirectory: false });
    }
    return { ...listed, entries: [...entries.values()] };
  }
  async deleteObject(key: string): Promise<void> { await this.remember(key); this.overlay.set(key, null); }
  async deleteByPrefix(prefix: string): Promise<number> { const listed = await this.listObjects(prefix, { recursive: true }); for (const entry of listed.entries) if (!entry.isDirectory) await this.deleteObject(entry.key); return listed.entries.length; }
  async publish(finalize?: () => Promise<void>): Promise<void> {
    if (!this.overlay.size) { await finalize?.(); return; }
    this.checkAuthority();
    const local = !currentWorker() && this.base instanceof LocalStorageBackend ? this.base : undefined;
    if (!currentWorker() && !local) throw new Error("LINEAGE_PROFILE_ATOMIC_LOCAL_REQUIRED");
    const root = local?.getPublicationRoot();
    const operationId = root ? prepareProfilePublication(root, [...this.overlay].map(([key, after]) => ({ key, before: this.before.get(key) ?? null, after })), { refsUndo: this.refUndo }) : undefined;
    return withProfilePublicationBypass(async () => {
    const applied: string[] = [];
    try {
      for (const [key, bytes] of this.overlay) {
        await checkFence();
        const actual = (await withDerivedAuthorityRawRead(() => this.base.getObject(key)))?.content ?? null;
        const expected = this.before.get(key) ?? null;
        if ((actual === null) !== (expected === null) || (actual && expected && !actual.equals(expected))) throw new Error("PROFILE_PUBLICATION_CONFLICT");
        applied.push(key);
        if (bytes === null) await this.base.deleteObject(key); else await this.base.putObject(key, bytes);
      }
      if (this.refUndo.length && this.refStore?.upsertMemoryGenerationRefs) {
        await this.refStore.upsertMemoryGenerationRefs(this.refUndo.map(r => r.after));
        for (const undo of this.refUndo) {
          const saved = await this.refStore.getMemoryGenerationRef!(undo.after.layer, undo.after.memory_id);
          if (!saved || saved.generation_id !== undo.after.generation_id || saved.generation_log_key !== undo.after.generation_log_key) throw new Error("LINEAGE_REF_NOT_DURABLE");
        }
      }
      await finalize?.();
      this.checkAuthority();
      if (root && operationId) commitProfilePublication(root, operationId);
    } catch (error) {
      // Task-private staging is discarded by the worker on failure. Do not stage compensating writes.
      if (!currentWorker()) {
        if (this.refUndo.length && !await this.refStore?.restoreMemoryGenerationRefsAtomic?.(this.refUndo)) throw new Error("PROFILE_PUBLICATION_REFS_UNDO_CONFLICT", { cause: error });
        if (root && operationId) { rollbackProfilePublication(root, operationId); throw error; }
        for (const key of applied.reverse()) {
          const before = this.before.get(key);
          const current = (await this.base.getObject(key))?.content ?? null;
          const after = this.overlay.get(key) ?? null;
          if ((current === null) !== (after === null) || (current && after && !current.equals(after))) {
            if ((current === null) === (before == null) && (!current || !before || current.equals(before))) continue;
            throw new Error("PROFILE_PUBLICATION_ROLLBACK_CONFLICT", { cause: error });
          }
          if (before == null) await this.base.deleteObject(key); else await this.base.putObject(key, before);
        }
      }
      throw error;
    }
    });
  }
}
