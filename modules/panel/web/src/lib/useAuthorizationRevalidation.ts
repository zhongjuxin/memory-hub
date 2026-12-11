import { useEffect, useRef } from 'react';
import { authorizationScopeCurrent, invalidateAuthorization, type AuthorizationScope } from './authorization-scope';

/** Read-only access check. It deliberately never supplies a new edit/CAS baseline. */
export function useAuthorizationRevalidation(scope: AuthorizationScope, enabled: boolean, read: () => Promise<unknown>) {
  const readRef = useRef(read);
  readRef.current = read;
  const identity = JSON.stringify(scope);
  useEffect(() => {
    if (!enabled || !scope.teamId || !scope.assetId) return;
    let disposed = false, inFlight = false, last = -Infinity;
    const check = async () => {
      if (disposed || inFlight || document.visibilityState === 'hidden' || !authorizationScopeCurrent(scope) || Date.now() - last < 15000) return;
      inFlight = true; last = Date.now();
      try { await readRef.current(); }
      catch (error) { if (!disposed) invalidateAuthorization(error, scope); }
      finally { inFlight = false; }
    };
    const onFocus = () => { void check(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    const timer = window.setInterval(onFocus, 15000);
    return () => { disposed = true; window.clearInterval(timer); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [identity, enabled]);
}
