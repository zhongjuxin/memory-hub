import { useEffect, useRef, useState } from 'react';
import { useTeams } from '@/services';
import { useAuthStore } from '@/stores/auth';
import { getPanelSession } from '@/lib/panelSession';
import { authorizationScopeCurrent, captureAuthorizationScope, invalidateAuthorization, subscribeAuthorizationInvalidation } from '@/lib/authorization-scope';
import { useAuthorizationRevalidation } from '@/lib/useAuthorizationRevalidation';
import { metaPost } from '@/lib/api/base';
import { governanceApi, type AssetVersion, type GovernanceAsset } from '@/lib/api/governance';
import type { TeamMember } from '@/lib/api/types';
import { governanceActions, governanceFailure, versionSource } from '@/lib/governance-policy';
import { OidcEntry } from '@/components/OidcEntry';
import { WorkerCandidates } from './WorkerCandidates';
import { CapturePolicy } from './CapturePolicy';
import { SessionConsent } from './SessionConsent';
import { AssetRevisions } from './AssetRevisions';
import './governance.css';

type Action = 'submit' | 'approve' | 'reject' | 'offline';

export function GovernancePage() {
  const { activeTeam } = useTeams();
  const { auth } = useAuthStore();
  const instanceId = getPanelSession()?.instanceId ?? '';
  const [tab, setTab] = useState<'assets' | 'worker' | 'capture' | 'session'>('assets');
  return <section className="f2-governance">
    <h1>F2 资产治理</h1>
    <p>候选提交 → 他人审核 → 发布 / 拒绝 → 逻辑下线。原有 Wiki、Code、Skill、Memory 页面继续保留。</p>
    <OidcEntry instanceId={instanceId} intent="bind" />
    <nav aria-label="治理功能"><button aria-pressed={tab === 'assets'} onClick={() => setTab('assets')}>资产治理</button><button aria-pressed={tab === 'worker'} onClick={() => setTab('worker')}>Worker 候选</button><button aria-pressed={tab === 'capture'} onClick={() => setTab('capture')}>团队交互 Opt-in</button><button aria-pressed={tab === 'session'} onClick={() => setTab('session')}>本人会话同意 / 撤销</button></nav>
    {tab === 'session' ? (auth ? <SessionConsent key={`${instanceId}:${activeTeam?.team_id ?? ''}:${auth.user_id}`} initialTeamId={activeTeam?.team_id} actorId={auth.user_id} /> : <p role="status">请先登录以管理本人授权。</p>) : activeTeam && auth ? <div key={`${instanceId}:${activeTeam.team_id}:${auth.user_id}`}>
      {tab === 'assets' && <GovernanceWorkspace teamId={activeTeam.team_id} actorId={auth.user_id} />}
      {tab === 'worker' && <WorkerCandidates teamId={activeTeam.team_id} actorId={auth.user_id} />}
      {tab === 'capture' && <CapturePolicy teamId={activeTeam.team_id} actorId={auth.user_id} />}
    </div> : <p role="status">请先选择已加入的团队。</p>}
  </section>;
}

function GovernanceWorkspace({ teamId, actorId }: { teamId: string; actorId: string }) {
  const [assets, setAssets] = useState<GovernanceAsset[]>([]);
  const [membership, setMembership] = useState<TeamMember | null>(null);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [pending, setPending] = useState<{ asset: GovernanceAsset; action: Action } | null>(null);
  const [note, setNote] = useState('');
  const [history, setHistory] = useState<{ asset: GovernanceAsset; rows: AssetVersion[] } | null>(null);
  const [revisionAsset, setRevisionAsset] = useState<GovernanceAsset | null>(null);
  const [historyError, setHistoryError] = useState('');
  const [historyBusy, setHistoryBusy] = useState(false);
  const generation = useRef(0);
  const historyGeneration = useRef(0);
  const historyTarget = useRef('');
  const access = captureAuthorizationScope({ teamId, userId: actorId });
  const historyAccess = captureAuthorizationScope({ teamId, userId: actorId, assetId: history?.asset.asset_id ?? '' });
  useAuthorizationRevalidation(historyAccess, !!history, () => metaPost('asset/get', { team_id: teamId, asset_id: history!.asset.asset_id }));
  const mounted = useRef(true);
  // Synchronous latch prevents double mutation before React has rendered disabled controls.
  const mutation = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; historyGeneration.current++; }; }, []);

  useEffect(() => subscribeAuthorizationInvalidation(access, denied => {
    generation.current++;
    const assetId = denied?.assetId;
    if (!assetId || historyTarget.current === assetId) {
      historyGeneration.current++; historyTarget.current = ''; setHistory(null); setHistoryError(''); setHistoryBusy(false);
    }
    setAssets(rows => assetId ? rows.filter(row => row.asset_id !== assetId) : []);
    setPending(value => !assetId || value?.asset.asset_id === assetId ? null : value);
    setRevisionAsset(value => !assetId || value?.asset_id === assetId ? null : value);
    setReceipt(''); setNote(''); setBusy(false); setUncertain(true);
    if (!assetId) { setMembership(null); setTotal(0); }
  }), [teamId, actorId, access.instanceId, access.session]);

  async function refresh(pageOffset = offset) {
    const request = ++generation.current;
    const requestAccess = captureAuthorizationScope({ teamId, userId: actorId });
    historyGeneration.current++; historyTarget.current = '';
    setBusy(true); setError(''); setPending(null); setHistory(null); setRevisionAsset(null); setHistoryError(''); setHistoryBusy(false);
    setMembership(null); setAssets([]);
    try {
      const [page, members] = await Promise.all([governanceApi.list(teamId, pageOffset), governanceApi.membership(teamId, actorId)]);
      if (!mounted.current || request !== generation.current || !authorizationScopeCurrent(requestAccess)) return;
      setAssets(page.items.filter((asset) => asset.team_id === teamId)); setTotal(page.total); setOffset(pageOffset);
      setMembership(members.items.find((member) => member.user_id === actorId && member.team_id === teamId && member.status === 'active') ?? null);
      setUncertain(false);
    } catch (err) {
      if (invalidateAuthorization(err, requestAccess)) return;
      if (mounted.current && request === generation.current) { setError(governanceFailure(err)); setUncertain(true); }
    } finally { if (mounted.current && request === generation.current) setBusy(false); }
  }
  useEffect(() => { void refresh(0); }, [teamId, actorId]);

  async function showHistory(asset: GovernanceAsset) {
    const request = ++historyGeneration.current;
    historyTarget.current = asset.asset_id;
    const requestAccess = captureAuthorizationScope({ teamId, userId: actorId, assetId: asset.asset_id });
    setHistory(null); setHistoryError(''); setHistoryBusy(true);
    try {
      const rows = await governanceApi.versions(asset.asset_id);
      if (mounted.current && request === historyGeneration.current && authorizationScopeCurrent(requestAccess)) setHistory({ asset, rows });
    } catch (err) {
      if (!invalidateAuthorization(err, requestAccess) && mounted.current && request === historyGeneration.current) setHistoryError(governanceFailure(err));
    }
    finally { if (mounted.current && request === historyGeneration.current) setHistoryBusy(false); }
  }

  async function confirm() {
    if (!pending || mutation.current || busy || uncertain) return;
    const { asset, action } = pending;
    const request = generation.current;
    const requestAccess = captureAuthorizationScope({ teamId, userId: actorId, assetId: asset.asset_id });
    const allowed = governanceActions(asset, membership, actorId, teamId);
    if (!(action === 'submit' ? allowed.submit : action === 'offline' ? allowed.offline : allowed.review)) return;
    mutation.current = true; setBusy(true); setReceipt(''); setError('');
    try {
      const updated = action === 'submit' ? await governanceApi.submit(asset) : action === 'offline' ? await governanceApi.offline(asset, note.trim()) : await governanceApi.review(asset, action, note.trim());
      if (!mounted.current || request !== generation.current || !authorizationScopeCurrent(requestAccess)) return;
      setReceipt(`服务端已确认：${updated.asset_id} · ${updated.status} · v${updated.version}`);
      await refresh();
    } catch (err) {
      if (invalidateAuthorization(err, requestAccess)) return;
      if (mounted.current && request === generation.current && authorizationScopeCurrent(requestAccess)) { setError(governanceFailure(err)); setUncertain(true); setPending(null); }
    } finally { mutation.current = false; if (mounted.current) setBusy(false); }
  }

  function choose(asset: GovernanceAsset, action: Action) { setPending({ asset, action }); setNote(''); setReceipt(''); }
  const labels: Record<Action, string> = { submit: '提交候选', approve: '批准发布', reject: '拒绝', offline: '逻辑下线' };
  return <>
    <div className="f2-governance-toolbar"><strong>团队 {teamId}</strong><span>当前成员角色：{membership?.role ?? '未验证 / 无活跃成员身份'}</span><button disabled={busy} onClick={() => void refresh()}>刷新服务端状态</button></div>
    <p>仅活跃团队 reviewer/admin 可审核他人候选；只有团队 admin 可下线。全局管理身份不授予团队数据权限，显式 deny 仍由服务端优先执行。</p>
    {busy && <p role="status">正在请求真实 BFF…</p>}
    {error && <p role="alert" className="f2-governance-error">{error}</p>}
    {receipt && <p role="status">{receipt}</p>}
    {uncertain && <p role="alert">状态未重新核实，写操作已锁定。请刷新后重新选择并确认；不会自动重试。</p>}
    {!busy && !error && assets.length === 0 && <p>本页无可见资产。请在原有资产页面创建草稿，或切换列表页；不会制造示例业务数据。</p>}
    <div className="f2-governance-table-wrap"><table><caption>服务端授权过滤后的资产 · 共 {total} 条</caption><thead><tr><th>资产</th><th>状态 / 版本</th><th>所有者 / 来源</th><th>治理操作</th></tr></thead><tbody>
      {assets.map((asset) => {
        const allowed = governanceActions(asset, membership, actorId, teamId);
        return <tr key={asset.asset_id}><td>{asset.name}<small>{asset.asset_type} · {asset.asset_id}</small></td><td>{asset.status}<small>v{asset.version}</small></td><td>{asset.owner_user_id}<small>{asset.source_ref || '未提供来源引用'}</small></td><td>
          <button disabled={busy || historyBusy} onClick={() => void showHistory(asset)}>版本与来源</button>
          {membership && (asset.owner_user_id === actorId || ['admin', 'reviewer'].includes(membership.role)) && <button disabled={busy || uncertain} onClick={() => { setPending(null); setRevisionAsset(asset); }}>修改候选 / 审核</button>}
          {allowed.submit && <button disabled={busy || uncertain} onClick={() => choose(asset, 'submit')}>提交候选</button>}
          {allowed.review && <><button disabled={busy || uncertain} onClick={() => choose(asset, 'approve')}>批准发布</button><button disabled={busy || uncertain} onClick={() => choose(asset, 'reject')}>拒绝</button></>}
          {asset.owner_user_id === actorId && asset.status === 'candidate' && <small>禁止自审</small>}
          {allowed.offline && <button disabled={busy || uncertain} onClick={() => choose(asset, 'offline')}>逻辑下线</button>}
        </td></tr>;
      })}
    </tbody></table></div>
    <nav aria-label="资产分页"><button disabled={busy || offset === 0} onClick={() => void refresh(Math.max(0, offset - 30))}>上一页</button><span>偏移 {offset}</span><button disabled={busy || offset + 30 >= total} onClick={() => void refresh(offset + 30)}>下一页</button></nav>
    {pending && <section role="dialog" aria-modal="false" aria-labelledby="governance-confirm-title" className="f2-governance-confirm">
      <h2 id="governance-confirm-title">确认{labels[pending.action]}</h2>
      <p>{pending.asset.name} · {pending.asset.asset_id} · 预期版本 v{pending.asset.version}</p>
      <p>{pending.action === 'offline' ? '仅逻辑下线，保留历史和审计；不会物理删除。' : '身份与授权由服务端复核；失败或结果未知时不自动重放。'}</p>
      {pending.action !== 'submit' && <label>审核说明 / 下线理由（拒绝、下线必填）<textarea maxLength={2000} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} /></label>}
      <button disabled={busy || uncertain || (['reject', 'offline'].includes(pending.action) && !note.trim())} onClick={() => void confirm()}>确认{labels[pending.action]}</button><button disabled={busy} onClick={() => setPending(null)}>取消</button>
    </section>}
    {revisionAsset && <AssetRevisions key={`${revisionAsset.asset_id}:${revisionAsset.version}`} asset={revisionAsset} member={membership} actorId={actorId} onCommitted={() => void refresh()} />}
    {historyBusy && <p role="status">正在读取服务端授权的历史…</p>}
    {historyError && <p role="alert">{historyError}</p>}
    {history && <section aria-label="版本与来源"><h2>{history.asset.name} · 版本与来源</h2><p>历史逐版本授权，空列表不代表无历史；不会恢复或重新发布旧版本。</p>{history.rows.length === 0 && <p>服务端未返回可见历史。</p>}{history.rows.map((row, index) => <details key={`${row.version}:${row.action}:${index}`}><summary>v{row.version} · {row.action} · {row.actor_id} · {row.created_at}</summary><pre>{versionSource(row.snapshot_json)}</pre><details><summary>服务端授权快照</summary><pre>{row.snapshot_json}</pre></details></details>)}</section>}
  </>;
}
