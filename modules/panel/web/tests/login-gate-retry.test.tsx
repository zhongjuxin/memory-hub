import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Real LoginGate, auth store, API request/401 event and scope generations.
// Only presentational leaves/services and the fetch transport are mocked.
const { t } = vi.hoisted(() => ({ t: (key: string) => key }));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t }),
}));
vi.mock('@/lib/teamApi', async () => ({
  ...await import('../src/lib/api/auth'),
  ...await import('../src/lib/api/meta-instances'),
  onUnauthorized: (await import('../src/lib/api/base')).onUnauthorized,
}));
vi.mock('@/services', () => ({ clearBackendCache: vi.fn(), writeActiveTeamId: vi.fn() }));
vi.mock('@/components/OidcEntry', () => ({ OidcEntry: () => null }));
vi.mock('@/components/ParticleWaveBackground', () => ({ default: () => null }));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify: { error: vi.fn() } } }));
vi.mock('@/pages/ChatMemoryPage/utils/memory-utils', () => ({ copyToClipboard: vi.fn() }));
vi.mock('@/lib/ui', () => {
  const Field = ({ value, onChange, disabled, placeholder, readonly, autoComplete }: any) => <input value={value} onChange={e => onChange?.(e.target.value)} disabled={disabled} placeholder={placeholder} readOnly={readonly} autoComplete={autoComplete} />;
  return {
    Input: Object.assign(Field, { Password: Field }),
    Select: ({ value, onChange, disabled, options }: any) => <select value={value} onChange={e => onChange(e.target.value)} disabled={disabled}>{options.map((o: any) => <option key={o.value} value={o.value}>{o.text}</option>)}</select>,
    Button: ({ children, onClick, disabled, loading, htmlType }: any) => <button type={htmlType || 'button'} onClick={onClick} disabled={disabled || loading}>{children}</button>,
    Alert: ({ children }: any) => <div role="alert">{children}</div>,
  };
});
import LoginGate, { clearAuth, readAuth } from '../src/components/LoginGate';
import { useAuthStore } from '../src/stores/auth';
import { authorizationSessionKey, resetAuthorizationSession } from '../src/lib/authorization-scope';
import { getPanelSession } from '../src/lib/panelSession';

const user = { user_id: 'user-a', username: 'Alice', user_type: 'normal' };
const success = { authenticated: true, instance_id: 'instance-a', user };
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: status === 401 ? 'Unauthorized' : 'OK', text: async () => JSON.stringify(body), json: async () => body });
const roots: Root[] = [];
let sessionReply: unknown;
let loginReply: (body: any) => Promise<ReturnType<typeof response>>;
let completeReply: () => Promise<ReturnType<typeof response>>;
let fetcher: ReturnType<typeof vi.fn>;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  clearAuth(); resetAuthorizationSession(); useAuthStore.setState({ auth: undefined });
  sessionReply = { authenticated: false };
  loginReply = async () => response(success);
  completeReply = async () => response(success);
  fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/v1/auth/session') return response(sessionReply);
    if (path === '/api/v1/auth/methods') return response({ methods: [{ id: 'user_key', type: 'user_key', enabled: true }] });
    if (path === '/api/v1/meta/instances') return response({ instances: [{ instance_id: 'instance-a', name: 'Instance A' }] });
    if (path === '/api/v1/auth/user-key/login') return loginReply(JSON.parse(String(init?.body)));
    if (path === '/api/v1/auth/idp/woa/preview-key') return response({ exists: true, user_id: 'user-a', username: 'Alice' });
    if (path === '/api/v1/auth/idp/woa/complete') return completeReply();
    throw new Error(`Unexpected fetch: ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren(); clearAuth(); resetAuthorizationSession(); useAuthStore.setState({ auth: undefined }); vi.unstubAllGlobals();
});
async function mount() {
  const div = document.createElement('div'); document.body.append(div); const root = createRoot(div); roots.push(root);
  const onLoggedIn = vi.fn(auth => useAuthStore.getState().setAuth(auth));
  await act(async () => root.render(<LoginGate onLoggedIn={onLoggedIn} />));
  return { div, onLoggedIn };
}
async function type(div: HTMLElement, placeholder: string, value: string) {
  const input = div.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  expect(input.disabled).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const button = (div: HTMLElement, text: string) => [...div.querySelectorAll('button')].find(b => b.textContent === text)!;
async function preview(div: HTMLElement) {
  await type(div, 'login.woa.userKeyPlaceholder', 'valid-key');
  await act(async () => button(div, 'login.woa.previewNext').click());
}

describe('real LoginGate auth-failure retry lifecycle', () => {
  it('cold document restore accepts session 200 under StrictMode and keeps authentication after focus revalidation', async () => {
    sessionReply = success;
    useAuthStore.setState({ auth: null });
    function Bootstrap() {
      const auth = useAuthStore(state => state.auth);
      const checkSession = useAuthStore(state => state.checkSession);
      React.useEffect(() => { void checkSession(); }, [checkSession]);
      return auth === null ? <p>checking-session</p> : auth === undefined ? <LoginGate onLoggedIn={useAuthStore.getState().setAuth} /> : <p>authenticated-router</p>;
    }
    const div = document.createElement('div'); document.body.append(div);
    const root = createRoot(div); roots.push(root);
    await act(async () => root.render(<React.StrictMode><Bootstrap /></React.StrictMode>));
    expect(div.textContent).toBe('authenticated-router');
    expect(useAuthStore.getState().auth?.user_id).toBe('user-a');
    expect(readAuth()?.user_id).toBe('user-a'); expect(getPanelSession()?.user?.user_id).toBe('user-a');
    const restoredSession = authorizationSessionKey();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(div.textContent).toBe('authenticated-router');
    expect(authorizationSessionKey()).toBe(restoredSession);
    expect(div.querySelector('._tdai-login-form')).toBeNull();
  });

  it('newer cold session 200 wins over a delayed older bootstrap 401 without reopening LoginGate', async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    const initial = fetcher.getMockImplementation()!;
    let reads = 0;
    fetcher.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path !== '/api/v1/auth/session') return initial(path, init);
      return ++reads === 1 ? new Promise(resolve => { finish = resolve; }) : response(success);
    });
    useAuthStore.setState({ auth: null });
    const old = useAuthStore.getState().checkSession();
    await useAuthStore.getState().checkSession();
    const restoredSession = authorizationSessionKey();
    finish(response({ code: 401, message: 'UNAUTHORIZED' }, 401)); await old;
    expect(useAuthStore.getState().auth?.user_id).toBe('user-a');
    expect(readAuth()?.user_id).toBe('user-a'); expect(getPanelSession()?.user?.user_id).toBe('user-a');
    expect(authorizationSessionKey()).toBe(restoredSession);
  });

  it('invalid user-key 401 clears auth through the real store event, unlocks controls and allows a changed key retry', async () => {
    loginReply = async body => body.user_key === 'invalid-key' ? response({ code: 401, message: 'INVALID_USER_KEY' }, 401) : response(success);
    const { div, onLoggedIn } = await mount();
    await type(div, 'login.placeholder.userKey', 'invalid-key');
    const before = authorizationSessionKey();
    await act(async () => button(div, 'login.submit').click());
    expect(authorizationSessionKey()).not.toBe(before); // proves base -> unauthorized -> store reset happened
    expect(useAuthStore.getState().auth).toBeUndefined(); expect(readAuth()).toBeNull(); expect(getPanelSession()).toBeNull();
    expect(div.querySelector('[role="alert"]')).not.toBeNull();
    expect(div.querySelector<HTMLSelectElement>('select')!.disabled).toBe(false);
    expect(button(div, 'login.submit').disabled).toBe(false);
    await type(div, 'login.placeholder.userKey', 'corrected-key');
    await act(async () => button(div, 'login.submit').click());
    const attempts = fetcher.mock.calls.filter(([path]) => path === '/api/v1/auth/user-key/login');
    expect(attempts.map(([, init]) => JSON.parse(String(init?.body)).user_key)).toEqual(['invalid-key', 'corrected-key']);
    expect(onLoggedIn).toHaveBeenCalledTimes(1); expect(readAuth()?.user_id).toBe('user-a');
  });

  it.each([200, 401])('pending WOA can complete after anonymous focus check returns %s and clears auth', async status => {
    sessionReply = { authenticated: false, pending: true, instance_id: 'instance-a', pending_identity: { login_name: 'Alice' } };
    const { div, onLoggedIn } = await mount();
    const before = authorizationSessionKey();
    const initial = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (path: string, init?: RequestInit) => path === '/api/v1/auth/session' ? status === 401 ? response({ code: 401, message: 'UNAUTHORIZED' }, 401) : response({ authenticated: false }) : initial(path, init));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    if (status === 401) expect(authorizationSessionKey()).not.toBe(before);
    expect(readAuth()).toBeNull();
    await preview(div);
    await act(async () => button(div, 'login.woa.confirmBind').click());
    expect(onLoggedIn).toHaveBeenCalledTimes(1); expect(readAuth()?.user_id).toBe('user-a');
  });

  it('late successful user-key response after a session reset still cannot authenticate and releases local pending UI', async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    loginReply = () => new Promise(resolve => { finish = resolve; });
    const { div, onLoggedIn } = await mount(); await type(div, 'login.placeholder.userKey', 'old-key');
    act(() => button(div, 'login.submit').click());
    act(() => { resetAuthorizationSession(); clearAuth(); });
    await act(async () => { finish(response(success)); });
    expect(onLoggedIn).not.toHaveBeenCalled(); expect(readAuth()).toBeNull(); expect(getPanelSession()).toBeNull();
    expect(button(div, 'login.submit').disabled).toBe(false);
  });

  it('late WOA completion and saved-key confirmation retain their own request session guards', async () => {
    sessionReply = { authenticated: false, pending: true, instance_id: 'instance-a', pending_identity: { login_name: 'Alice' } };
    let finish!: (value: ReturnType<typeof response>) => void;
    completeReply = () => new Promise(resolve => { finish = resolve; });
    const { div, onLoggedIn } = await mount(); await preview(div);
    act(() => button(div, 'login.woa.confirmBind').click());
    act(() => { resetAuthorizationSession(); clearAuth(); });
    await act(async () => { finish(response(success)); });
    expect(onLoggedIn).not.toHaveBeenCalled(); expect(readAuth()).toBeNull();
    expect(button(div, 'login.woa.confirmBind').disabled).toBe(false);
    completeReply = async () => response({ ...success, user_key_autogenerated: true, user_key: 'generated-once' });
    await act(async () => button(div, 'login.woa.confirmBind').click());
    expect(button(div, 'login.woa.savedEnter')).toBeDefined();
    act(() => { resetAuthorizationSession(); clearAuth(); });
    await act(async () => button(div, 'login.woa.savedEnter').click());
    expect(onLoggedIn).not.toHaveBeenCalled(); expect(readAuth()).toBeNull(); expect(getPanelSession()).toBeNull();
  });
});
