import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GovernancePage } from '../src/pages/GovernancePage';
import { captureAuthorizationScope, invalidateAuthorization, resetAuthorizationSession } from '../src/lib/authorization-scope';
const api = vi.hoisted(() => ({ list: vi.fn(), membership: vi.fn(), versions: vi.fn() }));
vi.mock('@/lib/api/governance', () => ({ governanceApi: api }));
vi.mock('@/services', () => ({ useTeams: () => ({ activeTeam: { team_id: 'team-a' } }) }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ auth: { user_id: 'user-a' } }) }));
vi.mock('@/components/OidcEntry', () => ({ OidcEntry: () => null }));
vi.mock('../src/pages/GovernancePage/WorkerCandidates', () => ({ WorkerCandidates: () => null }));
vi.mock('../src/pages/GovernancePage/CapturePolicy', () => ({ CapturePolicy: () => null }));
vi.mock('../src/pages/GovernancePage/SessionConsent', () => ({ SessionConsent: () => null }));
vi.mock('../src/pages/GovernancePage/AssetRevisions', () => ({ AssetRevisions: () => null }));
const asset = (id: string) => ({ asset_id: id, team_id: 'team-a', name: `private-${id}`, asset_type: 'llm_wiki', owner_user_id: 'user-a', status: 'draft', version: 1 });
const roots: Root[] = [];
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks(); api.list.mockResolvedValue({ items: [asset('wiki-a'), asset('wiki-b')], total: 2 });
  api.membership.mockResolvedValue({ items: [{ team_id: 'team-a', user_id: 'user-a', status: 'active', role: 'admin' }] });
});
afterEach(() => { for (const root of roots.splice(0)) act(() => root.unmount()); document.body.replaceChildren(); resetAuthorizationSession(); });
async function mount() { const div = document.createElement('div'); document.body.append(div); const root = createRoot(div); roots.push(root); await act(async () => root.render(<GovernancePage />)); return div; }
describe('governance history authorization lifetime', () => {
  it('asset denial clears only that asset and blocks late history resurrection', async () => {
    let resolve!: (v: any) => void; api.versions.mockReturnValue(new Promise(r => { resolve = r; }));
    const div = await mount();
    act(() => { [...div.querySelectorAll('button')].find(b => b.textContent === '版本与来源')!.click(); });
    act(() => { invalidateAuthorization({ code: 403 }, captureAuthorizationScope({ teamId: 'team-a', assetId: 'wiki-a', userId: 'user-a' })); });
    await act(async () => { resolve([{ version: 1, action: 'secret-history', actor_id: 'user-a', created_at: '', snapshot_json: '{}' }]); });
    expect(div.textContent).not.toContain('private-wiki-a'); expect(div.textContent).toContain('private-wiki-b'); expect(div.textContent).not.toContain('secret-history');
  });
  it('history 403 purges sensitive rows while history 409 does not purge the asset', async () => {
    api.versions.mockRejectedValueOnce(Object.assign(new Error('ASSET_VERSION_CONFLICT'), { status: 409 }));
    const div = await mount();
    await act(async () => { [...div.querySelectorAll('button')].find(b => b.textContent === '版本与来源')!.click(); });
    expect(div.textContent).toContain('private-wiki-a');
    api.versions.mockRejectedValueOnce(Object.assign(new Error('FORBIDDEN'), { status: 403 }));
    await act(async () => { [...div.querySelectorAll('button')].find(b => b.textContent === '版本与来源')!.click(); });
    expect(div.textContent).not.toContain('private-wiki-a'); expect(div.textContent).toContain('private-wiki-b');
  });
});
