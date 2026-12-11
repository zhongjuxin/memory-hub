import { randomUUID } from 'node:crypto';
import { createMiddleware } from 'hono/factory';
import { discardSensitiveResponse } from '../../auth/response.js';
import { isSessionVerificationUnavailable } from '../../auth/service.js';
import type { IdpSession } from '../../auth/session-store.js';
import { InstanceRegistryError } from '../../config/instance-registry.js';
import {
  META_HEADER_SERVICE_ID,
  META_HEADER_USER_KEY,
} from '../../kernel/headers.js';
import type { PanelDeps } from '../../panel-deps.js';
import { respondControlError } from '../envelope.js';
import { readCookie } from '../../auth/cookies.js';
import { withKnowledgeRequestIdentity } from '../../kernel/adapters/http-knowledge-client.js';
const AUTH_VERIFY = 'auth/verify';

export interface PanelMetaContext {
  instanceId: string;
  gatewayEndpoint: string;
  gatewayApiKey: string;
  userKey?: string;
  authMethod?: 'user_key' | 'idp';
  userId?: string;
}

declare module 'hono' {
  interface ContextVariableMap {
    panelMeta: PanelMetaContext;
  }
}

function readAction(path: string): string {
  const marker = '/meta/';
  const idx = path.indexOf(marker);
  if (idx < 0) return '';
  return path.slice(idx + marker.length);
}

// Exact read-only operations, including POST reads. Never infer safety from a
// suffix or apply this to writes/recovery: their side effects may be committed.
const SENSITIVE_READ_PATHS = new Set([
  'knowledge/wiki/list', 'knowledge/wiki/get', 'knowledge/wiki/graph',
  'knowledge/wiki/team-assets', 'knowledge/code-graph/team-assets',
  'knowledge/wiki/page/ls', 'knowledge/wiki/page/read', 'knowledge/wiki/raw/ls',
  'knowledge/wiki/raw/read', 'knowledge/wiki/search', 'knowledge/wiki/edit/read',
  'knowledge/wiki/page/revision/get', 'knowledge/wiki/page/revision/initial-get',
  'meta/asset/get', 'meta/asset/list', 'meta/asset/list-accessible',
  'meta/asset/versions', 'meta/asset/revision/list', 'meta/acl/list', 'meta/acl/check',
  'meta/user/get', 'meta/user/list', 'meta/user-key/get', 'meta/user-key/list',
  'meta/team/get', 'meta/team/list', 'meta/team-member/get', 'meta/team-member/list',
  'meta/agent/get', 'meta/agent/list', 'meta/task/get', 'meta/task/list',
  'meta/task-agent/list', 'meta/participation-log/list', 'meta/audit/list',
  'meta/config/user/get', 'meta/instance-quota/get', 'meta/user-session-default/get',
  'meta/session-consent/get', 'meta/agent-fixed-asset/list-with-detail',
]);

export function isSensitiveRead(method: string, path: string): boolean {
  return method === 'POST' && SENSITIVE_READ_PATHS.has(path.replace(/^\/(?:api\/v1\/)?/, ''));
}

export function validatePanelMetaHeaders(deps: PanelDeps) {
  return createMiddleware(async (c, next) => {
    const action = readAction(c.req.path);
    const cookieToken = readCookie(c.req.header('cookie'), deps.config.auth.sessionCookieName);
    const cookieSession = deps.auth.getSession(cookieToken);
    const instanceId = c.req.header(META_HEADER_SERVICE_ID)?.trim() || cookieSession?.instanceId;
    if (!instanceId) {
      return respondControlError(c, 400, 'MISSING_INSTANCE_ID');
    }

    let entry;
    try {
      entry = deps.instanceRegistry.resolve(instanceId);
    } catch (err) {
      if (err instanceof InstanceRegistryError && err.code === 400) {
        return respondControlError(c, 400, 'INVALID_INSTANCE');
      }
      throw err;
    }

    const omitUserKey = action === AUTH_VERIFY;
    const headerUserKey = c.req.header(META_HEADER_USER_KEY)?.trim();
    let idpSession: IdpSession | null = null;
    if (!headerUserKey && !omitUserKey) {
      try { idpSession = await deps.auth.verifySession(entry.instance_id, cookieToken, c.get('reqId')); }
      catch (error) {
        if (isSessionVerificationUnavailable(error)) return discardSensitiveResponse(c, 503);
        throw error;
      }
    }
    const userKey = headerUserKey || idpSession?.userKey;
    if (!omitUserKey && !userKey) {
      return respondControlError(c, cookieToken ? 401 : 400, cookieToken ? 'SESSION_REQUIRED' : 'MISSING_USER_KEY');
    }

    c.set('panelMeta', {
      instanceId: entry.instance_id,
      gatewayEndpoint: entry.gateway_endpoint,
      gatewayApiKey: entry.api_key,
      userKey: omitUserKey ? undefined : userKey,
      authMethod: headerUserKey ? 'user_key' : idpSession ? 'idp' : undefined,
      userId: idpSession?.coreUserId,
    });
    // Only Knowledge operations consume this header. Do not change worker/meta BFF
    // validation semantics; never merge arbitrary caller headers into upstream auth.
    let operationId: string | undefined;
    if (/^\/(?:api\/v1\/)?knowledge\//.test(c.req.path)) {
      operationId = c.req.header('x-tdai-operation-id') ?? randomUUID();
      if (!/^[A-Za-z0-9._:-]{8,200}$/.test(operationId)) {
        return respondControlError(c, 400, 'INVALID_OPERATION_ID');
      }
      c.header('x-tdai-operation-id', operationId);
    }
    // Preserve the existing auth/session contract for all users of this middleware.
    // Knowledge reads the key only at dispatch; it is erased when this request ends.
    try {
      await withKnowledgeRequestIdentity({
        instanceId: entry.instance_id,
        userKey: omitUserKey ? undefined : userKey,
        operationId,
      }, next);
    } catch (error) {
      if (isSessionVerificationUnavailable(error)) return discardSensitiveResponse(c, 503);
      throw error;
    }
    // Hono compose may handle a downstream throw via onError before next()
    // unwinds. It retains the original Error on Context; preserve only this
    // exact typed temporary verification failure, never infer from status/body.
    if (isSessionVerificationUnavailable(c.error)) return discardSensitiveResponse(c, 503);
    // The identity scope above has already erased its key and aborted detached
    // Knowledge work. Revalidate after the complete route, before Node sends it.
    if (idpSession && isSensitiveRead(c.req.method, c.req.path)) {
      let current = false;
      try { current = await deps.auth.verifySessionForResponse(idpSession, c.get('reqId')); }
      catch (error) {
        if (isSessionVerificationUnavailable(error)) return discardSensitiveResponse(c, 503);
        // Unknown failures remain fail-closed, never return route data.
      }
      if (!current || deps.auth.resolveSession(entry.instance_id, cookieToken) !== idpSession) {
        discardSensitiveResponse(c);
      }
    }
  });
}
