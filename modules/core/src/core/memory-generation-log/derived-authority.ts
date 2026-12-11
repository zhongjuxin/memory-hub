import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import type { IMemoryStore } from "../store/types.js";
import type { DurableLineageRef } from "./durable-lineage.js";
import { stripSceneNavigation } from "../scene/scene-navigation.js";
import { buildProfileIsolationScope, buildProfileStableId } from "../profile/profile-scope.js";
const rawAuthorityRead = new AsyncLocalStorage<boolean>();
/** Internal before-image reads only; never wrap publication/finalize callbacks. */
export function withDerivedAuthorityRawRead<T>(fn: () => T): T { return rawAuthorityRead.run(true, fn); }

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
export const authorityKey = (key: string): string => `.metadata/lineage/authority/${hash(key)}.json`;
export function sqliteAuthorityPath(root: string, store?: IMemoryStore): string | undefined {
  const raw = (store as IMemoryStore & { getRawDb?: () => { prepare(sql: string): { all(): unknown[] } } })?.getRawDb?.();
  const main = raw?.prepare("PRAGMA database_list").all().find((row: any) => row.name === "main") as { file?: string } | undefined;
  if (!main?.file) return undefined;
  const relative = path.relative(fs.realpathSync(root), fs.realpathSync(main.file));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("DERIVED_AUTHORITY_DB_OUTSIDE_ROOT");
  checkedAuthorityTarget(root, relative);
  return relative;
}
function checkedAuthorityTarget(root: string, dbPath: string): string {
  root = path.resolve(root);
  if (!dbPath || path.isAbsolute(dbPath) || dbPath.includes("\\") || dbPath.includes("\0") || dbPath.split("/").some(part => !part || part === "." || part === "..")) throw new Error("DERIVED_AUTHORITY_DB_PATH_INVALID");
  const target = path.resolve(root, dbPath);
  // Walk all the way to filesystem root: root itself and ancestors cannot be links.
  for (let current = target;;) {
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error("DERIVED_AUTHORITY_DB_SYMLINK");
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (fs.lstatSync(target).nlink !== 1) throw new Error("DERIVED_AUTHORITY_DB_HARDLINK");
  return target;
}
function safeRead(root: string, key: string, overlay?: (key: string) => string | undefined): string {
  if (!/^\.metadata\/lineage\/(generations|snapshots)\/[a-f0-9]{64}\.json$/.test(key)) throw new Error("DERIVED_AUTHORITY_KEY_INVALID");
  const file = path.join(root, key);
  const bytes = overlay?.(key) ?? fs.readFileSync(file, "utf8");
  if (!key.endsWith(`/${hash(bytes)}.json`)) throw new Error("DERIVED_AUTHORITY_DIGEST_INVALID");
  return bytes;
}
/** Exact source revisions, not the historical author's current membership, govern derivations. */
export function validateDerivedInputs(root: string, dbPath: string, scope: string, refs: DurableLineageRef[], overlay?: (key: string) => string | undefined, trustedDb?: DatabaseSync): boolean {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  root = path.resolve(root);
  const target = checkedAuthorityTarget(root, dbPath);
  if (fs.lstatSync(target).nlink !== 1) throw new Error("DERIVED_AUTHORITY_DB_HARDLINK");
  // A publisher must observe its own uncommitted source changes. Its caller
  // owns the transaction and connection lifecycle; fresh readers own theirs.
  const db = trustedDb ?? new DatabaseSync(target, { readOnly: true });
  if (trustedDb) {
    const main = trustedDb.prepare("PRAGMA database_list").all().find((row: any) => row.name === "main") as { file?: string } | undefined;
    if (!main?.file || fs.realpathSync(main.file) !== fs.realpathSync(target)) throw new Error("DERIVED_AUTHORITY_TRUSTED_DB_MISMATCH");
  } else db.exec("BEGIN");
  const active = new Set<string>();
  let remaining = 10000;
  try {
    const visit = (ref: DurableLineageRef): boolean => {
      if (--remaining < 0) throw new Error("DERIVED_AUTHORITY_GRAPH_LIMIT");
      const snapshot = JSON.parse(safeRead(root, ref.snapshot_key, overlay));
      if (hash(safeRead(root, ref.snapshot_key, overlay)) !== ref.snapshot_sha256 || snapshot.scope !== scope || snapshot.layer !== ref.layer || snapshot.record.id !== ref.record_id) return false;
      const record = snapshot.record;
      if (buildProfileIsolationScope(record) !== scope) return false;
      if (ref.layer === "l1") {
        if (ref.version_kind !== "store_version" || record.version !== ref.version) return false;
        const row = db.prepare("SELECT * FROM l1_records WHERE record_id=? AND NOT EXISTS (SELECT 1 FROM f2_l1_tombstones t WHERE t.record_id=l1_records.record_id)").get(ref.record_id) as Record<string, unknown> | undefined;
        return !!row && Number(row.version) === ref.version && row.content === record.content
          && [["team_id", "teamId"], ["agent_id", "agentId"], ["user_id", "userId"], ["session_id", "sessionId"], ["session_key", "sessionKey"]].every(([column, field]) => String(row[column] ?? "") === String(record[field] ?? ""));
      }
      if (ref.version_kind !== "content_sha256" || ref.version !== `sha256:${hash(record.content)}`) return false;
      // Legacy/manual profiles retain their explicit compatibility contract. Only
      // tracked generations confer recursive authority; missing tracked metadata is an error.
      if (!ref.lineage_key) {
        const key = `${scope === "global" ? "" : `profiles/${encodeURIComponent(scope)}/`}${ref.layer === "l2" ? "scene_blocks/" : ""}${record.filename}`;
        if (fs.existsSync(path.join(root, `.metadata/lineage/tracked/${hash(key)}.json`))
          || db.prepare("SELECT 1 FROM memory_generation_refs WHERE layer=? AND memory_id=? LIMIT 1").get(ref.layer, ref.record_id)) throw new Error("DERIVED_AUTHORITY_PARENT_POINTER_MISSING");
        return true;
      }
      if (active.has(ref.lineage_key)) throw new Error("DERIVED_AUTHORITY_CYCLE");
      active.add(ref.lineage_key);
      try {
        const generation = JSON.parse(safeRead(root, ref.lineage_key, overlay));
        if (generation.schema_version !== 1 || generation.scope !== scope || !Array.isArray(generation.input_refs) || generation.input_refs.length === 0 || !Array.isArray(generation.output_refs)) return false;
        if (!generation.output_refs.some((out: DurableLineageRef) => out.layer === ref.layer && out.record_id === ref.record_id && out.version === ref.version)) return false;
        return generation.input_refs.every(visit);
      } finally { active.delete(ref.lineage_key); }
    };
    return refs.every(visit);
  } finally { if (!trustedDb) { try { db.exec("ROLLBACK"); } finally { db.close(); } } }
}

/** Durable binding lookup works for a fresh scoped backend with no optional store argument. */
export function assertDerivedReadable(root: string, key: string, bytes: Buffer, authorityDbPath = "vectors.db"): void {
  root = path.resolve(root);
  if (rawAuthorityRead.getStore() || key.startsWith(".metadata/")) return;
  let authorityRoot = root;
  let relativeKey = key;
  const scopedParent = path.dirname(path.dirname(root));
  if (path.basename(path.dirname(root)) === "profiles") {
    authorityRoot = scopedParent;
    relativeKey = `profiles/${path.basename(root)}/${key}`;
  }
  if (!/^(?:profiles\/[^/]+\/)?(?:scene_blocks\/[^/]+\.md|persona\.md)$/.test(relativeKey)) return;
  const bindingPath = path.join(authorityRoot, authorityKey(relativeKey));
  const tracked = path.join(authorityRoot, `.metadata/lineage/tracked/${hash(relativeKey)}.json`);
  if (!fs.existsSync(bindingPath)) {
    if (fs.existsSync(tracked)) throw new Error("DERIVED_AUTHORITY_BINDING_MISSING");
    const parts = relativeKey.split("/");
    const scope = parts[0] === "profiles" ? decodeURIComponent(parts[1]) : "global";
    const filename = parts[parts.length - 1];
    const layer = filename === "persona.md" ? "l3" : "l2";
    const content = layer === "l3" ? stripSceneNavigation(bytes.toString("utf8")).trim() : bytes.toString("utf8");
    const id = buildProfileStableId(scope, layer, filename);
    // Existing indexed generation refs predate tracked markers. Consult the
    // stable output identity, independent of the current body's content hash.
    const dbFile = path.join(authorityRoot, authorityDbPath);
    // Historical refs can survive lost markers and edited body hashes. Without
    // the configured index we cannot prove this is a genuinely manual profile.
    if (!fs.existsSync(dbFile) && fs.existsSync(path.join(authorityRoot, ".metadata/lineage"))) throw new Error("DERIVED_AUTHORITY_DB_REQUIRED");
    if (fs.existsSync(dbFile)) {
      checkedAuthorityTarget(authorityRoot, authorityDbPath);
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        if (db.prepare("SELECT 1 FROM memory_generation_refs WHERE layer=? AND memory_id=? LIMIT 1").get(layer, id)) throw new Error("DERIVED_AUTHORITY_PREEXISTING_TRACKED_BINDING_REQUIRED");
      } finally { db.close(); }
    }
    const pointer = `.metadata/lineage/refs/${hash(JSON.stringify([scope, layer, id, `sha256:${hash(content)}`]))}.json`;
    if (fs.existsSync(path.join(authorityRoot, pointer))) throw new Error("DERIVED_AUTHORITY_BINDING_MISSING");
    return; // Explicit legacy/manual profile compatibility, not tracked generations.
  }
  const binding = JSON.parse(fs.readFileSync(bindingPath, "utf8"));
  const content = relativeKey.endsWith("/persona.md") || relativeKey === "persona.md" ? stripSceneNavigation(bytes.toString("utf8")).trim() : bytes.toString("utf8");
  const expectedScope = relativeKey.startsWith("profiles/") ? decodeURIComponent(relativeKey.split("/")[1]) : "global";
  if (binding.schema_version !== 1 || binding.key !== relativeKey || binding.scope !== expectedScope || binding.content_sha256 !== hash(content) || binding.db_path !== authorityDbPath) throw new Error("DERIVED_AUTHORITY_BINDING_INVALID");
  const generation = JSON.parse(safeRead(authorityRoot, binding.lineage_key));
  const layer = relativeKey.endsWith("persona.md") ? "l3" : "l2";
  const id = buildProfileStableId(expectedScope, layer, relativeKey.split("/").at(-1)!);
  if (generation.schema_version !== 1 || generation.scope !== expectedScope || !Array.isArray(generation.input_refs) || generation.input_refs.length === 0 || !Array.isArray(generation.output_refs) || !generation.output_refs.some((ref: DurableLineageRef) => ref.layer === layer && ref.record_id === id && ref.version === `sha256:${hash(content)}`)) throw new Error("DERIVED_AUTHORITY_PRODUCER_INVALID");
  // Source withdrawal is a normal absence, not a corrupt-storage error. The local
  // backend catches only this precise code and returns no object to readers.
  if (!validateDerivedInputs(authorityRoot, binding.db_path, binding.scope, generation.input_refs)) throw Object.assign(new Error("DERIVED_SOURCE_WITHDRAWN"), { code: "DERIVED_SOURCE_WITHDRAWN" });
}

/** The independent publisher supplies the trusted live root/store, never the worker. */
export function assertStagedDerivedAuthority(root: string, store: IMemoryStore, changes: Array<{ key: string; after: Buffer | null }>, scope: string): void {
  const bindings = changes.filter(change => /^\.metadata\/lineage\/authority\/[a-f0-9]{64}\.json$/.test(change.key));
  const profiles = changes.filter(change => /^(?:profiles\/[^/]+\/)?(?:scene_blocks\/[^/]+\.md|persona\.md)$/.test(change.key) && change.after !== null);
  if (!profiles.length && !bindings.length) return;
  const authorityDbPath = sqliteAuthorityPath(root, store);
  if (store.isDegraded() || !authorityDbPath) throw new Error("DERIVED_AUTHORITY_PUBLISHER_SQLITE_REQUIRED");
  const trustedDb = (store as IMemoryStore & { getRawDb?: () => DatabaseSync }).getRawDb?.();
  if (!trustedDb) throw new Error("DERIVED_AUTHORITY_PUBLISHER_NATIVE_DB_REQUIRED");
  const overlay = (key: string): string | undefined => changes.find(change => change.key === key)?.after?.toString("utf8");
  for (const profile of profiles) {
    const existing = path.join(root, authorityKey(profile.key));
    const raw = overlay(authorityKey(profile.key)) ?? (fs.existsSync(existing) ? fs.readFileSync(existing, "utf8") : undefined);
    if (!raw) throw new Error("DERIVED_AUTHORITY_WORKER_BINDING_REQUIRED");
    const binding = JSON.parse(raw);
    const prefix = scope === "global" ? "" : `profiles/${encodeURIComponent(scope)}/`;
    if (!profile.key.startsWith(prefix) || binding.scope !== scope || binding.key !== profile.key || binding.db_path !== authorityDbPath) throw new Error("DERIVED_AUTHORITY_WORKER_SCOPE_INVALID");
    const content = profile.key.endsWith("persona.md") ? stripSceneNavigation(profile.after!.toString("utf8")).trim() : profile.after!.toString("utf8");
    if (hash(content) !== binding.content_sha256) throw new Error("DERIVED_AUTHORITY_WORKER_OUTPUT_INVALID");
    const generation = JSON.parse(safeRead(root, binding.lineage_key, overlay));
    const layer = profile.key.endsWith("persona.md") ? "l3" : "l2";
    const id = buildProfileStableId(scope, layer, profile.key.split("/").at(-1)!);
    if (generation.scope !== scope || !Array.isArray(generation.input_refs) || !generation.input_refs.length || !generation.output_refs?.some((ref: DurableLineageRef) => ref.layer === layer && ref.record_id === id && ref.version === `sha256:${hash(content)}`)) throw new Error("DERIVED_AUTHORITY_WORKER_PRODUCER_INVALID");
    if (!validateDerivedInputs(root, authorityDbPath, scope, generation.input_refs, overlay, trustedDb)) throw new Error("DERIVED_SOURCE_WITHDRAWN");
  }
}
