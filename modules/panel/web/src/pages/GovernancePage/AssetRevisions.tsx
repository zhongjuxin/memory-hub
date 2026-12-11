import { useEffect, useRef, useState } from 'react';
import { governanceApi, type AssetRevision, type GovernanceAsset } from '@/lib/api/governance';
import type { TeamMember } from '@/lib/api/types';
import { governanceFailure } from '@/lib/governance-policy';

export function AssetRevisions({ asset, member, actorId, onCommitted }: { asset: GovernanceAsset; member: TeamMember | null; actorId: string; onCommitted: () => void }) {
  const [rows, setRows] = useState<AssetRevision[]>([]);
  const [name, setName] = useState(asset.name);
  const [description, setDescription] = useState(asset.description ?? '');
  const [note, setNote] = useState('');
  const [pending, setPending] = useState<{ action: 'submit' | 'approve' | 'reject'; row?: AssetRevision } | null>(null);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const mounted = useRef(true);
  const generation = useRef(0);
  const mutation = useRef(false);
  const active = member?.status === 'active' && member.user_id === actorId && member.team_id === asset.team_id;
  const canSubmit = !!active && actorId === asset.owner_user_id && ['approved', 'active'].includes(asset.status);
  const canReview = (row: AssetRevision) => !!active && ['reviewer', 'admin'].includes(member!.role) && row.submitter_id !== actorId && row.asset_id === asset.asset_id && row.status === 'candidate' && row.base_version === asset.version;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  async function refresh() {
    const request = ++generation.current;
    setBusy(true); setRows([]); setPending(null); setError('');
    try { const result = await governanceApi.revisions(asset.asset_id); if (mounted.current && request === generation.current) { setRows(result.filter((row) => row.asset_id === asset.asset_id)); setLocked(false); } }
    catch (err) { if (mounted.current && request === generation.current) { setError(governanceFailure(err)); setLocked(true); } }
    finally { if (mounted.current && request === generation.current) setBusy(false); }
  }
  useEffect(() => { void refresh(); }, [asset.asset_id, asset.version]);
  async function confirm() {
    if (!pending || busy || locked || mutation.current || (pending.action === 'submit' ? !canSubmit : !pending.row || !canReview(pending.row))) return;
    mutation.current = true; setBusy(true); setError(''); setReceipt('');
    try {
      if (pending.action === 'submit') {
        const row = await governanceApi.submitRevision(asset, { name: name.trim(), description });
        if (!mounted.current) return;
        setReceipt(`修改候选 ${row.revision_id} 已提交（${row.status}）；既有发布 v${asset.version} 未被覆盖。`);
        await refresh();
      } else {
        const result = await governanceApi.reviewRevision(asset, pending.row!.revision_id, pending.action, note.trim());
        if (!mounted.current) return;
        setReceipt(`服务端已确认 ${result.revision.status} · 当前资产 v${result.asset.version}`);
        await refresh();
        onCommitted();
      }
    } catch (err) { if (mounted.current) { setError(governanceFailure(err)); setLocked(true); setPending(null); } }
    finally { mutation.current = false; if (mounted.current) setBusy(false); }
  }
  return <section aria-label="已发布资产修改候选"><h2>{asset.name} · 发布后修改候选</h2><p>当前发布 v{asset.version} 在独立审核通过前保持不变。本页只提交名称/描述修改，不开放任意 content_ref 或保留字段输入。</p>
    <button disabled={busy} onClick={() => void refresh()}>刷新修改候选</button>{error && <p role="alert">{error}</p>}{locked && <p role="alert">请先刷新完整资产状态后再确认；不自动重试。</p>}{receipt && <p role="status">{receipt}</p>}
    {canSubmit && <fieldset disabled={busy || locked}><legend>提交发布后修改</legend><label>新名称<input value={name} maxLength={300} onChange={(event) => setName(event.target.value)} /></label><label>新描述<textarea value={description} maxLength={10000} onChange={(event) => setDescription(event.target.value)} /></label><button disabled={!name.trim() || (name.trim() === asset.name && description === (asset.description ?? ''))} onClick={() => setPending({ action: 'submit' })}>提交修改候选</button></fieldset>}
    {!busy && rows.length === 0 && <p>服务端未返回可见修改候选。</p>}
    {rows.map((row) => <section key={row.revision_id}><h3>{row.revision_id} · {row.status} · base v{row.base_version}</h3><p>提交者 {row.submitter_id} · {row.created_at}；审核 {row.reviewed_by || '—'} · {row.reviewed_at || '—'} · {row.note || ''}</p><details><summary>授权候选快照</summary><pre>{row.snapshot_json}</pre></details>{row.submitter_id === actorId && row.status === 'candidate' && <p>禁止审核自己的修改。</p>}{row.base_version !== asset.version && row.status === 'candidate' && <p>基线版本已变化，请重新提交；不会覆盖新版。</p>}{canReview(row) && <><button disabled={busy || locked} onClick={() => { setNote(''); setPending({ action: 'approve', row }); }}>批准修改</button><button disabled={busy || locked} onClick={() => { setNote(''); setPending({ action: 'reject', row }); }}>拒绝修改</button></>}</section>)}
    {pending && <section role="dialog" aria-labelledby="revision-confirm-title"><h3 id="revision-confirm-title">确认{pending.action === 'submit' ? '提交修改' : pending.action === 'approve' ? '批准修改' : '拒绝修改'}</h3><p>{asset.asset_id} · 当前资产预期版本 v{asset.version}；候选 {pending.row?.revision_id || '新建'}</p>{pending.action !== 'submit' && <label>审核说明（拒绝必填）<textarea maxLength={2000} value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} /></label>}<button disabled={busy || locked || (pending.action === 'reject' && !note.trim())} onClick={() => void confirm()}>确认</button><button disabled={busy} onClick={() => setPending(null)}>取消</button></section>}
  </section>;
}
