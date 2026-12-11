import { useEffect, useRef, useState } from 'react';
import { governanceApi } from '@/lib/api/governance';
import { workerCandidatesApi, type WorkerCandidate, type WorkerSummary } from '@/lib/api/worker-candidates';
import type { TeamMember } from '@/lib/api/types';
import { governanceFailure } from '@/lib/governance-policy';

export function WorkerCandidates({ teamId, actorId }: { teamId: string; actorId: string }) {
  const [items, setItems] = useState<WorkerCandidate[]>([]);
  const [member, setMember] = useState<TeamMember | null>(null);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const [details, setDetails] = useState<{ item: WorkerCandidate; summary: WorkerSummary[] } | null>(null);
  const [pending, setPending] = useState<'approve' | 'reject' | null>(null);
  const mounted = useRef(true);
  const generation = useRef(0);
  const mutation = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  async function refresh(page = offset) {
    const request = ++generation.current;
    setBusy(true); setError(''); setItems([]); setMember(null); setDetails(null); setPending(null);
    try {
      const [result, members] = await Promise.all([workerCandidatesApi.list(teamId, page), governanceApi.membership(teamId, actorId)]);
      if (!mounted.current || request !== generation.current) return;
      setItems(result.items.filter((item) => item.team_id === teamId)); setTotal(result.total); setOffset(page); setLocked(false);
      setMember(members.items.find((entry) => entry.user_id === actorId && entry.team_id === teamId && entry.status === 'active') ?? null);
    } catch (err) { if (mounted.current && request === generation.current) { setError(governanceFailure(err)); setLocked(true); } }
    finally { if (mounted.current && request === generation.current) setBusy(false); }
  }
  useEffect(() => { void refresh(0); }, [teamId, actorId]);
  async function inspect(item: WorkerCandidate) {
    const request = ++generation.current;
    setBusy(true); setDetails(null); setPending(null); setError('');
    try {
      const result = await workerCandidatesApi.get(teamId, item.id);
      if (mounted.current && request === generation.current && result.item.team_id === teamId) setDetails(result);
    } catch (err) { if (mounted.current && request === generation.current) { setError(governanceFailure(err)); setLocked(true); } }
    finally { if (mounted.current && request === generation.current) setBusy(false); }
  }
  const canReview = !!details && details.item.team_id === teamId && details.item.state === 'candidate' && details.item.actor_id !== actorId && member?.status === 'active' && ['reviewer', 'admin'].includes(member.role);
  async function review() {
    if (!details || !pending || !canReview || busy || locked || mutation.current) return;
    mutation.current = true; setBusy(true); setError(''); setReceipt('');
    try {
      const result = await workerCandidatesApi.review(teamId, details.item, pending);
      if (!mounted.current) return;
      setReceipt(`服务端收据：${result.item.id} · ${result.item.state} · 候选 v${result.item.version}${result.duplicate ? '（已有收据，未重复执行）' : ''}`);
      await refresh();
    } catch (err) { if (mounted.current) { setError(governanceFailure(err)); setLocked(true); setPending(null); } }
    finally { mutation.current = false; if (mounted.current) setBusy(false); }
  }
  return <section aria-label="Worker 团队交互候选">
    <h2>Worker 团队交互候选</h2><p>仅显示获准团队交互的 staged 候选。不会读取个人历史或个人记忆；审核前不覆盖既有已发布内容。摘要不含正文，不能据此声称已完成全文质量验收。</p>
    <button disabled={busy} onClick={() => void refresh()}>刷新候选与成员权限</button>
    {busy && <p role="status">正在请求候选 BFF…</p>}{error && <p role="alert">{error}</p>}{locked && <p role="alert">操作已锁定，请刷新核实版本/终态/权限，不会重放 UNKNOWN。</p>}{receipt && <p role="status">{receipt}</p>}
    <table><caption>真实候选列表 · 共 {total} 条</caption><thead><tr><th>候选 / 任务</th><th>状态 / 候选版本</th><th>原始主体 / 来源</th><th>操作</th></tr></thead><tbody>{items.map((item) => <tr key={item.id}><td>{item.id}<small>{item.task_id} · {item.task_type} · Agent {item.agent_id}</small></td><td>{item.state} · v{item.version}<small>暂存条目 {item.staged_count}</small></td><td>{item.actor_id}<small>{item.source} · {item.created_at}</small></td><td><button disabled={busy} onClick={() => void inspect(item)}>查看摘要 / 审核</button>{item.actor_id === actorId && <small>禁止自审</small>}</td></tr>)}</tbody></table>
    {!busy && !error && items.length === 0 && <p>无可见 Worker 候选；不会制造本地候选。</p>}
    <nav aria-label="Worker 候选分页"><button disabled={busy || offset === 0} onClick={() => void refresh(Math.max(0, offset - 20))}>上一页</button><span>偏移 {offset}</span><button disabled={busy || offset + 20 >= total} onClick={() => void refresh(offset + 20)}>下一页</button></nav>
    {details && <section><h3>候选 {details.item.id} · v{details.item.version} · {details.item.state}</h3><ul>{details.summary.map((entry, index) => <li key={index}>{entry.kind} · {entry.label} · {entry.bytes} bytes</li>)}</ul>
      {canReview && <><button disabled={busy || locked} onClick={() => setPending('approve')}>批准 staged 发布</button><button disabled={busy || locked} onClick={() => setPending('reject')}>拒绝候选</button></>}
      {!canReview && <p>仅当前活跃 reviewer/team admin 可审核他人 candidate；publishing/quarantined/终态不可重放。</p>}
      {pending && <section role="dialog" aria-labelledby="worker-confirm-title"><h3 id="worker-confirm-title">确认{pending === 'approve' ? '批准' : '拒绝'}候选 v{details.item.version}</h3><p>操作使用候选版本乐观锁，不是资产版本。以服务端实际 staged commit 收据为准；不自动重试。</p><button disabled={busy || locked} onClick={() => void review()}>确认{pending === 'approve' ? '批准' : '拒绝'}</button><button disabled={busy} onClick={() => setPending(null)}>取消</button></section>}
    </section>}
  </section>;
}
