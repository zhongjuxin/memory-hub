import { useEffect, useRef, useState } from 'react';
import { captureEnabled, effectiveAgentCapture, capturePolicyApi } from '@/lib/api/capture-policy';
import { governanceApi } from '@/lib/api/governance';
import { governanceFailure } from '@/lib/governance-policy';
import type { Agent, Team, TeamMember } from '@/lib/api/types';

export function CapturePolicy({ teamId, actorId }: { teamId: string; actorId: string }) {
  const [team, setTeam] = useState<Team | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [member, setMember] = useState<TeamMember | null>(null);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const [pending, setPending] = useState<{ id: string; kind: 'team' | 'agent'; enabled: boolean } | null>(null);
  const mounted = useRef(true);
  const generation = useRef(0);
  const mutation = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  async function refresh(page = offset) {
    const request = ++generation.current;
    setBusy(true); setTeam(null); setAgents([]); setMember(null); setPending(null); setError('');
    try {
      const [entity, list, members] = await Promise.all([capturePolicyApi.team(teamId), capturePolicyApi.agents(teamId, page), governanceApi.membership(teamId, actorId)]);
      if (!mounted.current || request !== generation.current) return;
      if (entity.team_id !== teamId) throw new Error('team mismatch');
      setTeam(entity); setAgents(list.items.filter((agent) => agent.team_id === teamId)); setTotal(list.total); setOffset(page); setLocked(false);
      setMember(members.items.find((entry) => entry.user_id === actorId && entry.team_id === teamId && entry.status === 'active') ?? null);
    } catch (err) { if (mounted.current && request === generation.current) { setError(governanceFailure(err)); setLocked(true); } }
    finally { if (mounted.current && request === generation.current) setBusy(false); }
  }
  useEffect(() => { void refresh(0); }, [teamId, actorId]);
  const admin = member?.role === 'admin' && member.status === 'active';
  async function confirm() {
    if (!pending || !admin || busy || locked || mutation.current) return;
    mutation.current = true; setBusy(true); setReceipt(''); setError('');
    try {
      const result = pending.kind === 'team' ? await capturePolicyApi.setTeam(pending.id, pending.enabled) : await capturePolicyApi.setAgent(pending.id, pending.enabled);
      if (!mounted.current) return;
      setReceipt(`服务端已确认 ${pending.kind} ${pending.id}：${captureEnabled(result.metadata_json) ? '已 opt-in（仍须审核）' : '关闭'}`);
      await refresh();
    } catch (err) { if (mounted.current) { setError(governanceFailure(err)); setLocked(true); setPending(null); } }
    finally { mutation.current = false; if (mounted.current) setBusy(false); }
  }
  return <section aria-label="团队交互采集授权"><h2>团队交互 Opt-in（默认关闭）</h2>
    <p>仅限明确获准的团队交互；不读取个人客户端历史、个人记忆，不授权个人→团队迁移。启用不等于直接共享：新内容必须进入候选并由他人审核。Team/Agent 条件及最终采集权限以服务端为准。</p>
    <button disabled={busy} onClick={() => void refresh()}>刷新权威设置</button>{busy && <p role="status">正在读取服务端设置…</p>}{error && <p role="alert">{error}</p>}{locked && <p role="alert">设置状态未核实，请刷新；不自动重试。</p>}{receipt && <p role="status">{receipt}</p>}
    {team && <p>团队 {team.name}：<strong>{captureEnabled(team.metadata_json) ? '已 opt-in，review required' : '关闭'}</strong><button disabled={!admin || busy || locked} onClick={() => setPending({ kind: 'team', id: teamId, enabled: !captureEnabled(team.metadata_json) })}>{captureEnabled(team.metadata_json) ? '关闭团队采集' : '申请启用团队采集'}</button></p>}
    {!admin && <p>仅当前活跃 team admin 可更改，实例管理身份不能替代成员授权。</p>}
    <table><caption>当前团队可见的活跃 Agent</caption><thead><tr><th>Agent</th><th>权威设置</th><th>操作</th></tr></thead><tbody>{agents.map((agent) => { const effective = effectiveAgentCapture(agent.metadata_json, team?.metadata_json); return <tr key={agent.agent_id}><td>{agent.name}<small>{agent.agent_id}</small></td><td>{effective.enabled ? '已 opt-in，review required' : '关闭'}<small>{effective.inherited ? '继承团队权威设置' : 'Agent 显式覆盖（含关闭）'}</small></td><td><button disabled={!admin || busy || locked} onClick={() => setPending({ kind: 'agent', id: agent.agent_id, enabled: !effective.enabled })}>{effective.enabled ? '明确关闭 Agent 采集' : '明确启用 Agent 采集'}</button></td></tr>; })}</tbody></table>
    <nav aria-label="Agent 设置分页"><button disabled={busy || offset === 0} onClick={() => void refresh(Math.max(0, offset - 30))}>上一页</button><span>偏移 {offset}</span><button disabled={busy || offset + 30 >= total} onClick={() => void refresh(offset + 30)}>下一页</button></nav>
    {pending && <section role="dialog" aria-labelledby="capture-confirm-title"><h3 id="capture-confirm-title">确认{pending.enabled ? '启用' : '关闭'} {pending.kind} {pending.id}</h3><p>授权范围仅 team_interactions，强制 review_required；不涉及个人历史/记忆。失败或未知不重放。</p><button disabled={!admin || busy || locked} onClick={() => void confirm()}>确认{pending.enabled ? '启用' : '关闭'}</button><button disabled={busy} onClick={() => setPending(null)}>取消</button></section>}
  </section>;
}
