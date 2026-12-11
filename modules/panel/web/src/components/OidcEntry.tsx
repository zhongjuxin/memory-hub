import { useEffect, useRef, useState } from 'react';
import { authMethodsApi } from '@/lib/api/auth';

/** OIDC callback, PKCE, state, nonce and tokens stay exclusively in the BFF. */
export function OidcEntry({ instanceId, intent = 'login' }: { instanceId: string; intent?: 'login' | 'bind' }) {
  const [available, setAvailable] = useState(false);
  const [label, setLabel] = useState('企业 OIDC');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latch = useRef(false);
  useEffect(() => {
    let cancelled = false;
    authMethodsApi.list().then(({ methods }) => {
      if (cancelled) return;
      const oidc = methods.find((method) => method.type === 'oidc' && method.enabled);
      setAvailable(!!oidc); if (oidc) setLabel(oidc.display_name);
    }).catch(() => { if (!cancelled) { setAvailable(false); setError('无法确认 OIDC 配置；入口保持禁用。'); } });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => { setConfirmed(false); }, [instanceId, intent]);
  async function start() {
    if (latch.current || !available || !instanceId || (intent === 'bind' && !confirmed)) return;
    latch.current = true; setBusy(true); setError('');
    try {
      const { authorization_url } = await authMethodsApi.startOidc(instanceId, intent);
      const destination = new URL(authorization_url);
      if (destination.username || destination.password || !['https:', 'http:'].includes(destination.protocol) ||
          (destination.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(destination.hostname))) throw new Error('OIDC 返回了不安全的跳转地址');
      window.location.assign(destination.href);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); latch.current = false; setBusy(false); }
  }
  return <section aria-label={intent === 'bind' ? 'OIDC 已有账号绑定' : 'OIDC 登录'}>
    <p>{intent === 'bind' ? '仅将企业身份明确绑定到当前已登录账号；不按 email 自动合并，不新建账号或成员。' : 'OIDC 仅登录已明确绑定的现有账号；不自动开户、不按 email 合并。'}</p>
    {intent === 'bind' && <label><input type="checkbox" checked={confirmed} disabled={busy || !available} onChange={(event) => setConfirmed(event.target.checked)} />我确认将企业身份绑定到当前账号</label>}
    <button type="button" disabled={busy || !available || !instanceId || (intent === 'bind' && !confirmed)} onClick={() => void start()}>{busy ? '正在请求 OIDC…' : `${intent === 'bind' ? '绑定' : '使用'} ${label}${intent === 'login' ? ' 登录' : ''}`}</button>
    {!available && <p role="status">OIDC 未启用或配置尚未验证；真实 IdP 验收仍为 BLOCKED。</p>}
    {error && <p role="alert">{error} 不自动重试，不回退旧凭据。</p>}
  </section>;
}
