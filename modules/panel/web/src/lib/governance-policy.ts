import type { GovernanceAsset } from './api/governance';
import type { TeamMember } from './api/types';

/** UI affordances only. Every operation is independently authorized by the BFF/Core. */
export function governanceActions(asset: GovernanceAsset, member: TeamMember | null, actorId: string, teamId: string) {
  const active = member?.status === 'active' && member.user_id === actorId && member.team_id === teamId && asset.team_id === teamId;
  const owner = asset.owner_user_id === actorId;
  return {
    submit: !!active && owner && ['draft', 'rejected'].includes(asset.status),
    review: !!active && !owner && ['admin', 'reviewer'].includes(member!.role) && asset.status === 'candidate',
    offline: !!active && member!.role === 'admin' && !['deprecated', 'offline', 'archived'].includes(asset.status),
  };
}

export function governanceFailure(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/version_conflict|409/i.test(text)) return `版本冲突：请刷新列表与历史、重新确认；不会覆盖或自动重试。${text}`;
  if (/403|permission_denied|removed|epoch|denied/i.test(text)) return `权限或成员状态已变化；操作未获授权，请刷新。${text}`;
  if (/404|501|NOT_IN_SCOPE/i.test(text)) return `治理 BFF 接口当前不可用；不会回退旧接口或本地模拟。${text}`;
  return `请求失败或结果未知，请刷新核对服务端状态；不会自动重放。${text}`;
}

export function versionSource(snapshotJson: string): string {
  try {
    const snapshot = JSON.parse(snapshotJson);
    return JSON.stringify({ source_ref: snapshot.source_ref ?? null, content_ref: snapshot.content_ref ?? null, metadata_json: snapshot.metadata_json ?? null }, null, 2);
  } catch { return '历史快照不可解析；保留原始历史，不推断来源。'; }
}
