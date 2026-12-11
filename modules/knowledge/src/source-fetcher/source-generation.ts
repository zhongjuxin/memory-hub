import { mkdir, mkdtemp, writeFile, readFile, rm, chmod, readdir, open } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { CodeGraphBuildContext, CodeGraphBuildResult } from "../store/code-graph-service.js";
import type { CodeGraphInstance } from "../engines/code/bridge.js";
import { SourceFetcherRegistry } from "./registry.js";
import { LocalSourceFetcher } from "./local-fetcher.js";
import { type LocalSourcePolicy, type FtpSourcePolicy, type SourcePolicy, pinDirectory, reject, safeFailure } from "./source-policy.js";

/** Server config only: selector may choose policy by verified task/resource, never HTTP JSON. */
export interface SourceGenerationConfig {
  local?: Omit<LocalSourcePolicy, "managedRoot" | "currentGrant" | "signal">;
  ftp?: Omit<FtpSourcePolicy, "managedRoot" | "currentGrant" | "signal">;
}
export interface SourceGenerationEngine {
  index: (projectRoot: string) => Promise<CodeGraphInstance>;
  open: (projectRoot: string) => Promise<CodeGraphInstance>;
  close: (instance: CodeGraphInstance) => void;
  stats: (instance: CodeGraphInstance) => { files?: number; fileCount?: number; nodes?: number; nodeCount?: number; edges?: number; edgeCount?: number };
  publish: (id: string, instance: CodeGraphInstance) => void;
}
export interface SourceGenerationReceipt {
  schema: "kp27-source-generation-v1";
  generation: string;
  sourceType: "local" | "ftp";
  serviceId: string; teamId: string; assetId: string; version: number;
  project: string;
  raw: string;
  manifestSHA256: string;
}
const receiptKey = "source_generation";
async function discardPrivateGeneration(generation: string): Promise<void> {
  // Locked raw is read-only even to this cap-dropped service. Unlock only a generation
  // owned by this failed task, never a committed receipt or any older generation.
  const unlock = async (directory: string): Promise<void> => {
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await unlock(path.join(directory, entry.name));
    }
  };
  await unlock(generation);
  await rm(generation, { recursive: true, force: true });
}
function scopedId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) reject("INVALID_SCOPE"); return value;
}
export function sourceGenerationReceipt(statsJson: string | null | undefined): SourceGenerationReceipt | undefined {
  if (!statsJson) return undefined;
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(statsJson); } catch { return reject("INVALID_GENERATION_RECEIPT"); }
  const value = parsed?.[receiptKey];
  if (value === undefined) return undefined;
  const r = value as SourceGenerationReceipt;
  if (!r || r.schema !== "kp27-source-generation-v1" || !/^g-[A-Za-z0-9]{6}$/.test(r.generation) ||
      !["local", "ftp"].includes(r.sourceType) || !Number.isSafeInteger(r.version) || r.version < 1 ||
      !/^[a-f0-9]{64}$/.test(r.manifestSHA256) ||
      r.project !== `.source-generations/${r.generation}/derived/project` ||
      r.raw !== `.source-generations/${r.generation}/raw/snapshot`) reject("INVALID_GENERATION_RECEIPT");
  scopedId(r.serviceId); scopedId(r.teamId); scopedId(r.assetId);
  return r;
}
export function sourceGenerationProject(assetDir: string, receipt: SourceGenerationReceipt): string {
  const suffix = path.join(scopedId(receipt.serviceId), scopedId(receipt.teamId), scopedId(receipt.assetId));
  if (!path.isAbsolute(assetDir) || !assetDir.endsWith("/" + suffix)) reject("GENERATION_SCOPE_MISMATCH");
  return path.join(assetDir, receipt.project);
}
/** Validate exact committed receipt + immutable stage manifest before reopening its index.
 * A newer pending/failed task may leave the previous receipt in stats_json deliberately.
 */
export async function openSourceGeneration(assetDir: string, statsJson: string | null | undefined, engine: Pick<SourceGenerationEngine, "open">): Promise<CodeGraphInstance | undefined> {
  const receipt = sourceGenerationReceipt(statsJson); if (!receipt) return undefined;
  const project = sourceGenerationProject(assetDir, receipt);
  const directory = await pinDirectory(project); await directory.close();
  const manifest = await readFile(path.join(assetDir, ".source-generations", receipt.generation, "manifest.json"));
  if (createHash("sha256").update(manifest).digest("hex") !== receipt.manifestSHA256) reject("GENERATION_MANIFEST_MISMATCH");
  const m = JSON.parse(manifest.toString());
  if (m.project !== receipt.project || m.raw !== receipt.raw || m.version !== receipt.version || m.assetId !== receipt.assetId || m.serviceId !== receipt.serviceId || m.teamId !== receipt.teamId || m.sourceType !== receipt.sourceType) reject("GENERATION_MANIFEST_MISMATCH");
  return engine.open(project);
}

/** Fetch and derive entirely privately. This function NEVER changes pool/old dirs/metadata.
 * Terminal service CAS publishes the exact receipt; publish() only fills a recoverable cache.
 */
export async function buildSourceGeneration(ctx: CodeGraphBuildContext, config: SourceGenerationConfig | undefined, engine: SourceGenerationEngine): Promise<CodeGraphBuildResult> {
  const type = new SourceFetcherRegistry().resolve(ctx.repoUrl).supportedType;
  if (type !== "local" && type !== "ftp") reject("NON_SNAPSHOT_SOURCE");
  const selected = config?.[type]; if (!selected) reject("POLICY_REQUIRED");
  if (!ctx.signal || !ctx.currentGrant || !Number.isSafeInteger(ctx.version)) reject("TRUSTED_CONTEXT_REQUIRED");
  let generation = "", instance: CodeGraphInstance | undefined;
  const check = async () => { if (ctx.signal.aborted) reject("ABORTED"); if (!await ctx.currentGrant()) reject("GRANT_REVOKED"); if (ctx.signal.aborted) reject("ABORTED"); };
  try {
    await check();
    scopedId(ctx.serviceId); scopedId(ctx.teamId); scopedId(ctx.codeGraphId);
    await mkdir(ctx.dir, { recursive: true, mode: 0o700 });
    const asset = await pinDirectory(ctx.dir); await asset.close();
    const generations = path.join(ctx.dir, ".source-generations");
    await mkdir(generations, { recursive: true, mode: 0o700 });
    const generationsFd = await pinDirectory(generations); await generationsFd.close();
    generation = await mkdtemp(path.join(generations, "g-"));
    const rawRoot = path.join(generation, "raw"), derivedRoot = path.join(generation, "derived");
    await mkdir(rawRoot, { mode: 0o700 }); await mkdir(derivedRoot, { mode: 0o700 });
    const policy = { ...selected, managedRoot: rawRoot, currentGrant: ctx.currentGrant, signal: ctx.signal } as SourcePolicy;
    const registry = new SourceFetcherRegistry(type === "local" ? { local: policy as LocalSourcePolicy } : { ftp: policy as FtpSourcePolicy });
    const raw = path.join(rawRoot, "snapshot");
    ctx.setInternalStatus("fetching");
    await registry.resolve(ctx.repoUrl).fetch(ctx.repoUrl, ctx.branch, raw);
    await check();
    const rejectDerivedInputs = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if ([".git", ".codegraph"].includes(entry.name.toLowerCase())) reject("RESERVED_DERIVED_INPUT");
        if (entry.isDirectory()) await rejectDerivedInputs(path.join(directory, entry.name));
      }
    };
    await rejectDerivedInputs(raw);
    // A separate copy keeps locked raw bytes outside the derived/index mutation domain.
    const project = path.join(derivedRoot, "project");
    await new LocalSourceFetcher({ ...policy, managedRoot: derivedRoot, allowedRoots: [rawRoot] }).fetch(raw, "", project);
    const lockRaw = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const item = path.join(directory, entry.name);
        if (entry.isDirectory()) await lockRaw(item);
        else await chmod(item, 0o400);
      }
      await chmod(directory, 0o500);
    };
    await lockRaw(raw);
    ctx.setInternalStatus("indexing");
    // The real module engine is used; no injected fake worker may certify normal API readiness.
    instance = await engine.index(project);
    await check();
    const stats = engine.stats(instance);
    const relative = path.relative(ctx.dir, generation);
    const manifest = JSON.stringify({ schema: "kp27-source-generation-v1", generation: path.basename(generation),
      sourceType: type, serviceId: ctx.serviceId, teamId: ctx.teamId, assetId: ctx.codeGraphId, version: ctx.version,
      project: `${relative}/derived/project`, raw: `${relative}/raw/snapshot` });
    await writeFile(path.join(generation, "manifest.json"), manifest, { flag: "wx", mode: 0o400 });
    const receipt: SourceGenerationReceipt = { ...JSON.parse(manifest), manifestSHA256: createHash("sha256").update(manifest).digest("hex") };
    const prepared = instance; engine.close(prepared); instance = undefined;
    // Persist files and directory entries BEFORE allowing a durable SQLite receipt.
    // Receipt + immutable generation is recoverable; no filesystem/SQLite atomicity is claimed.
    const flush = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const item = path.join(directory, entry.name);
        if (entry.isDirectory()) await flush(item);
        else {
          const handle = await open(item, "r"); try { await handle.sync(); } finally { await handle.close(); }
        }
      }
      const handle = await open(directory, "r"); try { await handle.sync(); } finally { await handle.close(); }
    };
    await flush(generation);
    const parentHandle = await open(generations, "r"); try { await parentHandle.sync(); } finally { await parentHandle.close(); }
    await check();
    return {
      stats: { files: stats.fileCount ?? stats.files ?? 0, nodes: stats.nodeCount ?? stats.nodes ?? 0, edges: stats.edgeCount ?? stats.edges ?? 0 },
      publication: {
        receipt: { ...receipt },
        async publish() {
          // Reopen from the durable exact receipt. After CAS never refetch or re-check a now
          // expired task grant: this is recovery of an already-approved generation, not new work.
          const opened = await openSourceGeneration(ctx.dir, JSON.stringify({ source_generation: receipt }), engine);
          if (opened) engine.publish(ctx.codeGraphId, opened);
        },
        async discard() { await discardPrivateGeneration(generation); },
      },
    };
  } catch (e) {
    if (instance) engine.close(instance);
    if (generation) await discardPrivateGeneration(generation);
    throw safeFailure(e);
  }
}
