import { metaPost } from './base';
import type { AssetType, PaginatedResult, TeamMember } from './types';

export type GovernanceStatus = 'active' | 'draft' | 'candidate' | 'in_review' | 'approved' | 'published' | 'rejected' | 'deprecated' | 'offline' | 'archived';
export interface GovernanceAsset {
  asset_id: string; team_id: string; name: string; asset_type: AssetType;
  owner_user_id: string; status: GovernanceStatus; version: number;
  source_ref?: string; content_ref?: string; description?: string; metadata_json?: string;
}
export interface AssetVersion {
  version: number; snapshot_json: string; action: string; actor_id: string; created_at: string;
}
export interface AssetRevision {
  revision_id: string; asset_id: string; base_version: number; snapshot_json: string;
  status: 'candidate' | 'approved' | 'rejected'; submitter_id: string; created_at: string;
  reviewed_by?: string | null; note?: string | null; reviewed_at?: string | null;
}
// The BFF derives the actor from its HttpOnly session. No user key, actor, role,
// admin credential or client-side authorization decision is sent as authority.
export const governanceApi = {
  list: (teamId: string, offset = 0) => metaPost<PaginatedResult<GovernanceAsset>>('asset/list', { team_id: teamId, limit: 30, offset }),
  membership: async (teamId: string, userId: string) => {
    const member = await metaPost<TeamMember | null>('team-member/get', { team_id: teamId, user_id: userId });
    return { items: member ? [member] : [] };
  },
  submit: (asset: GovernanceAsset) => metaPost<GovernanceAsset>('asset/submit', { asset_id: asset.asset_id, expected_version: asset.version }),
  review: (asset: GovernanceAsset, action: 'approve' | 'reject', note: string) => metaPost<GovernanceAsset>('asset/review', { asset_id: asset.asset_id, expected_version: asset.version, action, note }),
  offline: (asset: GovernanceAsset, reason: string) => metaPost<GovernanceAsset>('asset/offline', { asset_id: asset.asset_id, expected_version: asset.version, reason }),
  versions: (assetId: string) => metaPost<AssetVersion[]>('asset/versions', { asset_id: assetId }),
  revisions: (assetId: string) => metaPost<AssetRevision[]>('asset/revision/list', { asset_id: assetId }),
  submitRevision: (asset: GovernanceAsset, patch: { name: string; description: string }) => metaPost<AssetRevision>('asset/revision/submit', { asset_id: asset.asset_id, expected_version: asset.version, patch }),
  reviewRevision: (asset: GovernanceAsset, revisionId: string, action: 'approve' | 'reject', note: string) => metaPost<{ revision: AssetRevision; asset: GovernanceAsset }>('asset/revision/review', { revision_id: revisionId, expected_version: asset.version, action, note }),
};
