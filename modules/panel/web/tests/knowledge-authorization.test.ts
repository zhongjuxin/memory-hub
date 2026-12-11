import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/lib/error-message', () => ({ formatApiErrorMessage: ({ message }: any) => message }));
import { knowledgeApi } from '../src/lib/api/knowledge-api';
import { onUnauthorized, metaPost } from '../src/lib/api/base';
import { captureAuthorizationScope, resetAuthorizationSession, subscribeAuthorizationInvalidation } from '../src/lib/authorization-scope';
import { clearPanelSession, setPanelSession } from '../src/lib/panelSession';
const stops: Array<() => void> = [];
beforeEach(() => { setPanelSession({ instanceId: 'instance-a', user: { user_id: 'user-a' } as any }); });
afterEach(() => { for (const stop of stops.splice(0)) stop(); resetAuthorizationSession(); clearPanelSession(); vi.unstubAllGlobals(); });
const reply = (status: number, code: number, message: string) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify({ code, message, request_id: 'r', data: null }), json: async () => ({ code, message, data: null }) });
describe('knowledge/meta authorization API boundary', () => {
  it('non-JSON knowledge 401 uses the existing auth unauthorized event', async () => {
    let hits = 0; stops.push(onUnauthorized(() => hits++));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 401, statusText: 'Unauthorized', text: async () => 'expired' })));
    await expect(knowledgeApi.wiki.get('wiki-a')).rejects.toThrow(); expect(hits).toBe(1);
  });
  it('knowledge 403 and explicit masking notify inferred same-scope subscribers; 409 does not', async () => {
    let hits = 0; const makeScope = () => captureAuthorizationScope({ teamId: 'team-a', assetId: 'wiki-a' });
    stops.push(subscribeAuthorizationInvalidation(makeScope(), () => hits++));
    const fetcher = vi.fn().mockResolvedValueOnce(reply(403, 403, 'FORBIDDEN')).mockResolvedValueOnce(reply(409, 409, 'WIKI_VERSION_CONFLICT')).mockResolvedValueOnce(reply(404, 404, 'KNOWLEDGE_NOT_FOUND'));
    vi.stubGlobal('fetch', fetcher);
    await expect(knowledgeApi.wiki.get('wiki-a')).rejects.toThrow(); expect(hits).toBe(1);
    await expect(knowledgeApi.wiki.get('wiki-a')).rejects.toThrow(); expect(hits).toBe(1);
    await expect(knowledgeApi.wiki.get('wiki-a')).rejects.toThrow(); expect(hits).toBe(2);
  });
  it('late 401 from the old session cannot log out the next session', async () => {
    let finish!: (value: any) => void, hits = 0; stops.push(onUnauthorized(() => hits++));
    vi.stubGlobal('fetch', vi.fn(() => new Promise(r => { finish = r; })));
    const pending = knowledgeApi.wiki.get('wiki-a'); resetAuthorizationSession(); setPanelSession({ instanceId: 'instance-b' }); finish(reply(401, 401, 'UNAUTHORIZED'));
    await expect(pending).rejects.toThrow(); expect(hits).toBe(0);
  });
  it('meta HTTP-200 denial envelope invalidates exact team/asset subscribers', async () => {
    let hits = 0; stops.push(subscribeAuthorizationInvalidation(captureAuthorizationScope({ teamId: 'team-a', assetId: 'wiki-a' }), () => hits++));
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, 403, 'FORBIDDEN')));
    await expect(metaPost('asset/versions', { team_id: 'team-a', asset_id: 'wiki-a' })).rejects.toThrow(); expect(hits).toBe(1);
  });
});
