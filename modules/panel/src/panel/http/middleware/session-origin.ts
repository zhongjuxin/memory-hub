import { createMiddleware } from 'hono/factory';
import type { PanelDeps } from '../../panel-deps.js';
import { readCookie } from '../../auth/cookies.js';
import { META_HEADER_USER_KEY } from '../../kernel/headers.js';
import { respondControlError } from '../envelope.js';

/** Lax cookies require an exact-origin check, including login CSRF before a session exists. */
export function sessionOriginMiddleware(deps: PanelDeps) {
  return createMiddleware(async (c, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
    const login = c.req.path === '/api/v1/auth/user-key/login';
    const logout = c.req.path === '/api/v1/auth/logout';
    const cookieToken = readCookie(c.req.header('cookie'), deps.config.auth.sessionCookieName);
    const cookieAuth = !!cookieToken && !c.req.header(META_HEADER_USER_KEY)?.trim();
    // Header-only internal clients retain their native credential contract.
    // Never use forwarded host/origin headers supplied by a browser as trust input.
    if (login || logout || cookieAuth) {
      if (c.req.header('origin') !== new URL(c.req.url).origin) {
        return respondControlError(c, 403, 'CSRF_ORIGIN_MISMATCH');
      }
    }
    await next();
  });
}
