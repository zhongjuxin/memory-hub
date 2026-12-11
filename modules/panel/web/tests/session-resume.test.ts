import { afterEach, describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock('@/lib/teamApi', () => ({ authMethodsApi: api, userKeyLoginApi: {}, metaInstancesApi: {} }));
vi.mock('@/lib/ui', () => ({ Alert: () => null, Button: () => null, Input: () => null, Select: () => null }));
vi.mock('@/components/OidcEntry', () => ({ OidcEntry: () => null }));
vi.mock('@/lib/tea-bridge', () => ({ tea: {} }));
vi.mock('@/pages/ChatMemoryPage/utils/memory-utils', () => ({ copyToClipboard: vi.fn() }));
import { clearAuth, readAuth, resumeSession } from '../src/components/LoginGate';
import { getPanelSession } from '../src/lib/panelSession';
import { resetAuthorizationSession } from '../src/lib/authorization-scope';
afterEach(() => { clearAuth(); vi.resetAllMocks(); });
const result = { authenticated: true, instance_id: 'instance-a', user: { user_id: 'user-a', username: 'Alice' } };
describe('session resume generation guard', () => {
  it('logout during resume prevents late response restoring display session/auth cache', async () => {
    let resolve!: (value: any) => void; api.session.mockReturnValue(new Promise(r => { resolve = r; }));
    const pending = resumeSession(); resetAuthorizationSession(); clearAuth(); resolve(result);
    expect(await pending).toBeNull(); expect(getPanelSession()).toBeNull(); expect(readAuth()).toBeNull();
  });
  it('a newer resume wins and an older response never overwrites it', async () => {
    let resolve!: (value: any) => void; api.session.mockReturnValueOnce(new Promise(r => { resolve = r; })).mockResolvedValueOnce(result);
    const old = resumeSession(); expect((await resumeSession())?.user_id).toBe('user-a');
    resolve({ ...result, user: { user_id: 'old-user', username: 'Old' } }); await old;
    expect(readAuth()?.user_id).toBe('user-a'); expect(getPanelSession()?.user?.user_id).toBe('user-a');
  });
  it('known unauthenticated resume clears the cached session', async () => {
    api.session.mockResolvedValueOnce(result).mockResolvedValueOnce({ authenticated: false });
    await resumeSession(); await resumeSession(); expect(readAuth()).toBeNull(); expect(getPanelSession()).toBeNull();
  });
});
