import net, { type Socket } from "node:net";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import type { ISourceFetcher, FetchResult, GitFetchOptions } from "./types.js";
import { type FtpSourcePolicy, type Operation, Budget, canonicalAbsolute, destination, operation, reject, requirePolicy, safeFailure, safeName, SourcePolicyError } from "./source-policy.js";

type Endpoint = FtpSourcePolicy["endpoints"][number];
type Reply = { code: number; text: string };
/** Bounded control parser: no remote reply text is ever thrown or logged. */
class Control {
  private buffer = "";
  private multiline = 0;
  private replyBytes = 0;
  private queue: Reply[] = [];
  private failure?: Error;
  private pending?: { resolve: (r: Reply) => void; reject: (e: Error) => void };
  constructor(readonly socket: Socket) {
    socket.on("data", data => {
      this.buffer += data.toString("latin1");
      if (this.buffer.length > 16384) return this.fail("CONTROL_LIMIT");
      for (;;) {
        const end = this.buffer.indexOf("\r\n"); if (end < 0) break;
        const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 2);
        this.replyBytes += line.length + 2;
        if (this.replyBytes > 16384 || /[\x00-\x08\x0b-\x1f\x7f]/.test(line)) return this.fail("CONTROL_LIMIT");
        if (this.multiline) {
          if (!line.startsWith(`${this.multiline} `)) continue;
          this.multiline = 0;
        } else {
          if (!/^\d{3}[ -]/.test(line)) return this.fail("FTP_PROTOCOL");
          if (line[3] === "-") { this.multiline = Number(line.slice(0, 3)); continue; }
        }
        this.replyBytes = 0;
        const reply = { code: Number(line.slice(0, 3)), text: line.slice(4) };
        if (this.pending) { const waiter = this.pending; this.pending = undefined; waiter.resolve(reply); }
        else { this.queue.push(reply); if (this.queue.length > 4) return this.fail("CONTROL_LIMIT"); }
      }
    });
    socket.on("error", () => this.fail("FTP_CONNECTION"));
    socket.on("close", () => this.fail("FTP_CONNECTION"));
  }
  private fail(code: string) {
    this.failure ??= new SourcePolicyError(code);
    this.pending?.reject(this.failure); this.pending = undefined; this.socket.destroy();
  }
  read(): Promise<Reply> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(new SourcePolicyError("FTP_PROTOCOL"));
    return new Promise((resolve, rejectPromise) => { this.pending = { resolve, reject: rejectPromise }; });
  }
  async command(command: string, codes: number[]): Promise<Reply> {
    if (/[\r\n\x00]/.test(command) || command.length > 4096) reject("INVALID_COMMAND");
    this.socket.write(command + "\r\n");
    const reply = await this.read();
    if (!codes.includes(reply.code)) reject("FTP_REPLY");
    return reply;
  }
}
async function connect(address: string, port: number, op: Operation, sockets: Set<Socket>): Promise<Socket> {
  await op.check();
  return new Promise((resolve, rejectPromise) => {
    const socket = new net.Socket(); sockets.add(socket);
    const abort = () => { socket.destroy(); rejectPromise(new SourcePolicyError("ABORTED")); };
    op.signal.addEventListener("abort", abort, { once: true });
    socket.once("close", () => { sockets.delete(socket); op.signal.removeEventListener("abort", abort); });
    socket.on("error", () => rejectPromise(new SourcePolicyError("FTP_CONNECTION")));
    socket.once("connect", () => { socket.pause(); resolve(socket); });
    if (op.signal.aborted) return abort();
    socket.connect({ host: address, port, family: 4 });
  });
}

/** Deliberately restricted FTP: numeric IPv4, EPSV only, MLSD only, no PASV/PORT,
 * redirects, DNS, AUTH TLS or FTPS. This is plaintext FTP, not a secure transport.
 * A server-owned allowlist/credential/currentGrant is mandatory for every instance.
 */
export class FtpSourceFetcher implements ISourceFetcher {
  readonly supportedType = "ftp" as const;
  constructor(private readonly policy?: FtpSourcePolicy) {}
  private source(value: string): { endpoint: Endpoint; remote: string } {
    const p = requirePolicy(this.policy);
    if (value.startsWith("ftps:")) reject("FTPS_UNSUPPORTED");
    if (p.acceptPlaintext !== true) reject("PLAINTEXT_NOT_ACCEPTED");
    // Parse the original string before URL's dot-segment normalization.
    const match = /^ftp:\/\/([^/]+)(\/[^?#]*)$/.exec(value);
    if (!match || /[%@\s\\]/.test(match[1]) || /%(?:2e|2f|5c|00)/i.test(match[2])) reject("INVALID_FTP_URL");
    let url: URL;
    try { url = new URL(value); } catch { return reject("INVALID_FTP_URL"); }
    if (url.protocol !== "ftp:" || url.username || url.password || url.search || url.hash || net.isIP(url.hostname) !== 4) reject("INVALID_FTP_URL");
    // Reject abbreviated/hex/octal hosts rather than letting URL canonicalization authorize them.
    const authority = match[1].split(":");
    if (authority.length > 2 || authority[0] !== url.hostname || (authority[1] && !/^[1-9]\d{0,4}$/.test(authority[1]))) reject("INVALID_FTP_URL");
    const port = Number(url.port || 21);
    const validPort = (v: number) => Number.isInteger(v) && v > 0 && v <= 65535;
    if (!Array.isArray(p.endpoints) || !p.endpoints.length) reject("FTP_DISABLED");
    for (const e of p.endpoints) {
      if (net.isIP(e.address) !== 4 || !validPort(e.port) || !Array.isArray(e.dataPorts) || !e.dataPorts.length || !e.dataPorts.every(validPort)) reject("INVALID_ENDPOINT_POLICY");
    }
    const endpoint = p.endpoints.find(e => e.address === url.hostname && e.port === port);
    if (!endpoint) reject("ENDPOINT_NOT_ALLOWED");
    let remote: string;
    try { remote = decodeURIComponent(match[2]); } catch { return reject("INVALID_PATH"); }
    canonicalAbsolute(remote);
    for (const name of remote.split("/").filter(Boolean)) safeName(name);
    // Limit wire encoding to printable ASCII; no server-dependent charset interpretation.
    if (!/^[\x20-\x7e]+$/.test(remote) || remote.length > 2048) reject("INVALID_PATH");
    const credential = p.credential;
    if (!credential || ![credential.username, credential.password].every(v => typeof v === "string" && v.length > 0 && v.length <= 512 && /^[\x20-\x7e]+$/.test(v))) reject("CREDENTIAL_REQUIRED");
    return { endpoint, remote };
  }
  validate(sourceUrl: string): void { this.source(sourceUrl); }
  fetch(url: string, _branch: string, target: string, _opts?: GitFetchOptions): Promise<FetchResult> { return this.run(url, target, false); }
  sync(url: string, _branch: string, target: string, _opts?: GitFetchOptions): Promise<FetchResult> { return this.run(url, target, true); }
  private async run(url: string, target: string, sync: boolean): Promise<FetchResult> {
    const p = requirePolicy(this.policy), op = operation(p), sockets = new Set<Socket>();
    let dest: Awaited<ReturnType<typeof destination>> | undefined, success = false;
    const abort = () => { for (const socket of sockets) socket.destroy(); };
    op.signal.addEventListener("abort", abort);
    try {
      const { endpoint, remote } = this.source(url);
      dest = await destination(p, target, sync, op);
      const socket = await connect(endpoint.address, endpoint.port, op, sockets);
      const control = new Control(socket); socket.resume();
      if ((await control.read()).code !== 220) reject("FTP_GREETING");
      await op.check();
      const login = await control.command(`USER ${p.credential.username}`, [230, 331]);
      if (login.code === 331) { await op.check(); await control.command(`PASS ${p.credential.password}`, [230]); }
      await control.command("TYPE I", [200]);
      const budget = new Budget(p);
      const transfer = async (command: string, consume: (chunk: Buffer) => Promise<void>) => {
        await op.check();
        const reply = await control.command("EPSV", [229]);
        const match = /^.*\(\|\|\|([1-9]\d{0,4})\|\)\.?$/.exec(reply.text);
        const port = Number(match?.[1]);
        if (!match || !endpoint.dataPorts.includes(port)) reject("DATA_ENDPOINT_NOT_ALLOWED");
        // Always the exact pinned control address; no server-provided host is accepted.
        const data = await connect(endpoint.address, port, op, sockets);
        try {
          await control.command(command, [125, 150]);
          for await (const chunk of data) { await op.check(); await consume(Buffer.from(chunk)); }
          await op.check();
          if ((await control.read()).code !== 226) reject("FTP_TRANSFER");
        } finally { data.destroy(); }
      };
      const walk = async (remoteDir: string, localDir: string, depth: number): Promise<void> => {
        const entries: { name: string; dir: boolean; size: number }[] = [];
        const seen = new Set<string>(); let buffer = "";
        await transfer(`MLSD ${remoteDir}`, async chunk => {
          budget.chunk(chunk.length, 0); buffer += chunk.toString("latin1");
          for (;;) {
            const end = buffer.indexOf("\r\n"); if (end < 0) break;
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            if (line.length > 4096) reject("LISTING_LIMIT");
            const split = line.indexOf(" ");
            if (split < 1) reject("INVALID_LISTING");
            const name = safeName(line.slice(split + 1));
            if (!/^[\x20-\x7e]+$/.test(name) || seen.has(name)) reject("INVALID_LISTING");
            seen.add(name); budget.entry(depth + 1);
            const facts = new Map<string, string>();
            for (const fact of line.slice(0, split).split(";").filter(Boolean)) {
              const match = /^([a-zA-Z.]+)=([^;]*)$/.exec(fact);
              if (!match || facts.has(match[1].toLowerCase())) reject("INVALID_LISTING");
              facts.set(match[1].toLowerCase(), match[2]);
            }
            const type = facts.get("type")?.toLowerCase();
            if (type !== "dir" && type !== "file") reject("SPECIAL_FILE");
            const sizeText = facts.get("size"), size = type === "dir" ? 0 : Number(sizeText);
            if (type === "file" && (!sizeText || !/^\d+$/.test(sizeText))) reject("INVALID_LISTING");
            if (type === "file") budget.file(size);
            entries.push({ name, dir: type === "dir", size });
          }
          if (buffer.length > 4096) reject("LISTING_LIMIT");
        });
        if (buffer) reject("INVALID_LISTING");
        for (const entry of entries) {
          await op.check();
          const remotePath = path.posix.join(remoteDir, entry.name), local = path.join(localDir, entry.name);
          if (remotePath.length > 2048) reject("INVALID_PATH");
          if (entry.dir) { await mkdir(local, { mode: 0o700 }); await walk(remotePath, local, depth + 1); }
          else {
            const output = await open(local, "wx", 0o600); let bytes = 0;
            try {
              await transfer(`RETR ${remotePath}`, async chunk => {
                bytes += chunk.length; budget.chunk(chunk.length, bytes);
                if (bytes > entry.size) reject("SIZE_MISMATCH");
                let written = 0;
                while (written < chunk.length) { await op.check(); written += (await output.write(chunk, written, chunk.length - written)).bytesWritten; }
              });
              if (bytes !== entry.size) reject("SIZE_MISMATCH");
            } finally { await output.close(); }
          }
        }
      };
      await walk(remote, dest.stage, 0);
      await op.check(); await dest.commit(); success = true;
      return { localPath: target, version: null, sourceType: "ftp" };
    } catch (e) { throw safeFailure(e, op); }
    finally {
      abort(); op.signal.removeEventListener("abort", abort);
      try { await dest?.close(success); } finally { op.close(); }
    }
  }
}
