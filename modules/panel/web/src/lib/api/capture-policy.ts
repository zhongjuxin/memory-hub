import { metaPost } from './base';
import type { Agent, PaginatedResult, Team } from './types';

export function captureEnabled(metadataJson: string | undefined): boolean {
  try {
    const policy = JSON.parse(metadataJson || '{}').team_interaction_capture;
    return policy?.enabled === true && policy.scope === 'team_interactions' && policy.review_required === true;
  } catch { return false; }
}
export function effectiveAgentCapture(agentMetadata: string | undefined, teamMetadata: string | undefined): { enabled: boolean; inherited: boolean } {
  try {
    const agent = JSON.parse(agentMetadata || '{}');
    if (Object.prototype.hasOwnProperty.call(agent, 'team_interaction_capture')) return { enabled: captureEnabled(agentMetadata), inherited: false };
    return { enabled: captureEnabled(teamMetadata), inherited: true };
  } catch { return { enabled: false, inherited: false }; }
}
export const capturePolicyApi = {
  team: (teamId: string) => metaPost<Team>('team/get', { team_id: teamId }),
  agents: (teamId: string, offset = 0) => metaPost<PaginatedResult<Agent>>('agent/list', { team_id: teamId, status: 'active', limit: 30, offset }),
  setTeam: (teamId: string, enabled: boolean) => metaPost<Team>('team/capture-policy/set', { team_id: teamId, enabled }),
  setAgent: (agentId: string, enabled: boolean) => metaPost<Agent>('agent/capture-policy/set', { agent_id: agentId, enabled }),
};
