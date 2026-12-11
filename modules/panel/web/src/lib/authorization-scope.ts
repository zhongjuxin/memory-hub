import { getPanelSession } from './panelSession';

export interface AuthorizationScope {
  instanceId: string;
  session: number;
  userId: string;
  teamId: string;
  assetId: string;
  revision: string;
}
let session = 0;
const revisions = new Map<string, number>();
const listeners = new Set<{ scope: AuthorizationScope; notify: (scope?: AuthorizationScope) => void }>();
const key = (s: AuthorizationScope, assetId = s.assetId) => JSON.stringify([s.instanceId, s.session, s.userId, s.teamId, assetId]);
const revision = (s: AuthorizationScope) => `${revisions.get(key(s, '')) ?? 0}:${s.assetId ? revisions.get(key(s)) ?? 0 : 0}`;
export const authorizationSessionKey = () => JSON.stringify([getPanelSession()?.instanceId ?? '', session]);

export function captureAuthorizationScope(input: { teamId?: string | null; assetId?: string; userId?: string } = {}): AuthorizationScope {
  const current = getPanelSession();
  const scope: AuthorizationScope = { instanceId: current?.instanceId ?? '', session, userId: input.userId ?? current?.user?.user_id ?? '', teamId: input.teamId ?? '', assetId: input.assetId ?? '', revision: '' };
  // Asset-only endpoints carry no team. Infer only when mounted consumers agree;
  // never broaden an ambiguous asset denial to every team.
  if (!scope.teamId && scope.assetId) {
    const teams = new Set([...listeners].filter(({ scope: s }) => s.instanceId === scope.instanceId && s.session === scope.session && s.userId === scope.userId && s.assetId === scope.assetId).map(({ scope: s }) => s.teamId).filter(Boolean));
    if (teams.size === 1) scope.teamId = [...teams][0];
  }
  scope.revision = revision(scope);
  return scope;
}
export function authorizationScopeCurrent(scope: AuthorizationScope): boolean {
  const current = getPanelSession();
  return scope.session === session && scope.instanceId === (current?.instanceId ?? '') &&
    (!current?.user || scope.userId === current.user.user_id) && scope.revision === revision(scope);
}
export function subscribeAuthorizationInvalidation(scope: AuthorizationScope, notify: (scope?: AuthorizationScope) => void): () => void {
  const listener = { scope, notify };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function isAuthorizationDenial(error: unknown): boolean {
  const e = error as { status?: number; code?: number | string; rawMessage?: string; message?: string } | null;
  if (!e) return false;
  if (e.status === 409 || e.code === 409 || e.code === '409') return false;
  return e.status === 403 || e.code === 403 || e.code === '403' ||
    ['KNOWLEDGE_NOT_FOUND', 'ASSET_NOT_FOUND'].includes(String(e.rawMessage ?? e.message ?? e.code));
}
export function invalidateAuthorization(error: unknown, scope: AuthorizationScope): boolean {
  if (!isAuthorizationDenial(error)) return false;
  if (!authorizationScopeCurrent(scope) || !scope.teamId) return true;
  revisions.set(key(scope), (revisions.get(key(scope)) ?? 0) + 1);
  for (const listener of [...listeners]) {
    const s = listener.scope;
    if (s.session === scope.session && s.instanceId === scope.instanceId && s.userId === scope.userId && s.teamId === scope.teamId && (!scope.assetId || !s.assetId || s.assetId === scope.assetId)) listener.notify(scope);
  }
  return true;
}
/** Called only for a real login/session transition, never a routine focus read. */
export function resetAuthorizationSession(): void {
  session++;
  revisions.clear();
  for (const listener of [...listeners]) listener.notify();
}
