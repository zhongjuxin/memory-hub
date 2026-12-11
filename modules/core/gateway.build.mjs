import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { copyFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";

const root = path.dirname(fileURLToPath(import.meta.url));
// Bundle every local gateway dependency. Only npm packages and Node builtins
// remain external; missing relative sources are never broadly externalized.
export async function buildGateway(outdir) {
  if (!outdir) throw new Error("An explicit candidate output directory is required");
  execFileSync(process.execPath, ["--max-old-space-size=500", path.join(root, "scripts/extract-runtime-schemas.mjs"), "--check"], { cwd: root, stdio: "inherit" });
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["src/gateway/server.ts"],
    outdir,
    entryNames: "gateway",
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "external",
    metafile: true,
    sourcemap: false,
    logLevel: "warning",
  });
  // param-registry resolves this authoritative static asset beside import.meta.url.
  // Do not fabricate a registry or patch metadata service to tolerate its absence.
  await mkdir(outdir, { recursive: true });
  await copyFile(path.join(root, "src/metadata/config/metadata_config_params.json"),
    path.join(outdir, "metadata_config_params.json"));
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await buildGateway(process.argv[2]);
}
