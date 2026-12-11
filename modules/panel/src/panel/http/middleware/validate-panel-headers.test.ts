import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { isSensitiveRead } from './validate-panel-headers.js';
import { discardSensitiveResponse } from '../../auth/response.js';
import { PanelAuthError, isSessionVerificationUnavailable } from '../../auth/service.js';

// Pure boundary mechanics only: no mocked Core authorization/session authority.
// Real session/epoch/race assertions live in strict-http/regression.mjs.
describe('cookie read response boundary', () => {
  it.each(['knowledge/wiki/page/read', 'knowledge/wiki/raw/read', 'knowledge/wiki/edit/read',
    'meta/asset/versions', 'meta/asset/revision/list', 'knowledge/wiki/page/revision/get',
    'knowledge/wiki/team-assets', 'knowledge/code-graph/team-assets'])
  ('explicitly includes read-only POST %s', path => {
    expect(isSensitiveRead('POST', `/api/v1/${path}`)).toBe(true);
    expect(isSensitiveRead('POST', `/${path}`)).toBe(true);
  });

  it.each(['knowledge/wiki/page/write', 'knowledge/wiki/raw/write', 'knowledge/wiki/edit/recover',
    'knowledge/wiki/page/bind', 'knowledge/wiki/page/revision/stage',
    'knowledge/wiki/page/revision/owner-apply', 'meta/asset/update', 'meta/user-key/revoke',
    'meta/session-consent/update', 'meta/asset/touch-usage', 'meta/new/read'])
  ('does not hide committed writes or infer read safety for %s', path => {
    expect(isSensitiveRead('POST', `/api/v1/${path}`)).toBe(false);
  });

  it('requires the exact operation and method', () => {
    expect(isSensitiveRead('DELETE', '/api/v1/knowledge/wiki/page/read')).toBe(false);
    expect(isSensitiveRead('POST', '/api/v1/knowledge/wiki/page/read/extra')).toBe(false);
    for (const family of ['wiki', 'code-graph']) {
      expect(isSensitiveRead('GET', `/api/v1/knowledge/${family}/team-assets`)).toBe(false);
      expect(isSensitiveRead('POST', `/api/v1/knowledge/${family}/team-assets/extra`)).toBe(false);
      expect(isSensitiveRead('POST', `/api/v1/knowledge/${family}/team-assets/write`)).toBe(false);
    }
  });

  it.each([401, 503] as const)('cancels stale bytes and removes every route cookie/header before Hono merges responses (%s)', async status => {
    let cancelled = false;
    const app = new Hono();
    app.use('*', async (c, next) => { await next(); discardSensitiveResponse(c, status); });
    app.post('/read', c => {
      c.set('reqId', 'boundary-test');
      c.header('Set-Cookie', 'sensitive=stale; HttpOnly');
      c.header('Set-Cookie', 'second=stale; HttpOnly', { append: true });
      c.header('ETag', 'private-hash');
      c.header('Location', '/private-target');
      c.header('X-Private', 'private-metadata');
      c.header('Content-Encoding', 'gzip');
      c.header('Content-Length', '999');
      return c.body(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }));
    });
    const response = await app.request('/read', { method: 'POST' });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ code: status, message: status === 503 ? 'SESSION_VERIFICATION_UNAVAILABLE' : 'SESSION_REQUIRED', request_id: 'boundary-test', data: null });
    expect(cancelled).toBe(true);
    for (const header of ['set-cookie', 'etag', 'location', 'x-private', 'content-length', 'content-encoding']) {
      expect(response.headers.get(header)).toBeNull();
    }
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('recognizes only the typed temporary verification failure, never real auth denial', () => {
    expect(isSessionVerificationUnavailable(new PanelAuthError('SESSION_VERIFICATION_UNAVAILABLE', 'unavailable', 503))).toBe(true);
    expect(isSessionVerificationUnavailable(new PanelAuthError('SESSION_REQUIRED', 'denied', 401))).toBe(false);
    expect(isSessionVerificationUnavailable(new PanelAuthError('INVALID_USER_KEY', 'denied', 401))).toBe(false);
    expect(isSessionVerificationUnavailable(new PanelAuthError('OTHER_FAILURE', 'other', 503))).toBe(false);
    expect(isSessionVerificationUnavailable({ code: 'SESSION_VERIFICATION_UNAVAILABLE', status: 503 })).toBe(false);
  });

  it('does not await a producer that never finishes cancellation', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => { await next(); discardSensitiveResponse(c); });
    app.post('/read', c => c.body(new ReadableStream<Uint8Array>({ cancel() { return new Promise<void>(() => {}); } })));
    const response = await app.request('/read', { method: 'POST' });
    expect(response.status).toBe(401);
    const envelope = await response.json() as { data: unknown };
    expect(envelope.data).toBeNull();
  });
});
