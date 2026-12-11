import type { PublicUser } from './teamApi';
/** Display-only memory state. Authentication uses only an opaque HttpOnly server cookie. */
export interface PanelSession {
  authMethod?: 'user_key' | 'idp';
  instanceId: string;
  instanceName?: string;
  userKey: ''; // compatibility field: never a credential
  user?: PublicUser;
}
let current: PanelSession | null = null;
// One-way removal of legacy credentials; never read or migrate their values.
try { localStorage.removeItem('tdai-panel.session'); sessionStorage.removeItem('tdai-panel.session'); } catch { /* storage unavailable */ }
export function getPanelSession(): PanelSession | null { return current; }
export function setPanelSession(session: Omit<PanelSession, 'userKey'> & { userKey?: string }): void {
  current = { ...session, userKey: '' };
}
export function clearPanelSession(): void {
  current = null;
  try { localStorage.removeItem('tdai-panel.session'); sessionStorage.removeItem('tdai-panel.session'); } catch { /* storage unavailable */ }
}
