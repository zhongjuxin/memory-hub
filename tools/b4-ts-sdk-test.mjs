#!/usr/bin/env node
// -*- coding: utf-8 -*-
/**
 * B4-2 机器验证：TencentDB Agent Memory TypeScript SDK 发布包接口形状（离线）。
 *
 * 运行方式（用 W/runtime/core/node_modules/tsx 执行）：
 *   node $W/runtime/core/node_modules/.bin/tsx tools/b4-ts-sdk-test.mjs [--evidence-dir DIR]
 *
 * 离线约束：
 *   - 不下载依赖：把 work/modules/typescript-sdk/src 复制到 /tmp staging，
 *     并 symlink node_modules -> W/runtime/core/node_modules（复用工作副本
 *     runtime 已有依赖，含 undici / typescript / @types/node）；
 *   - 不访问外部 API：通过 v3 MemoryClient 的 (transport, isolation) 构造分支
 *     注入本地 fake Transport，正负矩阵全部本地模拟；
 *   - 类型验证：用 runtime 里的 tsc --noEmit 对 SDK public surface 做
 *     正/反两份类型断言文件的编译检查。
 *
 * 退出码：0 = 全部 PASS；1 = 存在 FAIL。
 */

import { spawnSync } from "node:child_process";
import { execPath } from "node:process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(TOOLS_DIR, "..");
const SDK_SRC = path.join(WORKSPACE, "work", "modules", "typescript-sdk", "src");
const SDK_PACKAGE_JSON = path.join(WORKSPACE, "work", "modules", "typescript-sdk", "package.json");
const RUNTIME_NODE_MODULES = path.join(WORKSPACE, "runtime", "core", "node_modules");
const TSC_BIN = path.join(RUNTIME_NODE_MODULES, "typescript", "bin", "tsc");
const DEFAULT_EVIDENCE_ROOT = path.join(WORKSPACE, "evidence");

const SCHEMA = "s4-b4-ts-sdk-offline/v1";

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const tests = [];
function record(name, ok, evidence = undefined) {
  const entry = { name, status: ok ? "PASS" : "FAIL" };
  if (evidence !== undefined) entry.evidence = evidence;
  tests.push(entry);
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}`);
}
const failedCount = () => tests.filter((t) => t.status === "FAIL").length;

function parseArgs(argv) {
  const out = { evidenceDir: null };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--evidence-dir") { out.evidenceDir = argv[i + 1]; i += 1; }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 本地 fake Transport（模拟服务端，含业务错误）
// ---------------------------------------------------------------------------

function makeFakeTransport(mode) {
  const calls = [];
  const post = async (p, body) => {
    calls.push({ path: p, body });
    if (mode === "ok") {
      return { hits: [{ id: "atm-fake-ts-1", score: 0.97, content: "fake hit" }], total: 1 };
    }
    if (mode === "bad_service_key") {
      throw new sdk.TDAMError(40101, "invalid service api key", "req-fake-ts-svc-1");
    }
    if (mode === "bad_user_key") {
      throw new sdk.TDAMError(40301, "invalid user key", "req-fake-ts-usr-1", { user_key_present: true });
    }
    throw new Error(`unknown fake transport mode: ${mode}`);
  };
  return { post, calls };
}

const ISO = { team_id: "team-b4", agent_id: "agent-b4", user_id: "user-b4" };

// ---------------------------------------------------------------------------
// 类型断言文件（tsc 编译检查用）
// ---------------------------------------------------------------------------

const TYPECHECK_VALID = `// B4-2 正例：public surface 类型断言（必须编译通过）
import {
  MemoryClient, MetadataClient, SkillClient, MemoryPromptClient, MemoryGenerationLogClient,
  ParamError, TDAMError, SkillErrorCode,
  type V3AtomicSearchRequest, type V3AtomicSearchData, type V3IsolationContext, type Transport,
} from "./sdk-src/index.ts";

const iso: V3IsolationContext = { team_id: "t", agent_id: "a", user_id: "u" };
const fakeTransport: Transport = {
  post: <T,>(_path: string, _body?: Record<string, unknown>) => Promise.resolve({} as T),
};

const client = new MemoryClient(fakeTransport, iso);
const req: V3AtomicSearchRequest = { query: "hello", limit: 5, type: "fact" };
const data: Promise<V3AtomicSearchData> = client.searchAtomic(req);

const meta = new MetadataClient(fakeTransport);
const skill = new SkillClient(fakeTransport);
const prompt = new MemoryPromptClient(fakeTransport);
const genlog = new MemoryGenerationLogClient(fakeTransport);

const pe: ParamError = new ParamError("bad input");
const te: TDAMError = new TDAMError(40101, "nope", "rid-1", { k: 1 });
const code: number = te.code;
const isTypeError: boolean = pe instanceof TypeError;

void [data, meta, skill, prompt, genlog, code, isTypeError, SkillErrorCode];
`;

const TYPECHECK_INVALID = `// B4-2 反例：非法用法（必须编译失败，否则类型守护失效）
import { MemoryClient, type V3AtomicSearchRequest } from "./sdk-src/index.ts";

const fake = { post: async <T,>(): Promise<T> => ({}) as T };
const iso = { team_id: "t", agent_id: "a", user_id: "u" };
const client = new MemoryClient(fake, iso);

// 错误 1：searchAtomic 入参缺少必填 query
const bad1: V3AtomicSearchRequest = { limit: 5 };

// 错误 2：query 类型不是 string
client.searchAtomic({ query: 123 });

void [bad1, client];
`;

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const args = parseArgs(process.argv);
const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "T");
const evidenceDir = args.evidenceDir
  ? path.resolve(args.evidenceDir)
  : path.join(DEFAULT_EVIDENCE_ROOT, `b4-sdk-offline-${ts}`);
fs.mkdirSync(evidenceDir, { recursive: true });

let sdk = null;
const staging = fs.mkdtempSync(path.join(os.tmpdir(), "b4-ts-sdk-"));

try {
  // -- staging：复制 SDK src + symlink node_modules（保持 work 树原样） ----
  fs.cpSync(SDK_SRC, path.join(staging, "sdk-src"), { recursive: true });
  fs.symlinkSync(RUNTIME_NODE_MODULES, path.join(staging, "node_modules"), "dir");
  fs.writeFileSync(path.join(staging, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(staging, "typecheck-valid.ts"), TYPECHECK_VALID);
  fs.writeFileSync(path.join(staging, "typecheck-invalid.ts"), TYPECHECK_INVALID);

  sdk = await import(pathToFileURL(path.join(staging, "sdk-src", "index.ts")).href);

  // -- 1. exports surface ----------------------------------------------------
  const runtimeExports = [
    "MemoryClient", "MemoryPromptClient", "MemoryGenerationLogClient", "SkillClient",
    "SkillErrorCode", "MetadataClient", "ParamError", "TDAMError", "HttpTransport",
    "MemoryFileReader", "StsCredentialManager", "StsCredential", "createMemoryFileReader", "cosV5Sign",
  ];
  const missing = runtimeExports.filter((k) => sdk[k] === undefined);
  record("sdk-exports-present", missing.length === 0, {
    checked: runtimeExports.length, missing,
    note: "纯类型导出（V3*/Skill*/Metadata* 等 100+ 类型名）由 tsc 测试覆盖，运行时已擦除",
  });

  // -- 2. 正例：searchAtomic 请求形状 ----------------------------------------
  const okT = makeFakeTransport("ok");
  const client = new sdk.MemoryClient(okT, ISO);
  const out = await client.searchAtomic({ query: "q-b4", limit: 5, type: "fact" });
  const call = okT.calls[okT.calls.length - 1];
  const body = call.body;
  const positiveOk =
    call.path === "/v3/atomic/search" &&
    body.team_id === ISO.team_id && body.agent_id === ISO.agent_id && body.user_id === ISO.user_id &&
    body.query === "q-b4" && body.limit === 5 && body.type === "fact" &&
    !("session_id" in body) &&
    out.total === 1;
  record("positive-search-atomic-request-shape", positiveOk, { path: call.path, body });

  // -- 3. withIsolation：session 覆盖 / 清除 ---------------------------------
  const c2 = client.withIsolation({ sessionId: "sess-b4" });
  await c2.searchAtomic({ query: "q2" });
  const body2 = okT.calls[okT.calls.length - 1].body;
  const c3 = c2.withIsolation({ sessionId: null });
  await c3.searchAtomic({ query: "q3" });
  const body3 = okT.calls[okT.calls.length - 1].body;
  record("with-isolation-session-override-and-clear",
    body2.session_id === "sess-b4" && !("session_id" in body3),
    { boundSession: body2.session_id, clearedAbsent: !("session_id" in body3) });

  // -- 4. 负例：空 team / agent / user ---------------------------------------
  const empties = {};
  for (const field of ["team_id", "agent_id", "user_id"]) {
    const iso = { ...ISO, [field]: "" };
    try {
      new sdk.MemoryClient(okT, iso);
      empties[field] = "no-throw";
    } catch (e) {
      empties[field] = `${e.name}`;
    }
  }
  record("negative-empty-team-agent-user-raise-paramerror",
    Object.values(empties).every((v) => v === "ParamError"), empties);

  // -- 5. 负例：错误 service key → TDAMError(40101) --------------------------
  const svcT = makeFakeTransport("bad_service_key");
  const svcClient = new sdk.MemoryClient(svcT, ISO);
  let svc = { raised: "none" };
  try {
    await svcClient.searchAtomic({ query: "q" });
  } catch (e) {
    svc = e instanceof sdk.TDAMError
      ? { raised: "TDAMError", code: e.code, requestId: e.requestId }
      : { raised: e.name };
  }
  record("negative-wrong-service-key-raises-tdamerror",
    svc.raised === "TDAMError" && svc.code === 40101 && svc.requestId === "req-fake-ts-svc-1", svc);

  // -- 6. 负例：错误 user key → TDAMError(40301, details) --------------------
  const usrT = makeFakeTransport("bad_user_key");
  const usrClient = new sdk.MemoryClient(usrT, ISO);
  let usr = { raised: "none" };
  try {
    await usrClient.searchAtomic({ query: "q" });
  } catch (e) {
    usr = e instanceof sdk.TDAMError
      ? { raised: "TDAMError", code: e.code, details: e.details }
      : { raised: e.name };
  }
  record("negative-wrong-user-key-raises-tdamerror-with-details",
    usr.raised === "TDAMError" && usr.code === 40301 && usr.details?.user_key_present === true, usr);

  // -- 7. ParamError 形状 ------------------------------------------------------
  const pe = new sdk.ParamError("bad");
  record("paramerror-is-typeerror-subclass", pe instanceof TypeError && pe.name === "ParamError",
    { name: pe.name, instanceOfTypeError: pe instanceof TypeError });

  // -- 8. package.json 发布形态 -------------------------------------------------
  const pkg = JSON.parse(fs.readFileSync(SDK_PACKAGE_JSON, "utf8"));
  const pkgOk =
    pkg.name === "@tencentdb-agent-memory/memory-sdk-ts-v2" &&
    typeof pkg.version === "string" && pkg.version.length > 0 &&
    pkg.type === "module" &&
    Boolean(pkg.exports?.["."]?.import && pkg.exports?.["."]?.types) &&
    Boolean(pkg.exports?.["./v3"]?.import && pkg.exports?.["./v3"]?.types) &&
    Boolean(pkg.engines?.node);
  record("package-json-release-shape", pkgOk, {
    name: pkg.name, version: pkg.version,
    exportsKeys: Object.keys(pkg.exports ?? {}), node: pkg.engines?.node,
  });

  // -- 9. tsc 正例：合法用法编译通过 --------------------------------------------
  const tscFlags = [
    "--noEmit", "--strict", "--target", "es2022", "--module", "esnext",
    "--moduleResolution", "bundler", "--skipLibCheck", "--types", "node",
    "--allowImportingTsExtensions",
    "typecheck-valid.ts",
  ];
  const tscValid = spawnSync(execPath, [TSC_BIN, ...tscFlags], { cwd: staging, encoding: "utf8" });
  record("tsc-valid-usage-compiles", tscValid.status === 0, {
    exitCode: tscValid.status,
    stderrTail: (tscValid.stderr || "").split("\n").slice(0, 5).join("\n"),
  });

  // -- 10. tsc 反例：非法用法必须被拒 -------------------------------------------
  const tscInvalid = spawnSync(execPath, [TSC_BIN, ...tscFlags.slice(0, -1), "typecheck-invalid.ts"],
    { cwd: staging, encoding: "utf8" });
  const invalidOutput = `${tscInvalid.stdout || ""}\n${tscInvalid.stderr || ""}`;
  record("tsc-invalid-usage-rejected",
    tscInvalid.status !== 0 && invalidOutput.includes("query"),
    { exitCode: tscInvalid.status, mentionsQuery: invalidOutput.includes("query") });
} catch (err) {
  record("suite-execution", false, { error: String(err && err.stack ? err.stack : err) });
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}

const result = {
  schema: SCHEMA,
  date: new Date().toISOString().slice(0, 10),
  scope: "B4-2 TypeScript SDK 发布包 exports/类型/searchAtomic 签名/错误处理；tsx 离线运行 + fake Transport + tsc --noEmit，零外部网络",
  productionChanged: false,
  externalCalls: 0,
  sdkSrc: SDK_SRC,
  node: `${execPath} (${process.version})`,
  tests,
  summary: {
    total: tests.length,
    passed: tests.length - failedCount(),
    failed: failedCount(),
  },
};
fs.writeFileSync(path.join(evidenceDir, "ts-result.json"), JSON.stringify(result, null, 2) + "\n");

console.log(`\nB4-ts overall: ${failedCount() === 0 ? "PASS" : "FAIL"} ` +
  `(${tests.length - failedCount()}/${tests.length}) -> ${path.join(evidenceDir, "ts-result.json")}`);
process.exit(failedCount() === 0 ? 0 : 1);
