import { afterEach, describe, expect, it } from 'vitest';
import { authorizationScopeCurrent, captureAuthorizationScope, invalidateAuthorization, resetAuthorizationSession, subscribeAuthorizationInvalidation } from '../src/lib/authorization-scope';
import { clearPanelSession, setPanelSession } from '../src/lib/panelSession';
const subscriptions: Array<() => void> = [];
afterEach(() => { for (const stop of subscriptions.splice(0)) stop(); resetAuthorizationSession(); clearPanelSession(); });
const scope = (teamId = 'team-a', assetId = 'wiki-a') => captureAuthorizationScope({ teamId, assetId, userId: 'user-a' });
describe('scoped authorization invalidation', () => {
  it('denial invalidates matching asset consumers, not other team or asset', () => {
    const a = scope(), b = scope('team-b'), c = scope('team-a', 'wiki-b'); let hits = 0;
    for (const s of [a, b, c]) subscriptions.push(subscribeAuthorizationInvalidation(s, () => hits++));
    expect(invalidateAuthorization({ status: 403 }, a)).toBe(true);
    expect(hits).toBe(1); expect(authorizationScopeCurrent(a)).toBe(false); expect(authorizationScopeCurrent(b)).toBe(true); expect(authorizationScopeCurrent(c)).toBe(true);
  });
  it('ordinary missing objects and 409 preserve scopes; explicit knowledge masking invalidates', () => {
    const a = scope();
    expect(invalidateAuthorization({ code: 404, rawMessage: 'PAGE_NOT_FOUND' }, a)).toBe(false);
    expect(invalidateAuthorization({ code: 409, rawMessage: 'KNOWLEDGE_NOT_FOUND' }, a)).toBe(false);
    expect(authorizationScopeCurrent(a)).toBe(true);
    expect(invalidateAuthorization({ code: 404, rawMessage: 'KNOWLEDGE_NOT_FOUND' }, a)).toBe(true);
    expect(authorizationScopeCurrent(a)).toBe(false);
  });
  it('old session and instance denials cannot clear a new session', () => {
    setPanelSession({ instanceId: 'instance-a' }); const old = scope();
    resetAuthorizationSession(); setPanelSession({ instanceId: 'instance-b' }); const next = scope(); let hits = 0;
    subscriptions.push(subscribeAuthorizationInvalidation(next, () => hits++));
    invalidateAuthorization({ code: 403 }, old);
    expect(hits).toBe(0); expect(authorizationScopeCurrent(next)).toBe(true);
  });
  it('team denial invalidates every asset within the team', () => {
    const a = scope(), b = scope('team-a', 'wiki-b');
    invalidateAuthorization({ code: 403 }, scope('team-a', ''));
    expect(authorizationScopeCurrent(a)).toBe(false); expect(authorizationScopeCurrent(b)).toBe(false);
  });
  it('ambiguous asset-only denial does not fan out across teams', () => {
    const a = scope(), b = scope('team-b'); let hits = 0;
    for (const s of [a, b]) subscriptions.push(subscribeAuthorizationInvalidation(s, () => hits++));
    invalidateAuthorization({ code: 403 }, captureAuthorizationScope({ assetId: 'wiki-a', userId: 'user-a' }));
    expect(hits).toBe(0);
  });
});
