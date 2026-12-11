import { ApiError, request, unwrapEnvelope } from './base';
import { getPanelSession } from '../panelSession';
import type { MetaEnvelope } from './types';

export interface WorkerCandidate {
  id: string; version: number; state: 'candidate' | 'approved' | 'rejected' | 'publishing' | 'quarantined';
  team_id: string; agent_id: string; actor_id: string; task_id: string; task_type: string;
  source: 'team-interaction'; created_at: string; updated_at: string; staged_count: number;
}
export interface WorkerSummary { kind: string; label: string; bytes: number }
async function post<T>(action: 'list' | 'get' | 'review', body: Record<string, unknown>): Promise<T> {
  const session = getPanelSession();
  if (!session) throw new ApiError(401, 'Unauthorized', 'no active panel session');
  const envelope = await request<MetaEnvelope<T>>('POST', `/api/v1/worker/candidate/${action}`, body, { 'X-Tdai-Service-Id': session.instanceId });
  return unwrapEnvelope(envelope, 'empty worker candidate response');
}
export const workerCandidatesApi = {
  list: (teamId: string, offset = 0) => post<{ items: WorkerCandidate[]; total: number }>('list', { team_id: teamId, limit: 20, offset }),
  get: (teamId: string, candidateId: string) => post<{ item: WorkerCandidate; summary: WorkerSummary[] }>('get', { team_id: teamId, candidate_id: candidateId }),
  review: (teamId: string, item: WorkerCandidate, decision: 'approve' | 'reject') => post<{ item: WorkerCandidate; duplicate: boolean }>('review', { team_id: teamId, candidate_id: item.id, decision, expected_version: item.version }),
};
