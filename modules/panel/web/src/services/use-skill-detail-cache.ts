import { useRef, useState, useCallback, useLayoutEffect } from 'react';
import { getSkill, isSkillAccessError, type SkillManagementMode } from '@/lib/api/skill-api';
import { getPanelSession } from '@/lib/panelSession';
import { useAuthStore } from '@/stores/auth';

export interface CachedSkillDetail { version: number; owner_agent_id: string }

/** Auth-store epoch, not the display-only session mirror, owns protected data. */
export function skillSessionKey(auth: ReturnType<typeof useAuthStore.getState>['auth']): string {
  return JSON.stringify([auth?.instance_id, auth?.user_id, auth?.loggedInAt]);
}
export function skillSessionCurrent(auth: ReturnType<typeof useAuthStore.getState>['auth']): boolean {
  const session = getPanelSession();
  return !!auth && useAuthStore.getState().auth === auth &&
    session?.instanceId === auth.instance_id && session.user?.user_id === auth.user_id;
}

/** Bounded, session-scoped cache with explicit invalidation after refresh/mutation. */
export function useSkillDetailCache(
  teamId: string | null | undefined,
  userId: string | null | undefined,
  agentId: string | null | undefined,
  managementMode: SkillManagementMode = "ordinary",
) {
  const auth = useAuthStore((state) => state.auth);
  const scope = JSON.stringify([skillSessionKey(auth), teamId, userId, agentId, managementMode]);
  const live = useRef<string | null>(null);
  const cacheRef = useRef(new Map<string, CachedSkillDetail>());
  const inFlight = useRef(new Map<string, object>());
  const epoch = useRef(0);
  const [cacheVersion, setCacheVersion] = useState(0);
  useLayoutEffect(() => {
    live.current = scope;
    cacheRef.current.clear(); inFlight.current.clear(); ++epoch.current;
    return () => { live.current = null; ++epoch.current; };
  }, [scope, auth]);
  const isCurrent = useCallback(() => live.current === scope && skillSessionCurrent(auth), [scope, auth]);
  const keyFor = useCallback((id: string) => JSON.stringify([scope, id]), [scope]);
  const invalidate = useCallback((id?: string) => {
    if (!isCurrent()) return;
    ++epoch.current;
    // All pending requests are invalidated, including requests for a removed entry.
    inFlight.current.clear();
    if (id) cacheRef.current.delete(keyFor(id)); else cacheRef.current.clear();
    setCacheVersion((n) => n + 1);
  }, [isCurrent, keyFor]);
  const getFromCache = useCallback((id: string) => isCurrent() ? cacheRef.current.get(keyFor(id)) : undefined, [isCurrent, keyFor]);
  const preload = useCallback(async (id: string) => {
    if (!isCurrent() || !teamId || !userId || !id) return;
    const key = keyFor(id);
    if (cacheRef.current.has(key) || inFlight.current.has(key)) return;
    const token = {}; const generation = epoch.current;
    inFlight.current.set(key, token);
    try {
      const full = await getSkill({ management_mode: managementMode, skill_id: id, user_id: userId, team_id: teamId,
        agent_id: agentId ?? undefined, include_content: false, include_manifest: false });
      if (!isCurrent() || epoch.current !== generation || inFlight.current.get(key) !== token) return;
      if (cacheRef.current.size >= 512) cacheRef.current.clear();
      cacheRef.current.set(key, { version: full.version, owner_agent_id: full.owner_agent_id });
      setCacheVersion((n) => n + 1);
    } catch (err) {
      if (isCurrent() && epoch.current === generation && (managementMode === "management" || isSkillAccessError(err))) {
        ++epoch.current; inFlight.current.clear(); cacheRef.current.clear();
        setCacheVersion((n) => n + 1);
      }
    }
    finally { if (inFlight.current.get(key) === token) inFlight.current.delete(key); }
  }, [teamId, userId, agentId, managementMode, keyFor, isCurrent]);
  const applyCachedDetail = useCallback(<T extends { skill_id: string; version: number; owner_agent_id: string }>(skill: T): T => {
    const cached = getFromCache(skill.skill_id);
    return cached ? { ...skill, ...cached } : skill;
  }, [getFromCache]);
  return { getFromCache, preload, applyCachedDetail, invalidate, cacheVersion };
}
