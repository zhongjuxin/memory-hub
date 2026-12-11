// B9 管理员预绑定：Authentik 身份 ↔ Memory Hub 账号（2026-11-17，业主指示）
// 走平台自身模块：Core 绑定用内部 metaKernel（同 completeOidc 路径），
// Panel 身份库用 FileIdentityStore 原子写入。幂等；冲突即跳过并报告。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FetchKernelHttpAdapter } from '/app/panel/dist/panel/kernel/adapters/fetch-kernel-http-adapter.js';
import { FetchMetaKernelAdapter } from '/app/panel/dist/panel/kernel/adapters/fetch-meta-kernel-adapter.js';
import { InstanceRegistry } from '/app/panel/dist/panel/config/instance-registry.js';
import { ConsoleLogger } from '/app/panel/dist/panel/infra/console-logger.js';
import { FileIdentityStore, encryptSecret } from '/app/panel/dist/panel/auth/identity-store.js';

const ISSUER = 'https://auth.zhongjx.xyz/application/o/memory/';
const CLIENT_ID = 'memory-e8d8244438264e01897b3c6cbd86b13d';
const PROVIDER = 'oidc:' + createHash('sha256').update(JSON.stringify([ISSUER, CLIENT_ID])).digest('hex');
const SECRET = readFileSync('/data/panel/panel-session-secret', 'utf8').trim();
const STORE_PATH = '/data/panel/identities.private.json';
const INSTANCE = 'main';

// authentik username, authentik sub(uid), panel user_key
// 生产映射由管理员在服务器上自行填写，不入库（本仓库仅保留空模板）。
// sub(uid) 从 IdP 后台用户详情页获取；user_key 建议遵循 sky-mem-<姓名拼音> 命名约定。
const MAPPING = [
  // ['zhangsan', '<authentik sub (uid)>', 'sky-mem-zhangsan'],
];

const logger = new ConsoleLogger({ level: 'error', format: 'json' });
const registry = InstanceRegistry.load('/data/panel-registry.private.json');
const entry = registry.resolve(INSTANCE);
const meta = new FetchMetaKernelAdapter(new FetchKernelHttpAdapter(logger), 30000);
const store = new FileIdentityStore(STORE_PATH);
// Core 的 find/bind-external 需要"真实 user_key"（system_admin），注册表 api_key 会被 401。
const ADMIN_KEY = readFileSync('/data/secrets/admin-user.key', 'utf8').trim();
const ctx = () => ({
  instanceId: entry.instance_id,
  gatewayEndpoint: entry.gateway_endpoint,
  gatewayApiKey: entry.api_key,
  userKey: ADMIN_KEY,
  reqId: 'admin-prebind-20261117',
});
const admin = ctx();

const results = [];
for (const [username, uid, userKey] of MAPPING) {
  const r = { username, uid: uid.slice(0, 12), userKey, steps: [] };
  try {
    // 1. Core 现有绑定核查
    const found = await meta.invoke('user/find-by-external', { auth_provider: PROVIDER, external_id: uid }, admin);
    const existingId = found?.data?.user_id;
    // 2. 校验 user_key 并取 core user_id
    const verified = await meta.invoke('auth/verify', { user_key: userKey }, admin);
    const coreUserId = verified?.data?.user?.user_id;
    if (verified?.code !== 0 || verified?.data?.valid !== true || !coreUserId) {
      throw new Error('auth/verify failed: key invalid');
    }
    r.coreUserId = coreUserId;
    if (existingId && existingId !== coreUserId) {
      throw new Error(`conflict: already bound to ${existingId}`);
    }
    if (!existingId) {
      const bound = await meta.invoke('user/bind-external', { user_id: coreUserId, auth_provider: PROVIDER, external_id: uid }, admin);
      if (bound?.code !== 0 || bound?.data?.user_id !== coreUserId) {
        throw new Error('user/bind-external rejected');
      }
      r.steps.push('core-bound');
    } else {
      r.steps.push('core-already');
    }
    // 3. Panel 身份库
    const local = store.find(INSTANCE, PROVIDER, uid);
    if (local && local.coreUserId === coreUserId) {
      r.steps.push('store-already');
    } else {
      store.save({ instanceId: INSTANCE, providerId: PROVIDER, externalSubject: uid, coreUserId, encryptedUserKey: encryptSecret(userKey, SECRET) });
      r.steps.push('store-saved');
    }
    r.ok = true;
  } catch (e) {
    r.ok = false;
    r.error = String(e?.message || e);
  }
  results.push(r);
}
console.log(JSON.stringify({ provider: PROVIDER, results }, null, 2));
