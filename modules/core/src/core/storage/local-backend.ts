import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { assertDerivedReadable, withDerivedAuthorityRawRead } from "../memory-generation-log/derived-authority.js";
/**
 * LocalStorageBackend — file-system based implementation of IStorageBackend.
 *
 * Used for local development and "free" mode where no COS is available.
 * Maps object keys to local file paths under a configurable root directory.
 */

import { readFile, writeFile, mkdir, readdir, unlink, stat, rm, appendFile } from "node:fs/promises";
import { existsSync, constants, openSync, fstatSync, readSync, closeSync, lstatSync, readdirSync } from "node:fs";
import { join, dirname, sep, resolve, parse, relative } from "node:path";
import type {
  IStorageBackend,
  StorageObject,
  PutObjectOptions,
  ListObjectsOptions,
  ListResult,
  ListEntry,
  StorageLogger,
  SafeReadOptions,
} from "./types.js";
import { pageEntries } from "./list-page.js";
import { readProfilePublicationView, listProfilePublicationView, assertProfilePublicationWritable } from "../memory-generation-log/profile-publication.js";

const TAG = "[storage][local]";

export interface LocalStorageBackendOptions {
  /** Root directory for all stored files. */
  rootDir: string;
  /** Logger instance. */
  logger?: StorageLogger;
  /** Trusted deployment config, relative to publication root (also for scoped readers). Never taken from profile JSON. */
  authorityDbPath?: string;
}

export class LocalStorageBackend implements IStorageBackend {
  readonly type = "local" as const;
  private readonly rootDir: string;
  private readonly logger?: StorageLogger;
  private readonly authorityDbPath: string;

  constructor(opts: LocalStorageBackendOptions | string) {
    if (typeof opts === "string") {
      // Backwards-compatible: accept plain string rootDir
      this.rootDir = resolve(opts);
      this.authorityDbPath = "vectors.db";
    } else {
      this.rootDir = resolve(opts.rootDir);
      this.authorityDbPath = opts.authorityDbPath ?? "vectors.db";
      this.logger = opts.logger;
    }
  }

  /** Internal publication coordinator only; never exposed as an HTTP selector. */
  getPublicationRoot(): string { return this.rootDir; }
  getAuthorityDbPath(): string { return this.authorityDbPath; }

  /**
   * Resolve a storage key to an absolute filesystem path under rootDir.
   *
   * CR-6 fix (2026-05-19): rejects path-traversal attempts. Without this guard
   * a key containing "../" or absolute paths could read/write arbitrary files
   * on disk (e.g. getObject("../../../etc/passwd") would resolve outside
   * rootDir). Affects standalone mode where user-controllable fields like
   * instanceId / sceneName / sessionKey end up in the key.
   *
   * Rejected:
   * - Empty key
   * - Keys containing NUL (\0) — POSIX/Linux path terminator, can confuse
   *   downstream tooling (sqlite, file managers).
   * - Keys with leading "/" or "\" (absolute paths).
   * - Keys whose resolved path falls outside rootDir (../ traversal).
   */
  private resolvePath(key: string): string {
    if (!key || typeof key !== "string") {
      throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
    }
    if (key.includes("\0")) {
      throw new Error("Storage key must not contain NUL character");
    }
    if (key.startsWith("/") || key.startsWith("\\")) {
      throw new Error(`Storage key must be relative, got absolute: ${key}`);
    }

    // Normalize key separators to OS path separators
    const normalized = key.split("/").join(sep);

    // Compute the absolute resolved path; resolve() collapses ".." segments.
    const absRoot = resolve(this.rootDir);
    const absResolved = resolve(absRoot, normalized);

    // Ensure the resolved path stays inside rootDir. Append sep so that
    // a key like "../rootDir2/foo" (which resolves to a sibling directory
    // whose name happens to start with rootDir's name) is also rejected.
    const rootWithSep = absRoot.endsWith(sep) ? absRoot : absRoot + sep;
    if (absResolved !== absRoot && !absResolved.startsWith(rootWithSep)) {
      throw new Error(`Path traversal rejected: key "${key}" escapes rootDir`);
    }

    return absResolved;
  }

  async putObject(key: string, content: string | Buffer, opts?: PutObjectOptions): Promise<void> {
    const filePath = this.resolvePath(key);
    key = relative(this.rootDir, filePath).split(sep).join("/");
    assertProfilePublicationWritable(this.rootDir, key);
    await mkdir(dirname(filePath), { recursive: true });

    const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
    await writeFile(filePath, buf);

    // Store metadata as a sidecar .meta.json file if metadata is provided
    if (opts?.contentType || (opts?.metadata && Object.keys(opts.metadata).length > 0)) {
      const metaPath = filePath + ".meta.json";
      await writeFile(metaPath, JSON.stringify({
        contentType: opts.contentType,
        metadata: opts.metadata,
      }));
    }

    this.logger?.debug?.(`${TAG} putObject: ${key} (${buf.length} bytes)`);
  }

  /**
   * Append content to the end of a file. CR-1 fix (2026-05-19): uses POSIX
   * fs.appendFile (with O_APPEND flag) which is atomic per call on local fs,
   * so concurrent appendObject calls to the same key do not race.
   */
  async appendObject(key: string, content: string | Buffer): Promise<void> {
    const filePath = this.resolvePath(key);
    key = relative(this.rootDir, filePath).split(sep).join("/");
    assertProfilePublicationWritable(this.rootDir, key);
    await mkdir(dirname(filePath), { recursive: true });

    const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
    // fs.appendFile uses O_APPEND which provides POSIX atomic-append guarantees
    // for writes up to PIPE_BUF (4096 bytes on Linux). Larger writes may be
    // interleaved but never overwritten — each chunk lands at the end.
    await appendFile(filePath, buf);

    this.logger?.debug?.(`${TAG} appendObject: ${key} (+${buf.length} bytes)`);
  }

  // Protected resource operations require a trusted, stable root/ancestor chain.
  private protectedPath(key: string): string {
    if (!key || key.includes("\0") || key.startsWith("/") || key.startsWith("\\") ||
        key.split(/[\\/]/).some((part) => !part || part === "." || part === ".." || /^[a-z]:/i.test(part))) {
      throw Object.assign(new Error(`Invalid protected storage key: ${key}`), { code: "INVALID_PATH" });
    }
    return this.resolvePath(key);
  }

  private assertProtectedDirectory(target: string): void {
    const root = parse(target).root;
    let current = root;
    for (const part of ["", ...target.slice(root.length).split(sep).filter(Boolean)]) {
      if (part) current = join(current, part);
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw Object.assign(new Error(`Unsafe protected directory: ${current}`), { code: "INVALID_PATH" });
      }
    }
  }

  private readProtectedFile(key: string, maxBytes: number): StorageObject | null {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes === Number.MAX_SAFE_INTEGER) {
      throw Object.assign(new Error("Invalid protected read byte limit"), { code: "INVALID_PATH" });
    }
    if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_NONBLOCK !== "number") {
      throw new Error("Protected local reads require O_NOFOLLOW and O_NONBLOCK");
    }
    const target = this.protectedPath(key);
    let fd: number | undefined;
    try {
      this.assertProtectedDirectory(dirname(target));
      fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = fstatSync(fd);
      if (!before.isFile() || before.nlink !== 1) {
        throw Object.assign(new Error(`Unsafe protected resource: ${key}`), { code: "INVALID_PATH" });
      }
      if (before.size > maxBytes) {
        throw Object.assign(new Error(`Resource exceeds ${maxBytes} bytes: ${key}`), { code: "RESOURCE_TOO_LARGE" });
      }
      const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1));
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const count = readSync(fd, chunk, 0, Math.min(chunk.length, maxBytes + 1 - size), null);
        if (count === 0) break;
        size += count;
        if (size > maxBytes) {
          throw Object.assign(new Error(`Resource exceeds ${maxBytes} bytes: ${key}`), { code: "RESOURCE_TOO_LARGE" });
        }
        chunks.push(Buffer.from(chunk.subarray(0, count)));
      }
      const after = fstatSync(fd);
      if (!after.isFile() || after.nlink !== 1 || after.size !== size || before.size !== size ||
          before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        throw Object.assign(new Error(`Protected resource changed during read: ${key}`), { code: "INVALID_PATH" });
      }
      return { key, content: Buffer.concat(chunks, size), size, lastModified: after.mtime };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if (code === "ELOOP" || code === "ENOTDIR") {
        throw Object.assign(new Error(`Unsafe protected resource: ${key}`), { code: "INVALID_PATH" });
      }
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private protectedPublication<T>(read: () => T): T {
    try { return read(); } catch (error) {
      if (error instanceof Error && error.message === "PROFILE_PUBLICATION_SYMLINK_INVALID") {
        throw Object.assign(new Error(error.message), { code: "INVALID_PATH" });
      }
      throw error;
    }
  }

  private readProtectedMetadata(key: string): Pick<StorageObject, "contentType" | "metadata"> {
    const sidecarKey = `${key}.meta.json`;
    const view = this.protectedPublication(() => readProfilePublicationView(this.rootDir, sidecarKey, this.readProtectedPublication));
    const bytes = view.gated ? view.bytes : this.readProtectedFile(sidecarKey, 64 * 1024)?.content;
    if (bytes == null) return {};
    if (bytes.length > 64 * 1024) {
      throw Object.assign(new Error(`Resource metadata exceeds 65536 bytes: ${sidecarKey}`), { code: "RESOURCE_TOO_LARGE" });
    }
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf-8")); } catch { return {}; }
    if (!value || typeof value !== "object") return {};
    const meta = value as { contentType?: unknown; metadata?: unknown };
    const metadata = meta.metadata && typeof meta.metadata === "object" && !Array.isArray(meta.metadata) &&
      Object.values(meta.metadata).every((entry) => typeof entry === "string")
      ? meta.metadata as Record<string, string> : undefined;
    return { contentType: typeof meta.contentType === "string" ? meta.contentType : undefined, metadata };
  }

  private readonly readProtectedPublication = (target: string): Buffer | null => {
    const key = relative(resolve(this.rootDir), target).split(sep).join("/");
    return this.readProtectedFile(key, 32 * 1024 * 1024)?.content ?? null;
  };

  async readObjectSafe(key: string, opts: SafeReadOptions): Promise<StorageObject | null> {
    this.protectedPath(key);
    if (!Number.isSafeInteger(opts.maxBytes) || opts.maxBytes < 0 || opts.maxBytes === Number.MAX_SAFE_INTEGER) {
      throw Object.assign(new Error("Invalid protected read byte limit"), { code: "INVALID_PATH" });
    }
    const view = this.protectedPublication(() => readProfilePublicationView(this.rootDir, key, this.readProtectedPublication));
    if (view.gated) {
      if (view.bytes === null) return null;
      if (view.bytes.length > opts.maxBytes) {
        throw Object.assign(new Error(`Resource exceeds ${opts.maxBytes} bytes: ${key}`), { code: "RESOURCE_TOO_LARGE" });
      }
      if (!this.derivedVisible(key, view.bytes)) return null;
      return { key, content: view.bytes, size: view.bytes.length, lastModified: new Date(0), ...this.readProtectedMetadata(key) };
    }
    const obj = this.readProtectedFile(key, opts.maxBytes);
    return obj && this.derivedVisible(key, obj.content) ? { ...obj, ...this.readProtectedMetadata(key) } : null;
  }

  async listObjectsSafe(prefix: string, opts?: ListObjectsOptions): Promise<ListResult> {
    if (prefix.startsWith("/") || prefix.startsWith("\\") || prefix.includes("\0") || opts?.recursive === false ||
        (prefix !== "" && !prefix.endsWith("/"))) {
      throw Object.assign(new Error("Protected enumeration requires a recursive directory prefix"), { code: "INVALID_PATH" });
    }
    const dirKey = prefix.slice(0, -1);
    const dirPath = dirKey === "" ? resolve(this.rootDir) : this.protectedPath(dirKey);
    const entries: ListEntry[] = [];
    const walk = (target: string, key: string): void => {
      this.assertProtectedDirectory(target);
      for (const item of readdirSync(target)) {
        const itemKey = `${key}${item}`;
        const itemPath = join(target, item);
        const info = lstatSync(itemPath);
        if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()) || (info.isFile() && info.nlink !== 1)) {
          throw Object.assign(new Error(`Unsafe protected resource: ${itemKey}`), { code: "INVALID_PATH" });
        }
        if (item.endsWith(".meta.json")) continue;
        if (info.isDirectory()) walk(itemPath, `${itemKey}/`);
        else entries.push({ key: itemKey, size: info.size, lastModified: info.mtime, isDirectory: false });
        if (entries.length > 100_000) throw new Error("Protected resource enumeration limit exceeded");
      }
    };
    const visibleEntries = (physical: ListEntry[]): ListResult => {
      const visible = this.protectedPublication(() => listProfilePublicationView(this.rootDir, prefix, physical, true, this.readProtectedPublication))
        .filter((entry) => !entry.key.endsWith(".meta.json"))
        .map((entry) => ({ ...entry, ...this.readProtectedMetadata(entry.key) }));
      return pageEntries(visible, opts);
    };
    try {
      this.assertProtectedDirectory(dirPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return visibleEntries([]);
    }
    walk(dirPath, prefix);
    return visibleEntries(entries);
  }

  /** Trusted staging CAS only: return a digest, never expose withheld body bytes. */
  async getPublicationPreimageHash(key: string): Promise<string | null> {
    const object = await withDerivedAuthorityRawRead(() => this.getObject(key));
    return object ? createHash("sha256").update(object.content).digest("hex") : null;
  }

  private derivedVisible(key: string, bytes: Buffer): boolean {
    try { assertDerivedReadable(this.rootDir, key, bytes, this.authorityDbPath); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "DERIVED_SOURCE_WITHDRAWN") return false; throw error; }
  }

  async getObject(key: string): Promise<StorageObject | null> {
    const filePath = this.resolvePath(key);
    key = relative(this.rootDir, filePath).split(sep).join("/");
    const view = readProfilePublicationView(this.rootDir, key);
    if (view.gated) return view.bytes === null || !this.derivedVisible(key, view.bytes) ? null : { key, content: view.bytes, size: view.bytes.length, lastModified: new Date(0) };

    if (!existsSync(filePath)) {
      return null;
    }

    let content: Buffer;
    let stats: Stats;
    try {
      [content, stats] = await Promise.all([
        readFile(filePath),
        stat(filePath),
      ]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }

    if (!this.derivedVisible(key, content)) return null;

    // Try to read sidecar metadata
    let contentType: string | undefined;
    let metadata: Record<string, string> | undefined;
    const metaPath = filePath + ".meta.json";
    if (existsSync(metaPath)) {
      try {
        const metaRaw = await readFile(metaPath, "utf-8");
        const meta = JSON.parse(metaRaw);
        contentType = meta.contentType;
        metadata = meta.metadata;
      } catch {
        // ignore corrupt meta file
      }
    }

    return {
      key,
      content,
      contentType,
      metadata,
      lastModified: stats.mtime,
      size: stats.size,
    };

  }

  async exists(key: string): Promise<boolean> {
    const filePath = this.resolvePath(key);
    key = relative(this.rootDir, filePath).split(sep).join("/");
    const view = readProfilePublicationView(this.rootDir, key);
    return view.gated ? view.bytes !== null : existsSync(filePath);
  }

  /**
   * List objects under a key prefix, per the D9.2 contract
   * (see storage/__contract__/storage-backend.contract.ts).
   *
   * The prefix is a *string* prefix rather than a directory, so it is split
   * into the deepest enclosing directory plus a leading fragment of the entry
   * name: "scene_blocks/wo" lists "scene_blocks/" and keeps names starting
   * with "wo".
   */
  async listObjects(prefix: string, opts?: ListObjectsOptions): Promise<ListResult> {
    const recursive = opts?.recursive ?? false;

    const lastSlash = prefix.lastIndexOf("/");
    const dirKey = lastSlash >= 0 ? prefix.slice(0, lastSlash + 1) : "";
    const namePrefix = lastSlash >= 0 ? prefix.slice(lastSlash + 1) : prefix;
    const dirPath = this.resolveDir(dirKey);

    if (!existsSync(dirPath)) {
      return pageEntries(listProfilePublicationView(this.rootDir, prefix, [], recursive), opts);
    }

    const allEntries: ListEntry[] = [];
    if (recursive) {
      await this.collectFiles(dirPath, dirKey, prefix, allEntries, 10_000);
    } else {
      await this.collectFolded(dirPath, dirKey, namePrefix, allEntries);
    }

    return pageEntries(listProfilePublicationView(this.rootDir, prefix, allEntries, recursive), opts);
  }

  async deleteObject(key: string): Promise<void> {
    const filePath = this.resolvePath(key);
    key = relative(this.rootDir, filePath).split(sep).join("/");
    assertProfilePublicationWritable(this.rootDir, key);

    try {
      await unlink(filePath);
      // Also remove sidecar metadata if exists
      const metaPath = filePath + ".meta.json";
      if (existsSync(metaPath)) {
        await unlink(metaPath);
      }
      this.logger?.debug?.(`${TAG} deleteObject: ${key}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
      // Idempotent: ignore if file doesn't exist
    }
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    const dirPath = this.resolvePath(prefix);

    if (!existsSync(dirPath)) {
      return 0;
    }

    // Count files before deleting
    const entries: ListEntry[] = [];
    const dirKey = prefix.endsWith("/") ? prefix : `${prefix}/`;
    await this.collectFiles(dirPath, dirKey, dirKey, entries, Number.MAX_SAFE_INTEGER);
    const fileCount = entries.length;

    await rm(dirPath, { recursive: true, force: true });
    this.logger?.debug?.(`${TAG} deleteByPrefix: ${prefix} (${fileCount} files)`);

    return fileCount;
  }

  // ── Private helpers ──────────────────────────────────────

  /** Resolve the directory part of a key prefix; "" means the backend root. */
  private resolveDir(dirKey: string): string {
    return dirKey ? this.resolvePath(dirKey) : resolve(this.rootDir);
  }

  /**
   * Non-recursive listing (D9.2-2): direct children whose name starts with
   * `namePrefix`; subdirectories collapse into a single trailing-slash entry
   * without being descended into.
   */
  private async collectFolded(
    dirPath: string,
    dirKey: string,
    namePrefix: string,
    entries: ListEntry[],
  ): Promise<void> {
    let items: string[];
    try {
      items = await readdir(dirPath);
    } catch {
      return;
    }

    for (const item of items) {
      if (item.endsWith(".meta.json")) continue;
      if (!item.startsWith(namePrefix)) continue;

      try {
        const stats = await stat(join(dirPath, item));
        entries.push(stats.isDirectory()
          ? { key: `${dirKey}${item}/`, size: 0, lastModified: stats.mtime, isDirectory: true }
          : { key: `${dirKey}${item}`, size: stats.size, lastModified: stats.mtime, isDirectory: false });
      } catch {
        // skip inaccessible items
      }
    }
  }

  /**
   * Recursive listing (D9.2-3): files only. Descends a subdirectory only when
   * it can still contain keys matching `filterPrefix`.
   */
  private async collectFiles(
    dirPath: string,
    dirKey: string,
    filterPrefix: string,
    entries: ListEntry[],
    limit: number,
  ): Promise<void> {
    if (entries.length >= limit) return;

    let items: string[];
    try {
      items = await readdir(dirPath);
    } catch {
      return;
    }

    for (const item of items) {
      if (entries.length >= limit) break;
      if (item.endsWith(".meta.json")) continue;

      const fullPath = join(dirPath, item);
      const itemKey = `${dirKey}${item}`;

      try {
        const stats = await stat(fullPath);

        if (stats.isDirectory()) {
          const subKey = `${itemKey}/`;
          if (subKey.startsWith(filterPrefix) || filterPrefix.startsWith(subKey)) {
            await this.collectFiles(fullPath, subKey, filterPrefix, entries, limit);
          }
        } else if (itemKey.startsWith(filterPrefix)) {
          entries.push({
            key: itemKey,
            size: stats.size,
            lastModified: stats.mtime,
            isDirectory: false,
          });
        }
      } catch {
        // skip inaccessible items
      }
    }
  }
}
