import type { Hono } from 'hono';
import type { PanelDeps } from '../../panel-deps.js';
import type { MetaEnvelope } from '../../kernel/envelope.js';
import { executeMetaFetch } from '../../kernel/transport-fetch.js';
import { validatePanelMetaHeaders } from '../middleware/validate-panel-headers.js';
import { respondControlError, respondEnvelope } from '../envelope.js';

const ACTIONS = new Set(['list', 'get', 'review']);

export function registerWorkerCandidateRoutes(api: Hono, deps: PanelDeps): void {
  api.post('/worker/candidate/:action', validatePanelMetaHeaders(deps), async (c) => {
    const action = c.req.param('action');
    if (!ACTIONS.has(action)) return respondControlError(c, 404, 'UNKNOWN_WORKER_CANDIDATE_ACTION');
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return respondControlError(c, 400, 'INVALID_WORKER_CANDIDATE_REQUEST');
    }
    const panelMeta = c.get('panelMeta');
    if (!panelMeta.userKey) return respondControlError(c, 401, 'USER_IDENTITY_REQUIRED');
    const envelope = await executeMetaFetch<MetaEnvelope<unknown>>({
      endpoint: panelMeta.gatewayEndpoint,
      apiKey: panelMeta.gatewayApiKey,
      serviceId: panelMeta.instanceId,
      userKey: panelMeta.userKey,
      requestId: c.get('reqId'),
    }, `/v3/worker/candidate/${action}`, body, 'envelope');
    return respondEnvelope(c, envelope);
  });
}
