import { constants } from "node:fs";
import { open, lstat, realpath, mkdtemp, readdir, rename, rm, rmdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

/** Only trusted server composition may construct these policies, never request JSON/env.
 * Linux descriptor-relative traversal prevents source ancestor/symlink replacement races.
 * managedRoot must be exclusively service-owned; no caller may mutate its entries.
 */
export interface SourcePolicy {
  managedRoot: string;
  limits: { maxFiles: number; maxEntries: number; maxTotalBytes: number; maxFileBytes: number; maxDepth: number; timeoutMs: number };
  currentGrant: () => boolean | Promise<boolean>;
  signal?: AbortSignal;
}
export interface LocalSourcePolicy extends SourcePolicy { allowedRoots: readonly string[] }
export interface FtpSourcePolicy extends SourcePolicy {
  /** Mandatory explicit deployment/synthetic opt-in: FTP sends credentials in plaintext. */
  acceptPlaintext: true;
  endpoints: readonly { address: string; port: number; dataPorts: readonly number[] }[];
  /** Passed as server-owned parameters only. Never embedded in URLs/errors/logs. FTP is plaintext. */
  credential: { username: string; password: string };
}
export class SourcePolicyError extends Error {
  constructor(readonly code: string) { super(`source fetch rejected: ${code}`); this.name = "SourcePolicyError"; }
}
export function reject(code: string): never { throw new SourcePolicyError(code); }
export function requirePolicy<T extends SourcePolicy>(p: T | undefined): T {
  if (!p || typeof p.currentGrant !== "function" || !p.limits) reject("POLICY_REQUIRED");
  for (const [k, v] of Object.entries(p.limits)) {
    if (!Number.isSafeInteger(v) || v < (k === "maxDepth" ? 0 : 1)) reject("INVALID_LIMITS");
  }
  if (!["maxFiles", "maxEntries", "maxTotalBytes", "maxFileBytes", "maxDepth", "timeoutMs"].every(k => k in p.limits) || p.limits.timeoutMs > 600_000) reject("INVALID_LIMITS");
  if (!path.isAbsolute(p.managedRoot) || path.resolve(p.managedRoot) !== p.managedRoot || p.managedRoot === "/") reject("INVALID_MANAGED_ROOT");
  return p;
}
export function within(root: string, value: string): boolean { return value === root || value.startsWith(root + "/"); }
export function safeName(name: string): string {
  if (!name || name === "." || name === ".." || /[\x00-\x1f\x7f/\\]/.test(name) || Buffer.byteLength(name) > 255) reject("INVALID_PATH");
  return name;
}
export function canonicalAbsolute(value: string): string {
  if (!path.isAbsolute(value) || /[\x00-\x1f\x7f\\]/.test(value) || value.split("/").some(x => x === "." || x === "..") || path.resolve(value) !== value) reject("INVALID_PATH");
  return value;
}
export const fdPath = (fd: FileHandle): string => `/proc/self/fd/${fd.fd}`;
export const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
/** Pin every ancestor using O_NOFOLLOW. No pathname read occurs through an unpinned ancestor. */
export async function pinDirectory(absolute: string): Promise<FileHandle> {
  canonicalAbsolute(absolute);
  let current = await open("/", directoryFlags);
  try {
    for (const name of absolute.split("/").filter(Boolean)) {
      const next = await open(`${fdPath(current)}/${safeName(name)}`, directoryFlags);
      await current.close(); current = next;
    }
    if (await realpath(fdPath(current)) !== absolute) reject("ROOT_CHANGED");
    return current;
  } catch (e) { await current.close(); throw e; }
}
export interface Operation {
  signal: AbortSignal;
  check(): Promise<void>;
  error(): SourcePolicyError | undefined;
  close(): void;
}
export function operation(policy: SourcePolicy): Operation {
  const controller = new AbortController();
  let failure: SourcePolicyError | undefined, busy = false;
  const stop = (code: string) => { failure ??= new SourcePolicyError(code); controller.abort(); };
  const external = () => stop("ABORTED");
  policy.signal?.addEventListener("abort", external, { once: true });
  if (policy.signal?.aborted) external();
  const check = async () => {
    if (failure) throw failure;
    let granted = false;
    try {
      // A hung grant authority is bounded by the operation deadline/abort as well.
      granted = await new Promise<boolean>((resolve, rejectPromise) => {
        const aborted = () => rejectPromise(failure ?? new SourcePolicyError("ABORTED"));
        controller.signal.addEventListener("abort", aborted, { once: true });
        Promise.resolve().then(() => policy.currentGrant()).then(resolve, () => resolve(false)).finally(() => controller.signal.removeEventListener("abort", aborted));
        if (controller.signal.aborted) aborted();
      });
    } catch { if (failure) throw failure; }
    if (!granted) stop("GRANT_REVOKED");
    if (failure) throw failure;
  };
  const deadline = setTimeout(() => stop("TIMEOUT"), policy.limits.timeoutMs);
  const timer = setInterval(() => {
    if (busy || failure) return;
    busy = true; void check().catch(() => {}).finally(() => { busy = false; });
  }, 50);
  return { signal: controller.signal, check, error: () => failure,
    close() { clearTimeout(deadline); clearInterval(timer); policy.signal?.removeEventListener("abort", external); } };
}
export class Budget {
  files = 0; entries = 0; bytes = 0;
  constructor(private readonly policy: SourcePolicy) {}
  entry(depth: number) {
    if (++this.entries > this.policy.limits.maxEntries || depth > this.policy.limits.maxDepth) reject("ENTRY_DEPTH_LIMIT");
  }
  file(size: number) {
    if (!Number.isSafeInteger(size) || size < 0 || ++this.files > this.policy.limits.maxFiles || size > this.policy.limits.maxFileBytes) reject("FILE_LIMIT");
  }
  chunk(bytes: number, fileBytes: number) {
    this.bytes += bytes;
    if (this.bytes > this.policy.limits.maxTotalBytes || fileBytes > this.policy.limits.maxFileBytes) reject("BYTE_LIMIT");
  }
}
/** Stage under a pinned service root, publish only a complete snapshot. Empty precreated
 * targets match module.ts's mkdir contract. sync replaces the full managed snapshot.
 * No .git/.codegraph preservation is implied; integration must rebuild its index.
 */
export async function destination(policy: SourcePolicy, target: string, sync: boolean, op: Operation) {
  canonicalAbsolute(target);
  if (path.dirname(target) !== policy.managedRoot) reject("UNMANAGED_TARGET");
  const root = await pinDirectory(policy.managedRoot);
  const base = fdPath(root), name = safeName(path.basename(target)), final = `${base}/${name}`;
  let stage = "", backup = "", published = false;
  try {
    await op.check();
    try {
      const stat = await lstat(final);
      if (!stat.isDirectory() || stat.isSymbolicLink()) reject("UNSAFE_TARGET");
      if (!sync && (await readdir(final)).length) reject("TARGET_NOT_EMPTY");
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    stage = await mkdtemp(`${base}/.source-stage-`);
    return {
      stage,
      async commit() {
        await op.check();
        if (await realpath(base) !== policy.managedRoot) reject("ROOT_CHANGED");
        try {
          const stat = await lstat(final);
          if (!stat.isDirectory() || stat.isSymbolicLink()) reject("UNSAFE_TARGET");
          if (sync) {
            backup = await mkdtemp(`${base}/.source-old-`); await rmdir(backup); await rename(final, backup);
          } else { await rmdir(final); }
        } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        await op.check();
        await rename(stage, final); published = true; stage = "";
        await op.check();
        if (backup) { await rm(backup, { recursive: true, force: true }); backup = ""; }
      },
      async close(success: boolean) {
        try {
          if (!success && published) await rm(final, { recursive: true, force: true });
          if (backup) { await rename(backup, final); backup = ""; }
          if (stage) await rm(stage, { recursive: true, force: true });
        } finally { await root.close(); }
      },
    };
  } catch (e) {
    if (stage) await rm(stage, { recursive: true, force: true });
    await root.close(); throw e;
  }
}
/** Never expose raw filesystem, FTP response, credential or URL text to caller logs. */
export function safeFailure(error: unknown, op?: Operation): SourcePolicyError {
  return op?.error() ?? (error instanceof SourcePolicyError ? error : new SourcePolicyError("IO_FAILURE"));
}
