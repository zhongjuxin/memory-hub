// S4 production server for RC-20261112-01.
// Starts Core gateway, Knowledge and Panel in one container; Panel binds 0.0.0.0
// so nginx can reverse-proxy to it. Data root is persistent and initially empty.
// No synthetic seed. Admin/team bootstrap is idempotent via credentials.json.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer as createHttpsServer } from 'node:https';

const DATA = process.env.S4_DATA_ROOT || '/data';
const CORE_PORT = Number(process.env.S4_CORE_PORT || 21251);
const KNOWLEDGE_PORT = Number(process.env.S4_KNOWLEDGE_PORT || 21253);
const PANEL_PORT = Number(process.env.S4_PANEL_PORT || 21257);
const MODEL_BASE = process.env.S4_MODEL_BASE_URL || 'https://api.zhongjx.xyz/v1';
const MODEL_ID = process.env.S4_MODEL_ID || 'deepseek-flash';
const TEAM_NAME = process.env.S4_TEAM_NAME || '团队记忆';
const ADMIN_USERNAME = process.env.S4_ADMIN_USERNAME || 'admin';

const secretsDir = path.join(DATA, 'secrets');
for (const d of ['home', 'logs', 'core', 'metadata', 'knowledge', 'knowledge/ssh-keys', 'panel', 'panel/agent-templates', 'tmp', 'secrets']) {
  fs.mkdirSync(path.join(DATA, d), { recursive: true, mode: 0o700 });
}
fs.chmodSync(secretsDir, 0o700);

function readOrCreateSecret(name) {
  const p = path.join(secretsDir, name);
  if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  const v = randomBytes(32).toString('hex');
  fs.writeFileSync(p, v + '\n', { mode: 0o600, flag: 'wx' });
  return v;
}
function readSecret(name, required = true) {
  const p = path.join(secretsDir, name);
  if (!fs.existsSync(p)) {
    if (required) throw new Error(`missing secret: ${p}`);
    return '';
  }
  return fs.readFileSync(p, 'utf8').trim();
}

const serviceKey = readOrCreateSecret('core-service.key');
const adminKey = readOrCreateSecret('admin-user.key');
const knowledgeKey = readOrCreateSecret('knowledge-service.key');
const callbackToken = readOrCreateSecret('knowledge-callback.key');
const modelKey = readSecret('model.key');

const coreConfig = {
  deployMode: 'standalone',
  instanceId: 'main',
  server: { host: '127.0.0.1', port: CORE_PORT, apiKey: serviceKey, corsOrigins: [] },
  data: { baseDir: path.join(DATA, 'core'), fileStore: 'local', fileStoreOthers: 'local' },
  stateBackend: 'local',
  worker: { concurrency: 1 },
  scanner: { instances: 'main' },
  metadata: { store: { sqliteBaseDir: path.join(DATA, 'metadata') } },
  // 客户端段（agent_source）白名单：与 proxy 路由段一致；zcode/kimicode 为三人测试自定义段。
  upstream: {
    supportedAgents: [
      { agent_source: 'claude-code', protocol: 'anthropic', display_name: 'Claude Code' },
      { agent_source: 'codebuddy', protocol: 'openai-chat', display_name: 'CodeBuddy' },
      { agent_source: 'codex', protocol: 'openai-responses', display_name: 'Codex' },
      { agent_source: 'workbuddy', protocol: 'openai-responses', display_name: 'WorkBuddy' },
      { agent_source: 'dsh', protocol: 'openai-chat', display_name: 'DeepSeek Harness' },
      { agent_source: 'opencode', protocol: 'openai-chat', display_name: 'OpenCode' },
      { agent_source: 'pi', protocol: 'openai-chat', display_name: 'Pi' },
      { agent_source: 'hermes', protocol: 'anthropic', display_name: 'Hermes' },
      { agent_source: 'openclaw', protocol: 'anthropic', display_name: 'OpenClaw' },
      { agent_source: 'zcode', protocol: 'openai-chat', display_name: 'ZCode' },
      { agent_source: 'kimicode', protocol: 'openai-chat', display_name: 'KimiCode' },
    ],
  },
  llm: {
    provider: 'openai', baseUrl: MODEL_BASE, model: MODEL_ID, apiKey: modelKey,
    maxTokens: 4096, timeoutMs: 60000, stream: false,
  },
  memory: {
    extraction: { enabled: true },
    embedding: { enabled: false },
    llm: { enabled: true },
    pipeline: { enableWarmup: false },
  },
  skill: {
    enabled: true, storeBackend: 'sqlite', contentBackend: 'local',
    routing: { mode: 'bm25' }, extraction: { enabled: false },
    resources: { allowExecutable: false },
  },
  observability: Object.fromEntries(['otel', 'clickhouse', 'kafka', 'langfuse'].map((k) => [k, { enabled: false }])),
  analytics: { clickhouse: { enabled: false } },
};
fs.writeFileSync(path.join(DATA, 'core.private.json'), JSON.stringify(coreConfig, null, 2) + '\n', { mode: 0o600 });

Object.assign(process.env, {
  HOME: path.join(DATA, 'home'), TMPDIR: path.join(DATA, 'tmp'), NODE_ENV: 'production',
  UV_THREADPOOL_SIZE: '2', NODE_NO_WARNINGS: '1', NO_COLOR: '1',
  TDAI_GATEWAY_CONFIG: path.join(DATA, 'core.private.json'),
  TDAI_DATA_DIR: path.join(DATA, 'core'),
  // Share the same store as the V2 data plane; otherwise L1 lands in an in-memory pipeline store.
  MEMORY_TENCENTDB_ROOT: path.join(DATA, 'core'),
  TDAI_METADATA_SQLITE_BASE_DIR: path.join(DATA, 'metadata'),
  TDAI_ATTEMPT_LEDGER_DB: path.join(DATA, 'metadata', 'attempts.sqlite'),
  LOG_PATH: path.join(DATA, 'logs') + '/',
  STORE_MODE: 'sqlite', STATE_BACKEND: 'local',
  FILE_STORE_MODE: 'local', FILE_STORE_OTHERS: 'local',
  TDAI_API_TRACE_ENABLED: 'false', TDAI_OTEL_ENABLED: 'false',
  ANALYTICS_CLICKHOUSE_ENABLED: 'false',
  WORKER_CONCURRENCY: '1', SCANNER_INSTANCES: 'main',
  V3_STRICT_ISOLATION: 'true',
  // 分级治理：日常内容候选（L1/L2/L3/flush）自动批准开关（false=全部恢复人工）
  GOVERNANCE_AUTO_APPROVE: 'true',
  S4_SERVICE_KEY: serviceKey,
  S4_ADMIN_USER_KEY: adminKey,
  LLM_API_KEY: modelKey, LLM_BASE_URL: MODEL_BASE, LLM_MODEL: MODEL_ID,
});

const { TdaiGateway } = await import('/app/artifacts/gateway.mjs');
// 日志洪水根因修复（2026-11-17）：skill.extraction.enabled=false → SkillExtractor 不实例化，
// 而 capture 的 skill effect 仍向 skill worker pool 派单，60 worker 每 20ms 重试 consume → ERROR+抑制循环 → 1.8MB/s 日志。
// 提取保持关闭，改为暂停 skill 派发（L1 记忆抽取走独立 pipeline，不受影响）。
const gateway = new TdaiGateway(undefined, { skillDispatchInitiallyPaused: true });
await gateway.start();
console.log(JSON.stringify({ event: 'core.started', port: CORE_PORT }));

Object.assign(process.env, {
  PORT: String(KNOWLEDGE_PORT),
  KNOWLEDGE_SERVICE_KEY: knowledgeKey,
  KNOWLEDGE_CALLBACK_TOKEN: callbackToken,
  KNOWLEDGE_DATA_DIR: path.join(DATA, 'knowledge'),
  KNOWLEDGE_DB_PATH: path.join(DATA, 'knowledge/knowledge.sqlite'),
  KNOWLEDGE_SSH_KEY_DIR: path.join(DATA, 'knowledge/ssh-keys'),
  KNOWLEDGE_PUBLIC_BASE_URL: `http://127.0.0.1:${KNOWLEDGE_PORT}/v3`,
  API_PREFIX: '/v3', TMC_CALLBACK_URL: '',
  KNOWLEDGE_CORE_ACL_URL: `http://127.0.0.1:${CORE_PORT}`,
  KNOWLEDGE_CORE_SERVICE_TOKEN: serviceKey,
  KNOWLEDGE_CLICKHOUSE_ENABLED: 'false',
  KNOWLEDGE_AUTO_SYNC_ENABLED: 'false',
  KNOWLEDGE_WIKI_INGEST_CONCURRENCY: '1',
  KNOWLEDGE_LLM_GLOBAL_CONCURRENCY: '1',
  LOG_LEVEL: 'info',
  LLM_MODE: 'custom', LLM_PROTOCOL: 'openai', LLM_PROVIDER: 'custom',
  LLM_TIMEOUT_MS: '60000', LLM_STREAM: 'false',
});
const { createApp } = await import('/app/knowledge/dist/server.mjs');
const { serve } = await import('/app/knowledge/node_modules/@hono/node-server/dist/index.mjs');
// Wiki 初始发布需要专用 ed25519 native signer（F2 安全设计）。首次启动生成并持久化私钥(600)，
// 传入 createApp 供 page-revision 初始发布签名；生成失败不阻断 knowledge 启动（wiki 发布才需要）。
let wikiInitialSigner;
try {
  const { generateKeyPairSync, createPrivateKey } = await import('node:crypto');
  const signerKeyPath = path.join(secretsDir, 'wiki-initial-signer.key');
  if (!fs.existsSync(signerKeyPath)) {
    const { privateKey } = generateKeyPairSync('ed25519');
    fs.writeFileSync(signerKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  }
  wikiInitialSigner = { keyId: 'wiki-initial-signer', privateKey: createPrivateKey(fs.readFileSync(signerKeyPath, 'utf8')) };
} catch (err) {
  console.log(JSON.stringify({ event: 'wiki.signer.unavailable', error: String(err && err.message || err) }));
}
const knowledgeApp = createApp(wikiInitialSigner ? { initialPublicationSigner: wikiInitialSigner } : {});
const servers = [serve({ fetch: knowledgeApp.app.fetch, hostname: '127.0.0.1', port: KNOWLEDGE_PORT })];
console.log(JSON.stringify({ event: 'knowledge.started', port: KNOWLEDGE_PORT }));

const registry = path.join(DATA, 'panel-registry.private.json');
fs.writeFileSync(registry, JSON.stringify({
  instances: [{ id: 'main', name: 'S4 Team Memory', gateway_endpoint: `http://127.0.0.1:${CORE_PORT}`, api_key: serviceKey }],
}, null, 2) + '\n', { mode: 0o600 });

Object.assign(process.env, {
  HOST: '0.0.0.0', PORT: String(PANEL_PORT),
  UI_DIST_DIR: '/app/web/dist',
  METADATA_INSTANCES_CONFIG: registry,
  KNOWLEDGE_SERVICE_URL: `http://127.0.0.1:${KNOWLEDGE_PORT}`,
  KNOWLEDGE_AUTH_TOKEN: knowledgeKey,
  PANEL_KNOWLEDGE_CALLBACK_TOKENS_JSON: JSON.stringify({ main: callbackToken }),
  KNOWLEDGE_LLM_BINDING_SYNC: 'false',
  PANEL_AUTH_MODE: 'oidc',
  PANEL_AUTH_SESSION_SECURE: 'true',
  PANEL_AUTH_IDENTITY_STORE_PATH: path.join(DATA, 'panel/identities.private.json'),
  PANEL_CLICKHOUSE_ENABLED: 'false',
  TASK_SOURCE_ENABLED: '',
  PANEL_FEATURE_ANALYTICS_ENABLED: 'false',
  TDAI_AGENT_TEMPLATE_DIR: path.join(DATA, 'panel/agent-templates'),
  LOG_FORMAT: 'json',
});
const { loadPanelConfig } = await import('/app/panel/dist/panel/config/panel-config.js');
const { buildPanelDeps } = await import('/app/panel/dist/panel/panel-deps.js');
const { buildPanelApp } = await import('/app/panel/dist/panel/http/app.js');
const panelApp = buildPanelApp(buildPanelDeps(loadPanelConfig()));
const panelTls = {
  key: fs.readFileSync(path.join(DATA, 'tls/panel.key')),
  cert: fs.readFileSync(path.join(DATA, 'tls/panel.crt')),
};
servers.push(serve({ fetch: panelApp.fetch, hostname: '0.0.0.0', port: PANEL_PORT, createServer: createHttpsServer, serverOptions: panelTls }));
console.log(JSON.stringify({ event: 'panel.started', port: PANEL_PORT }));

async function callCore(route, body, userKey = adminKey) {
  const r = await fetch(`http://127.0.0.1:${CORE_PORT}${route}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${serviceKey}`,
      'x-tdai-service-id': 'main',
      'x-tdai-user-key': userKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

const credentialsPath = path.join(DATA, 'credentials.json');
let credentials = null;
if (fs.existsSync(credentialsPath)) credentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
if (!credentials) {
  let admin = null;
  const init = await callCore('/v3/internal/meta/user/init-admin', { username: ADMIN_USERNAME, user_key: adminKey });
  if (init.status === 200 && init.json?.code === 0) {
    admin = init.json.data;
  } else {
    // Existing data root: recover the admin id from a fresh init response is not possible.
    // Keep the error visible instead of silently creating a second admin.
    throw new Error(`admin bootstrap failed: ${init.status} ${init.text.slice(0, 300)}`);
  }
  const team = await callCore('/v3/meta/team/create', { name: TEAM_NAME, owner_user_id: admin.user_id });
  if (team.status !== 200 || team.json?.code !== 0) throw new Error(`team bootstrap failed: ${team.status} ${team.text.slice(0, 300)}`);
  const teamId = team.json.data.team_id;
  await callCore('/v3/meta/team-member/add', { team_id: teamId, user_id: admin.user_id, role: 'admin', status: 'active' });
  credentials = {
    schema: 's4-production-credentials/v1',
    adminUsername: ADMIN_USERNAME,
    adminUserId: admin.user_id,
    adminKeyFile: path.join(secretsDir, 'admin-user.key'),
    teamId,
    teamName: TEAM_NAME,
    instanceId: 'main',
    ports: { core: CORE_PORT, knowledge: KNOWLEDGE_PORT, panel: PANEL_PORT },
    model: MODEL_ID,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(credentialsPath, JSON.stringify(credentials, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ event: 'bootstrap.complete', adminUserId: admin.user_id, teamId }));
} else {
  console.log(JSON.stringify({ event: 'bootstrap.reused', adminUserId: credentials.adminUserId, teamId: credentials.teamId }));
}

fs.writeFileSync(path.join(DATA, 'READY.json'), JSON.stringify({
  status: 'PRODUCTION_READY', instanceId: 'main', ports: { core: CORE_PORT, knowledge: KNOWLEDGE_PORT, panel: PANEL_PORT },
  teamId: credentials.teamId, model: MODEL_ID, readyAt: new Date().toISOString(),
}, null, 2) + '\n', { mode: 0o600 });

const shutdown = async (signal) => {
  console.log(JSON.stringify({ event: 'shutdown', signal }));
  for (const s of servers) { try { s.close(); } catch {} }
  try { await gateway.stop(); } catch {}
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
setInterval(() => console.log(JSON.stringify({ event: 'heartbeat', at: new Date().toISOString() })), 60000);
