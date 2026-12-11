import { constants } from "node:fs";
import { open, mkdir, opendir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ISourceFetcher, FetchResult, GitFetchOptions } from "./types.js";
import { type LocalSourcePolicy, type Operation, Budget, canonicalAbsolute, destination, directoryFlags, fdPath, operation, pinDirectory, reject, requirePolicy, safeFailure, safeName, within } from "./source-policy.js";

/** Policy is per trusted task, not HTTP options. Linux only; no host/environment defaults. */
export class LocalSourceFetcher implements ISourceFetcher {
  readonly supportedType = "local" as const;
  constructor(private readonly policy?: LocalSourcePolicy) {}
  private source(value: string): { source: string; root: string } {
    const p = requirePolicy(this.policy);
    let source = value;
    if (value.startsWith("file://")) {
      // Reject URL parser dot normalization, encoded separators and remote file hosts.
      if (/%(?:2e|2f|5c|00)/i.test(value) || value.split("/").some(x => x === "." || x === "..")) reject("INVALID_PATH");
      let url: URL;
      try { url = new URL(value); } catch { return reject("INVALID_PATH"); }
      if (url.host || url.username || url.password || url.search || url.hash) reject("INVALID_PATH");
      try { source = fileURLToPath(url); } catch { return reject("INVALID_PATH"); }
    }
    canonicalAbsolute(source);
    const roots = p.allowedRoots;
    if (!Array.isArray(roots) || !roots.length) reject("LOCAL_DISABLED");
    for (const root of roots) {
      canonicalAbsolute(root);
      if (root === "/" || ["/root", "/home", "/proc", "/sys", "/dev", "/etc"].some(x => within(x, root)) || within(root, p.managedRoot) || within(p.managedRoot, root)) reject("UNSAFE_ROOT");
    }
    const root = [...roots].sort((a, b) => b.length - a.length).find(r => within(r, source));
    if (!root) reject("ROOT_NOT_ALLOWED");
    return { source, root };
  }
  validate(sourceUrl: string): void { this.source(sourceUrl); }
  fetch(url: string, _branch: string, target: string, _opts?: GitFetchOptions): Promise<FetchResult> { return this.run(url, target, false); }
  sync(url: string, _branch: string, target: string, _opts?: GitFetchOptions): Promise<FetchResult> { return this.run(url, target, true); }
  private async run(url: string, target: string, sync: boolean): Promise<FetchResult> {
    const p = requirePolicy(this.policy), op = operation(p);
    let sourceFd: FileHandle | undefined, dest: Awaited<ReturnType<typeof destination>> | undefined, success = false;
    try {
      const { source, root } = this.source(url);
      await op.check();
      sourceFd = await pinDirectory(root);
      for (const name of path.relative(root, source).split(path.sep).filter(Boolean)) {
        await op.check();
        const next = await open(`${fdPath(sourceFd)}/${safeName(name)}`, directoryFlags);
        await sourceFd.close(); sourceFd = next;
      }
      if (await realpath(fdPath(sourceFd)) !== source) reject("ROOT_CHANGED");
      dest = await destination(p, target, sync, op);
      await this.copy(sourceFd, dest.stage, 0, new Budget(p), op);
      await op.check();
      // Reopen canonical source after traversal to detect a removed/replaced root.
      const verified = await pinDirectory(source);
      try {
        const a = await sourceFd.stat(), b = await verified.stat();
        if (a.dev !== b.dev || a.ino !== b.ino) reject("ROOT_CHANGED");
      } finally { await verified.close(); }
      await dest.commit(); success = true;
      return { localPath: target, version: null, sourceType: "local" };
    } catch (e) { throw safeFailure(e, op); }
    finally {
      try { await dest?.close(success); } finally { await sourceFd?.close(); op.close(); }
    }
  }
  private async copy(dir: FileHandle, target: string, depth: number, budget: Budget, op: Operation): Promise<void> {
    const entries = await opendir(fdPath(dir));
    for await (const entry of entries) {
      await op.check(); budget.entry(depth + 1);
      const name = safeName(entry.name), source = `${fdPath(dir)}/${name}`, output = path.join(target, name);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) reject("SPECIAL_FILE");
      const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (entry.isDirectory() ? constants.O_DIRECTORY : 0));
      try {
        const before = await input.stat();
        if (entry.isDirectory()) {
          if (!before.isDirectory()) reject("SOURCE_CHANGED");
          await mkdir(output, { mode: 0o700 });
          await this.copy(input, output, depth + 1, budget, op);
        } else {
          if (!before.isFile() || before.nlink !== 1) reject("SPECIAL_FILE");
          budget.file(before.size);
          const out = await open(output, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          let bytes = 0;
          try {
            const buffer = Buffer.alloc(64 * 1024);
            for (;;) {
              await op.check();
              const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
              if (!bytesRead) break;
              bytes += bytesRead; budget.chunk(bytesRead, bytes);
              let written = 0;
              while (written < bytesRead) { await op.check(); written += (await out.write(buffer, written, bytesRead - written)).bytesWritten; }
            }
            const after = await input.stat();
            if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) reject("SOURCE_CHANGED");
          } finally { await out.close(); }
        }
      } finally { await input.close(); }
    }
  }
}
