import { useEffect, useRef, useState } from 'react';
import { metaPost } from '@/lib/api/base';
import { governanceFailure } from '@/lib/governance-policy';

type Effect = 'l0' | 'skill' | 'trace';
type Tuple = { team_id: string; agent_id: string; session_id: string };
type Decision = {
  contract_version: 'session-consent-v1'; allowed: boolean; reason: string;
  grant_id: string | null; version: number; expires_at_ms: number | null; effects: Effect[];
};
type GrantIntent = Tuple & {
  action: 'grant'; expected_version: number; scope: 'current-session-interaction';
  purpose: 'passive-team-capture'; payload_scope: 'current-user-assistant-only';
  effects: Effect[]; expires_at_ms: number;
};
type Pending = { action: 'grant'; intent: GrantIntent } | { action: 'revoke'; tuple: Tuple; version: number };
const effects: Effect[] = ['l0', 'skill', 'trace'];
const effectLabels: Record<Effect, string> = { l0: 'l0 · L0 交互记忆采集', skill: 'skill · 技能候选采集', trace: 'trace · 交互轨迹采集' };
const selectorValid = (value: string) => value.length > 0 && value.length <= 256 && value !== '.' && value !== '..' && !/[\\/\u0000-\u001f\u007f-\u009f]/.test(value);
function isEffect(value: unknown): value is Effect { return value === 'l0' || value === 'skill' || value === 'trace'; }
function isDecision(value: unknown): value is Decision {
  return typeof value === 'object' && value !== null &&
    'contract_version' in value && value.contract_version === 'session-consent-v1' &&
    'allowed' in value && typeof value.allowed === 'boolean' && 'reason' in value && typeof value.reason === 'string' &&
    'grant_id' in value && (value.grant_id === null || typeof value.grant_id === 'string') &&
    'version' in value && typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version >= 0 &&
    'expires_at_ms' in value && (value.expires_at_ms === null || (typeof value.expires_at_ms === 'number' && Number.isSafeInteger(value.expires_at_ms) && value.expires_at_ms > 0)) &&
    'effects' in value && Array.isArray(value.effects) && value.effects.every(isEffect) && value.effects.length <= 3 && new Set(value.effects).size === value.effects.length &&
    (!value.allowed || (typeof value.grant_id === 'string' && value.version > 0 && typeof value.expires_at_ms === 'number' && value.effects.length > 0));
}
function actionProof(value: unknown): string {
  if (typeof value !== 'object' || value === null || !('contract_version' in value) || value.contract_version !== 'session-consent-v1' ||
    !('action' in value) || value.action !== 'grant' || !('action_proof' in value) || typeof value.action_proof !== 'string' || !/^[a-f0-9]{64}$/.test(value.action_proof) ||
    !('challenge_expires_at_ms' in value) || typeof value.challenge_expires_at_ms !== 'number' || !Number.isSafeInteger(value.challenge_expires_at_ms) || value.challenge_expires_at_ms <= Date.now()) {
    throw new Error('无效或已过期的服务端 challenge；未提交 grant');
  }
  return value.action_proof;
}
const expiryLabel = (expires: number | null) => expires === null ? '无' : new Date(expires).toLocaleString();

/** Only selectors/intent leave the browser. The existing cookie BFF resolves the original key. */
export function SessionConsent({ initialTeamId = '', actorId }: { initialTeamId?: string; actorId: string }) {
  const [teamId, setTeamId] = useState(initialTeamId);
  const [agentId, setAgentId] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [decision, setDecision] = useState<Decision | null>(null);
  const [selected, setSelected] = useState<Effect[]>([]);
  const [minutes, setMinutes] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const [now, setNow] = useState(Date.now());
  const mounted = useRef(true);
  const generation = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  useEffect(() => {
    if (!decision?.expires_at_ms || decision.expires_at_ms <= Date.now()) return;
    const timer = window.setTimeout(() => setNow(Date.now()), decision.expires_at_ms - Date.now() + 1);
    return () => window.clearTimeout(timer);
  }, [decision]);
  const tuple: Tuple = { team_id: teamId, agent_id: agentId, session_id: sessionId };
  const validTuple = [teamId, agentId, sessionId].every(selectorValid);
  const duration = Number(minutes);
  const validDuration = minutes !== '' && Number.isInteger(duration) && duration >= 1 && duration <= 1440;
  const active = decision?.allowed === true && decision.expires_at_ms !== null && decision.expires_at_ms > now;
  function reset() {
    generation.current++; setDecision(null); setSelected([]); setMinutes(''); setPending(null); setAcknowledged(false); setLocked(false); setError(''); setReceipt('');
  }
  async function refresh() {
    if (!validTuple || inFlight.current) return;
    const request = ++generation.current;
    inFlight.current = true; setBusy(true); setDecision(null); setPending(null); setAcknowledged(false); setSelected([]); setMinutes(''); setReceipt(''); setError('');
    try {
      const result = await metaPost<unknown>('session-consent/get', { ...tuple });
      if (!mounted.current || request !== generation.current) return;
      if (!isDecision(result)) throw new Error('无效的服务端 consent 决策');
      setDecision(result); setLocked(false); setNow(Date.now());
    } catch (err) { if (mounted.current && request === generation.current) { setError(governanceFailure(err)); setLocked(true); } }
    finally { inFlight.current = false; if (mounted.current && request === generation.current) setBusy(false); }
  }
  function reviewGrant() {
    if (!decision || !validTuple || !validDuration || selected.length === 0 || busy || locked || inFlight.current) return;
    setAcknowledged(false); setReceipt('');
    setPending({ action: 'grant', intent: { ...tuple, action: 'grant', expected_version: decision.version,
      scope: 'current-session-interaction', purpose: 'passive-team-capture', payload_scope: 'current-user-assistant-only',
      effects: [...selected], expires_at_ms: Date.now() + duration * 60_000 } });
  }
  async function confirm() {
    if (!pending || !decision || busy || locked || inFlight.current || (pending.action === 'grant' && !acknowledged)) return;
    const request = ++generation.current;
    inFlight.current = true; setBusy(true); setError(''); setReceipt('');
    try {
      let result: unknown;
      if (pending.action === 'grant') {
        const intent = pending.intent;
        if (intent.expires_at_ms <= Date.now() || intent.expires_at_ms > Date.now() + 24 * 3600_000) throw new Error('确认的到期时间已失效，请重新读取并确认');
        // Never minted by render, load, refresh or selecting effects: only this explicit confirmation.
        const challenge = await metaPost<unknown>('session-consent/challenge', { ...intent });
        if (!mounted.current || request !== generation.current) return;
        const proof = actionProof(challenge);
        if (intent.expires_at_ms <= Date.now()) throw new Error('授权意图已过期；未提交 grant');
        result = await metaPost<unknown>('session-consent/update', { ...intent, action_proof: proof });
      } else {
        result = await metaPost<unknown>('session-consent/update', { ...pending.tuple, action: 'revoke', expected_version: pending.version, purpose: 'passive-team-capture' });
      }
      if (!mounted.current || request !== generation.current) return;
      const expected = pending.action === 'grant' ? pending.intent.expected_version : pending.version;
      if (!isDecision(result) || result.version !== expected + 1 || result.allowed !== (pending.action === 'grant') ||
        (pending.action === 'grant' && (result.expires_at_ms !== pending.intent.expires_at_ms || result.effects.length !== pending.intent.effects.length || result.effects.some(effect => !pending.intent.effects.includes(effect))))) {
        throw new Error('服务端收据不符合已确认意图；结果未知，请读取核对');
      }
      setDecision(result); setNow(Date.now()); setSelected([]); setMinutes('');
      setReceipt(`服务端已确认本人${pending.action === 'grant' ? '授权' : '撤销'} · v${result.version} · ${result.reason}`);
      setPending(null); setAcknowledged(false);
    } catch (err) {
      if (mounted.current && request === generation.current) { setDecision(null); setPending(null); setAcknowledged(false); setLocked(true); setError(governanceFailure(err)); }
    } finally { inFlight.current = false; if (mounted.current && request === generation.current) setBusy(false); }
  }
  return <section aria-label="本人当前会话显式同意">
    <h2>GOV-CONSENT / PX10 · 本人会话授权（默认 OFF）</h2>
    <p>当前登录用户：{actorId}。只授权明确指定的 team + agent + session 内当前用户与当前助手的交互（current-user-assistant-only），不读取或自动转存个人历史、个人记忆或其他会话。没有当前会话选择器，请明确输入真实会话 ID；不推断、不跨会话授权。</p>
    <p>团队 / Agent Opt-in 仍是独立的必要门槛。会话授权不是发布批准：采集候选仍须独立的他人审核，禁止自审；原有审核规则不变。服务身份或 admin 身份不能代替本人同意。</p>
    <fieldset disabled={busy || pending !== null}><legend>明确的会话元组（不是权限凭据）</legend>
      <label>Team ID<input name="consent-team" maxLength={256} value={teamId} onChange={e => { reset(); setTeamId(e.target.value); }} /></label>
      <label>Agent ID<input name="consent-agent" maxLength={256} value={agentId} onChange={e => { reset(); setAgentId(e.target.value); }} /></label>
      <label>Session ID<input name="consent-session" maxLength={256} value={sessionId} onChange={e => { reset(); setSessionId(e.target.value); }} /></label>
    </fieldset>
    <button disabled={!validTuple || busy || pending !== null} onClick={() => void refresh()}>读取本人会话决策</button>
    {busy && <p role="status">正在请求真实 BFF / Core；不会自动重试…</p>}
    {error && <p role="alert">{error}</p>}{locked && <p role="alert">状态未知，写入已锁定。请明确读取服务端决策，再重新确认；不自动重放、不自动生成新 challenge。</p>}{receipt && <p role="status">{receipt}</p>}
    <p>当前元组：{teamId || '未选择'} / {agentId || '未选择'} / {sessionId || '未选择'}</p>
    {decision ? <section aria-label="服务端会话决策"><p>当前决策：<strong>{active ? 'ON（服务端已授权）' : 'OFF（未获有效授权）'}</strong> · {decision.reason}{decision.allowed && !active ? ' · 本地时钟显示已到期，请读取核对' : ''} · CAS v{decision.version}</p><p>服务端 effects：{decision.effects.join(', ') || '无'} · 到期：{expiryLabel(decision.expires_at_ms)}</p></section> : <p>OFF / 未核实；读取成功前不能授权。页面加载不会生成 challenge。</p>}
    <fieldset disabled={!decision || busy || locked || pending !== null}><legend>逐项选择本次 effects（均默认不选）</legend>
      {effects.map(effect => <label key={effect}><input type="checkbox" name={`consent-${effect}`} checked={selected.includes(effect)} onChange={e => setSelected(current => e.target.checked ? [...current, effect] : current.filter(value => value !== effect))} />{effectLabels[effect]}</label>)}
      <label>有效期（分钟，1–1440，最长 24 小时）<input name="consent-minutes" type="number" min={1} max={1440} step={1} value={minutes} onChange={e => setMinutes(e.target.value)} /></label>
      <button disabled={selected.length === 0 || !validDuration} onClick={reviewGrant}>核对本次授权</button>
    </fieldset>
    <button disabled={!decision || decision.version === 0 || busy || locked || pending !== null} onClick={() => { if (decision) { setPending({ action: 'revoke', tuple: { ...tuple }, version: decision.version }); setAcknowledged(false); } }}>撤销本人此会话授权</button>
    <p>本人撤销不依赖当前团队成员角色；成员移除后如正常登录会话仍有效，可明确输入原元组读取并撤销。此入口不扩展登录权限，也不代表删除已合法发布的历史内容。</p>
    {pending && <section role="dialog" aria-labelledby="session-consent-confirm-title"><h3 id="session-consent-confirm-title">确认本人{pending.action === 'grant' ? '本次会话授权' : '撤销'}</h3>
      <p>Team {teamId} · Agent {agentId} · Session {sessionId} · 本人 {actorId} · CAS v{pending.action === 'grant' ? pending.intent.expected_version : pending.version}</p>
      {pending.action === 'grant' ? <><p>范围 current-session-interaction / current-user-assistant-only；目的 passive-team-capture。Effects：{pending.intent.effects.join(', ')}。精确到期时间：{expiryLabel(pending.intent.expires_at_ms)}（最长 24 小时）。</p><label><input name="consent-acknowledge" type="checkbox" checked={acknowledged} disabled={busy} onChange={e => setAcknowledged(e.target.checked)} />我明确同意以上 effects、此会话范围与到期时间；不包含个人历史转存，采集与审核发布分离。</label></> : <p>仅撤销本人此元组，使用当前权威版本，不需要也不会生成 grant challenge。</p>}
      <button disabled={busy || locked || (pending.action === 'grant' && !acknowledged)} onClick={() => void confirm()}>{pending.action === 'grant' ? '明确同意并授权' : '确认撤销本人授权'}</button>
      <button disabled={busy} onClick={() => { setPending(null); setAcknowledged(false); }}>取消</button>
    </section>}
  </section>;
}
