/**
 * Auth Store (zustand)
 *
 * 认证由 BFF 的 HttpOnly Cookie 会话承担；前端仅保存内存展示态，不持久化 user_key。
 * 登出调用 /api/v1/auth/logout 撤销服务端会话，成功后清本地展示与业务缓存。
 * BroadcastChannel 通知其他 tab 重新复核 Cookie；focus 也通过 session 接口复核。
 * 401 清本地授权 scope 和展示态，回到 LoginGate。
 *
 * auth 三态：
 *   - null      检测登录态中（App 启动时调 checkSession 复核服务端 Cookie 会话）
 *   - undefined 确认未登录 → 渲染 LoginGate
 *   - AuthState 已登录 → 渲染主界面
 */
import { create } from 'zustand';
import { clearAuth, resumeSession, type AuthState } from '@/components/LoginGate';
import { onUnauthorized } from '@/lib/teamApi';
import { clearBackendCache, writeActiveTeamId } from '@/services';
import { resetAuthorizationSession } from '@/lib/authorization-scope';



interface AuthStore {
  auth: AuthState | null | undefined;
  /** 登录成功后写入（LoginGate 的 onLoggedIn 回调） */
  setAuth: (auth: AuthState) => void;
  /** 退出登录：撤销服务端 Cookie 会话，成功后清本地展示态并回到 LoginGate。 */
  logout: () => Promise<void>;
  /** App 启动 / focus 时复核服务端会话；当前请求完成后把 auth 推进到确定态。 */
  checkSession: () => Promise<void>;
}

let sessionCheck = 0;
let logoutInFlight = false;
const identity = (auth: AuthState | null | undefined) => auth ? JSON.stringify([auth.instance_id, auth.user_id]) : '';
export const useAuthStore = create<AuthStore>((set, get) => ({
  auth: null,

  setAuth: (auth) => {
    sessionCheck++;
    resetAuthorizationSession();
    set({ auth });
  },

  logout: async () => {
    if (logoutInFlight) return;
    logoutInFlight = true;
    sessionCheck++; resetAuthorizationSession();
    try {
      const response = await fetch('/api/v1/auth/logout', {method:'POST', credentials:'include'});
      if (!response.ok) throw new Error('Logout failed; server session may remain active');
    } finally { logoutInFlight = false; }
    // 服务端登出已成功，再清理本地展示态和业务缓存。
    // 清模块级后端缓存（teams/agents/tasks），避免新用户登录后短暂看到上一个用户的列表。
    // 用 clearBackendCache 而非 invalidateBackendCache：后者会广播事件触发已挂载页面的
    // refetch listener，避免登出清理期间触发无意义请求或迟到回填；
    // 这里只清缓存，让新用户登录挂载组件时自然走首次拉取。
    sessionCheck++; resetAuthorizationSession();
    clearBackendCache();
    // activeTeamId 可能指向旧用户才有权限的 team，清掉避免新用户登录后选了一个没权限的 team。
    writeActiveTeamId(null);
    clearAuth();
    set({ auth: undefined });
    if (typeof BroadcastChannel === 'function') { const c = new BroadcastChannel('panel-session-events'); c.postMessage('logout'); c.close(); }
  },

  checkSession: async () => {
    if (logoutInFlight) return;
    const request = ++sessionCheck;
    const before = identity(get().auth);
    // Keep display session intact while checking focus; clearing it first changes
    // every in-flight request's scope even when the same cookie is still valid.
    const auth = await resumeSession();
    if (request !== sessionCheck) return;
    if (before !== identity(auth)) { resetAuthorizationSession(); clearBackendCache(); }
    set({ auth: auth ?? undefined });
  },
}));

/** 跨 tab 消息使本地缓存失效并重新复核 Cookie；focus 复核不先清有效展示态。 */
if (typeof window !== 'undefined') {
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('panel-session-events') : null;
  channel?.addEventListener('message', () => {
    sessionCheck++; resetAuthorizationSession();
    clearBackendCache(); clearAuth(); useAuthStore.setState({auth: null});
    void useAuthStore.getState().checkSession();
  });
  window.addEventListener('focus', () => {
    void useAuthStore.getState().checkSession();
  });
}

onUnauthorized(() => {
  sessionCheck++; resetAuthorizationSession();
  clearBackendCache(); writeActiveTeamId(null); clearAuth();
  useAuthStore.setState({ auth: undefined });
});
