/**
 * useSkillsPanel —— Skills 页面的状态与数据逻辑。
 * 组件层只保留 JSX 渲染，状态 / 数据逻辑集中在此。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { assetsApi, agentsApi, type Asset } from '@/lib/teamApi';
import {
  getSkill,
  deleteSkillV3,
  exportSkill,
  type SkillSummary,
} from '@/lib/api/skill-api';
import { isSkillPublished } from '@/lib/api/assets';
import { getPanelSession } from '@/lib/panelSession';
import { useAuthStore } from '@/stores/auth';
import { useTeams } from '@/services';
import { useBackendStore } from '@/stores/backend';
import { skillSessionKey, skillSessionCurrent, useSkillDetailCache } from '@/services/use-skill-detail-cache';
import { tea } from '@/lib/tea-bridge';

export type Tab = 'team' | 'fixed';

export const TAB_I18N_KEY: Record<Tab, string> = {
  team: 'skills.scope.team',
  fixed: 'skills.scope.fixed',
};

export function useSkillsPanel() {
  const { t } = useTranslation();
  // 默认展示 Agent 资产（fixed），避免用户误以为自己的资产在「团队资产」里
  const [tab, setTab] = useState<Tab>('fixed');
  const { activeTeamId, activeTeam } = useTeams();
  const auth = useAuthStore((state) => state.auth);
  const session = getPanelSession();
  // Subscribe to authenticated identity; the session mirror alone is not reactive.
  const myUserId = auth && session?.instanceId === auth.instance_id &&
    session.user?.user_id === auth.user_id ? auth.user_id : '';
  // Focus revalidation changes loggedInAt, not the owner/display boundary.
  const ownerUserId = auth?.user_id ?? '';
  const contextKey = JSON.stringify([activeTeamId, ownerUserId, auth?.instance_id]);
  const [selectedAgent, setSelectedAgent] = useState<string>('');
  const [skills, setSkills] = useState<SkillSummary[]>([]);

  // team 内 agent 数据 —— 一次全量拉取，前端派生两份，避免之前分别为
  // 「name 映射（全量）」和「我 owner 的 agent（fixed 下拉）」发两次 agent/list：
  //   - agentNameMap：team 内**全部** agent 的 id→name（团队资产里会出现别人
  //     agent 的 skill，需要能显示归属 agent 名）。
  //   - teamAgents：前端按 owner_user_id === myUserId 过滤出**我 owner 的 agent**
  //     （fixed tab 下拉 / 导入 / fork 用；agent 私有可见性语义）。
  const [agentSnapshot, setAgentSnapshot] = useState<{
    contextKey: string;
    owned: Array<{ id: string; name: string }>;
    names: Record<string, string>;
  } | null>(null);
  // Never reuse a previous team/user's ownership result, even before effects run.
  const agentsCurrent = agentSnapshot?.contextKey === contextKey;
  const teamAgents = useMemo(() => agentsCurrent ? agentSnapshot!.owned : [], [agentsCurrent, agentSnapshot]);
  const agentNameMap = agentsCurrent ? agentSnapshot!.names : {};
  const authAgentId = agentsCurrent && teamAgents.some((a) => a.id === selectedAgent)
    ? selectedAgent : '';
  // Team reads authorize the verified user/asset, never borrow another agent.
  // Fixed scope keeps the actual owned selection for reads and write targets.
  const actorAgentId = tab === 'fixed' ? authAgentId : '';
  // agent 列表加载态：fixed tab 依赖 agent（下拉 + 按 agent 拉 skill），
  // 初始 true 让首屏就是加载态，避免 agent 请求期间左侧列表先闪空态再变加载态。
  const [agentsLoading, setAgentsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setAgentSnapshot(null);
    setSelectedAgent('');
    if (!activeTeamId || !ownerUserId) {
      setAgentsLoading(false);
      return () => {
        cancelled = true;
      };
    }
    setAgentsLoading(true);
    agentsApi
      .list(activeTeamId)
      .then((agents) => {
        if (cancelled) return;
        const currentAgents = agents.filter((a) => a.team_id === activeTeamId && a.status === 'active');
        setAgentSnapshot({
          contextKey,
          names: Object.fromEntries(currentAgents.map((a) => [a.agent_id, a.name])),
          owned: currentAgents
            .filter((a) => a.owner_user_id === ownerUserId)
            .map((a) => ({ id: a.agent_id, name: a.name })),
        });
      })
      .catch((err) => {
        if (cancelled) return;
        // agent 加载失败不致命（列表 fallback 显示 agent_id），但仍给出提示。
        tea.notify.error(err?.message || t('skills.notify.loadAgentsFailed'));
        setAgentSnapshot(null);
      })
      .finally(() => {
        if (!cancelled) setAgentsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTeamId, ownerUserId, contextKey]);

  const [loading, setLoading] = useState(false);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [showFork, setShowFork] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [exportLoading, setExportLoading] = useState(false);
  // team tab 下每条 skill 的 visibility（从 meta_assets 拿），列表徽章展示用。
  // key = skill_id（=asset_id）。fixed tab 不填。
  const [visibilityMap, setVisibilityMap] = useState<Record<string, Asset['visibility']>>({});
  // asset/update 的乐观锁版本（asset 版本，不是 skill 版本）。
  const [assetVersionMap, setAssetVersionMap] = useState<Record<string, number>>({});

  // Request generation remains separate: same-owner session replacement must
  // still invalidate in-flight responses and retained refresh callbacks.
  const viewKey = JSON.stringify([contextKey, myUserId, skillSessionKey(auth), tab, authAgentId, actorAgentId]);
  const currentViewRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentViewRef.current = viewKey;
    return () => { currentViewRef.current = null; };
  }, [viewKey, auth]);
  const isViewCurrent = useCallback(() => currentViewRef.current === viewKey &&
    skillSessionCurrent(auth) && useBackendStore.getState().activeTeamId === activeTeamId,
    [viewKey, auth, activeTeamId]);
  const [loadedViewKey, setLoadedViewKey] = useState('');
  const [loadedGeneration, setLoadedGeneration] = useState(0);
  const mutationFlights = useRef(new Map<string, object>());
  const assetMetadata = useRef(new Map<string, Asset>());
  const [assetStatusMap, setAssetStatusMap] = useState<Record<string, Asset['status']>>({});
  const visibleSkills = loadedViewKey === viewKey ? skills : [];

  // ── 按需 skill 详情缓存 ──
  // team tab 列表数据源是 asset/list-accessible，不含 skill 数据面的
  // version / owner_agent_id；不再对每条 skill 并发 N 次 getSkill()，
  // 改为用户选中后才按需拉取并写入此缓存。
  const {
    applyCachedDetail,
    preload: preloadSkillDetail,
    cacheVersion,
    invalidate: invalidateDetail,
  } = useSkillDetailCache(activeTeamId, myUserId, actorAgentId || undefined, tab === 'fixed' ? 'management' : 'ordinary');

  const handleDetailInvalidated = useCallback(() => {
    if (!isViewCurrent()) return;
    // Evict the entire originating detail-cache context, without retrying a read.
    invalidateDetail();
  }, [isViewCurrent, invalidateDetail]);

  // 对 skills 列表应用缓存：已拉过的 skill 更新为真实 version / owner_agent_id。
  const skillsWithCache = useMemo(
    () => visibleSkills.map((s) => applyCachedDetail(s)),
    [skills, cacheVersion, loadedViewKey, viewKey, applyCachedDetail],
  );

  // 选中某条 skill 时按需预拉其数据面详情（幂等，已缓存则跳过）。
  // 不做列表级批量预取：有多少 skill 就发多少次 getSkill() 太浪费，
  // 详情只在用户点开时按需加载。
  useEffect(() => {
    if (loadedViewKey === viewKey && selectedSkillId &&
      !(visibilityMap[selectedSkillId] === 'team' && assetStatusMap[selectedSkillId] && !isSkillPublished(assetStatusMap[selectedSkillId])) &&
      skills.some((s) => s.skill_id === selectedSkillId)) void preloadSkillDetail(selectedSkillId);
  }, [selectedSkillId, preloadSkillDetail, loadedViewKey, viewKey, skills, visibilityMap, assetStatusMap]);

  // ============================
  // Data fetching
  // ============================

  // 请求序号防竞态：快速切换 tab/agent 时，先发的请求可能后返回，
  // 旧 tab 的数据会覆盖新 tab 的数据。
  const refreshSeqRef = useRef(0);


  const refresh = useCallback(async () => {
    // Reject retained callbacks, but allow the current unauthenticated view to
    // clear old state. Authentication gates dispatch, not logout cleanup.
    if (currentViewRef.current !== viewKey || useAuthStore.getState().auth !== auth ||
      useBackendStore.getState().activeTeamId !== activeTeamId) return;
    // Invalidate previous requests even when the next context is not ready.
    const seq = ++refreshSeqRef.current;
    const isCurrent = () => seq === refreshSeqRef.current && isViewCurrent();
    invalidateDetail();
    assetMetadata.current.clear();
    setAssetStatusMap({});
    setDeleteLoading(false); setExportLoading(false);
    setSkills([]);
    setVisibilityMap({});
    setAssetVersionMap({});
    setLoadedViewKey('');
    if (!isViewCurrent() || !activeTeamId || !myUserId || (tab === 'fixed' && !authAgentId)) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      if (tab === 'team') {
        // 团队资产 tab 语义：**只显示共享的（visibility=team） skill**，
        // 私密 skill（包括自己 owner 的）都不出现在这里。自己的私密去
        // "我的资产分配" tab 查看和管理。
        //
        // 数据源（服务端严格过滤，抓包也拿不到不该看的）：
        //   asset/list-accessible + visibility='team'
        //     → 内核 SQL 层直接过滤 private，HTTP 响应体里根本不包含别人的
        //       private，也不包含自己的 private，安全。
        //
        // 为什么不调 skill/list：
        //   数据面 skill/list 没有 visibility 概念，会把别人的 private 一并
        //   返回（虽然内核 permission-checker 后续会拦截读取，但列表响应
        //   仍会带回 name/owner 等元信息，前端过滤 = 数据已泄露）。
        //
        // 按需加载 version / owner_agent_id：
        //   asset 表无这两个字段；旧实现在此处对每条 skill 并发 N 次
        //   getSkill()（N+1），用户还没点开任何一条就把全部详情拉回来。
        //   现在先用 asset 默认值渲染，version/owner_agent_id 等用户选中
        //   后才由 useSkillDetailCache 按需拉取并写入缓存。
        const accessibleResponse = await assetsApi.listAccessible(activeTeamId, {
          asset_type: 'skill',
          action: 'read',
          visibility: 'team',
        });
        if (!isCurrent()) return; // 已被后续请求取代
        const accessible = accessibleResponse.filter((a) => isSkillPublished(a.status));
        const visMap: Record<string, Asset['visibility']> = {};
        const verMap: Record<string, number> = {};
        for (const a of accessible) { visMap[a.asset_id] = a.visibility; verMap[a.asset_id] = a.version; }
        const toMs = (iso: string): number => new Date(iso).getTime();
        const items: SkillSummary[] = accessible.map((a) => ({
          skill_id: a.asset_id,
          name: a.name,
          description: a.description ?? '',
          version: a.version ?? 1,
          is_head: true,
          status: a.status === 'archived' ? 'archived' : 'active',
          owner_user_id: a.owner_user_id,
          owner_agent_id: '',
          team_id: a.team_id,
          task_id: '',
          created_at_ms: toMs(a.created_at),
          updated_at_ms: toMs(a.updated_at),
        })) as SkillSummary[];
        // 不再额外等待；直接用 asset 默认值渲染，缓存命中后自动更新。
        setSkills(items);
        setVisibilityMap(visMap);
        setAssetVersionMap(verMap);
        for (const a of accessible) assetMetadata.current.set(a.asset_id, a);
        setAssetStatusMap(Object.fromEntries(accessible.map((a) => [a.asset_id, a.status])));
      } else {
        // 固定资产 = 指定 agent 拥有（owner）的 skill；这一 tab 侧重"某 agent 装备了什么"，
        // 由 owner 权限判定即可，不再叠加 visibility 过滤（agent owner 一定能看到自己的 skill）。
        // meta_assets 主表，与 assetsApi.update 写入同源，读写一致。
        if (!selectedAgent) {
          if (!isCurrent()) return;
          setSkills([]);
          setVisibilityMap({});
          setAssetVersionMap({});
        } else {
          // visibility 徽章数据源：只拿**当前用户 owner** 的 skill 资产。
          //   fixed tab 列表 = selectedAgent 拥有的 skill，而 selectedAgent 只可能
          //   是当前用户 owner 的 agent（teamAgents 已按 owner_user_id === myUserId
          //   过滤），故这些 skill 的 owner_user_id 必然是 myUserId。
          //
          // 为什么用 asset/list + owner_user_id 而非 asset/list-accessible：
          //   - list-accessible 会遍历**团队全量** skill 资产并逐条跑
          //     checkAssetPermission（N+1）；团队合并后资产暴涨 → 明显变慢。
          //   - asset/list 走纯 SQL WHERE 直查，无逐条权限检查；配合
          //     owner_user_id 把范围收敛到「我 owner 的 skill」，量级与合并前一致。
          //   - asset/list 不做 visibility 过滤，返回同时含 team / private，
          //     徽章语义完整（owner 本就应看到自己全部可见性的 skill）。
          //
          // myUserId 缺失（未登录 / session 异常）时**不**降级为无 owner 过滤的
          // 全量查询：asset/list 无 ACL，不带 owner_user_id 会把整个 team 的
          // skill 元信息拉回响应体（信息暴露 + 慢），得不偿失。此时徽章留空
          // （toggle 处对 undefined 已按 private 兜底），列表本身不受影响。
          const [ownedAssets, bindings] = await Promise.all([
            assetsApi.list(activeTeamId,{asset_type:'skill',owner_user_id:myUserId}),
            agentsApi.getAssets(authAgentId,false),
          ]);
          if (!isCurrent()) return;
          const bound = new Set(bindings.filter(b=>b.asset_type === 'skill').map(b=>b.asset_id));
          const selectedAssets = ownedAssets.filter(a=>a.owner_user_id === myUserId && bound.has(a.asset_id) &&
            ['active','approved','draft','candidate','rejected'].includes(a.status));
          // Assets have no owner_agent_id. Confirm native identity; binding alone can be an allocation.
          const native = await Promise.all(selectedAssets.map(a=>getSkill({skill_id:a.asset_id,user_id:myUserId,
            team_id:activeTeamId,agent_id:authAgentId,management_mode:'management'})));
          const selectedNative = native.filter(row=>row.owner_user_id === myUserId && row.owner_agent_id === authAgentId);
          if (!isCurrent()) return; // 已被后续请求取代
          const vm: Record<string, Asset['visibility']> = {};
          const ownedVer: Record<string, number> = {};
          for (const a of selectedAssets) { vm[a.asset_id] = a.visibility; ownedVer[a.asset_id] = a.version; }
          setSkills(selectedNative);
          setVisibilityMap(vm);
          setAssetVersionMap(ownedVer);
          for (const a of selectedAssets) assetMetadata.current.set(a.asset_id, a);
          setAssetStatusMap(Object.fromEntries(selectedAssets.map((a) => [a.asset_id, a.status])));
        }
      }
    } catch (err) {
      if (!isCurrent()) return;
      tea.notify.error(err);
      setSkills([]);
      setVisibilityMap({});
      setAssetVersionMap({});
    } finally {
      if (isCurrent()) { setLoadedViewKey(viewKey); setLoadedGeneration(seq); setLoading(false); }
    }
  }, [tab, authAgentId, activeTeamId, myUserId, viewKey, auth, isViewCurrent, invalidateDetail]);

  // 同步 selectedAgent 到 teamAgents：
  //   - 切换 team 后，老 selectedAgent 可能已不在新 team 内，需要重置；
  //   - 首次渲染时也要给 selectedAgent 一个默认值。
  useEffect(() => {
    if (teamAgents.length === 0) {
      if (selectedAgent) setSelectedAgent('');
      return;
    }
    if (!selectedAgent || !teamAgents.some((a) => a.id === selectedAgent)) {
      setSelectedAgent(teamAgents[0].id);
    }
  }, [teamAgents, selectedAgent]);

  // Readiness is part of refresh identity; no dedupe key can suppress a retry
  // after the owned-agent snapshot arrives or the authenticated session changes.
  useEffect(() => {
    void refresh();
    return () => { ++refreshSeqRef.current; };
  }, [refresh]);

  // Closing a native picker emits focus and resumes the same authenticated
  // owner. Never close dialogs merely because requests/revalidation restarted.
  const previousUiScopeRef = useRef({ contextKey, tab, agent: selectedAgent });
  useEffect(() => {
    const previous = previousUiScopeRef.current;
    const ownerOrTabChanged = previous.contextKey !== contextKey || previous.tab !== tab;
    // Empty is a readiness transition, not an intentional Agent switch.
    const agentChanged = !!previous.agent && !!selectedAgent && previous.agent !== selectedAgent;
    if (ownerOrTabChanged || agentChanged) {
      setSelectedSkillId(null);
      setShowImport(false);
      setShowFork(false);
    }
    previousUiScopeRef.current = {
      contextKey, tab,
      agent: ownerOrTabChanged ? selectedAgent : (selectedAgent || previous.agent),
    };
  }, [contextKey, tab, selectedAgent]);

  // 选中项不在列表里时清空选中。
  // 跳过 loading 中间态：refresh 会先 setSkills([]) 再重新拉取，
  // 若在清空瞬间就判断会把选中误置空（编辑保存后刷新会丢失当前选中）。
  // 等刷新完成（loading=false）、列表填充后再判断，选中项仍在则保留。
  useEffect(() => {
    if (loading || loadedViewKey !== viewKey) return;
    if (selectedSkillId && !skillsWithCache.find((s) => s.skill_id === selectedSkillId)) {
      setSelectedSkillId(null);
    }
  }, [skillsWithCache, selectedSkillId, loading, loadedViewKey, viewKey]);

  const selectedSkill = useMemo(
    () =>
      selectedSkillId
        ? (skillsWithCache.find((s) => s.skill_id === selectedSkillId) ?? null)
        : null,
    [selectedSkillId, skillsWithCache],
  );

  // ============================
  // Delete handler
  // ============================

  // Both native skill and metadata CAS are read under the originating actor.
  const canMutate = useCallback((skill: SkillSummary) => isViewCurrent() &&
    loadedViewKey === viewKey && loadedGeneration === refreshSeqRef.current &&
    skill.owner_user_id === myUserId && skill.team_id === activeTeamId &&
    visibleSkills.some((item) => item.skill_id === skill.skill_id),
    [isViewCurrent, loadedViewKey, viewKey, loadedGeneration, myUserId, activeTeamId, visibleSkills]);
  const rememberAsset = useCallback((asset: Asset) => {
    assetMetadata.current.set(asset.asset_id, asset);
    setVisibilityMap((prev) => ({ ...prev, [asset.asset_id]: asset.visibility }));
    setAssetVersionMap((prev) => ({ ...prev, [asset.asset_id]: asset.version }));
    setAssetStatusMap((prev) => ({ ...prev, [asset.asset_id]: asset.status }));
  }, []);
  const validAsset = (asset: Asset, id: string) => asset?.asset_id === id &&
    asset.team_id === activeTeamId && asset.owner_user_id === myUserId &&
    asset.asset_type === 'skill' && Number.isInteger(asset.version) && asset.version > 0;
  const handleDelete = useCallback(async (skill: SkillSummary) => {
    if (!canMutate(skill) || mutationFlights.current.has(skill.skill_id)) return;
    const token = {}; const generation = refreshSeqRef.current;
    const valid = () => canMutate(skill) && generation === refreshSeqRef.current;
    mutationFlights.current.set(skill.skill_id, token);
    // Generated once per user action. UNKNOWN outcomes must never be retried here.
    setDeleteLoading(true);
    try {
      const operationId = crypto.randomUUID();
      const full = await getSkill({ management_mode: tab === 'fixed' ? 'management' : 'ordinary', skill_id: skill.skill_id, user_id: myUserId,
        team_id: activeTeamId!, agent_id: actorAgentId || undefined,
        include_content: false, include_manifest: false });
      if (!valid()) return;
      const asset = await assetsApi.get(skill.skill_id);
      if (!valid()) return;
      if (!validAsset(asset, skill.skill_id) || !full.owner_agent_id ||
        full.owner_user_id !== myUserId || full.team_id !== activeTeamId ||
        !Number.isInteger(full.version) || full.version < 1) throw new Error(t('skills.notify.freshMetadataRequired'));
      await deleteSkillV3({ user_id: myUserId, team_id: activeTeamId!,
        agent_id: full.owner_agent_id, skill_id: skill.skill_id,
        expected_version: full.version, expected_asset_version: asset.version,
        operation_id: operationId });
      if (!valid()) return;
      invalidateDetail(skill.skill_id);
      if (selectedSkillId === skill.skill_id) setSelectedSkillId(null);
      tea.notify.success(t('skills.notify.deleted', { name: skill.name }));
      void refresh();
    } catch (err) { if (valid()) { tea.notify.error(err); void refresh(); } }
    finally {
      if (mutationFlights.current.get(skill.skill_id) === token) mutationFlights.current.delete(skill.skill_id);
      if (valid()) setDeleteLoading(false);
    }
  }, [canMutate, selectedSkillId, refresh, activeTeamId, myUserId, actorAgentId, invalidateDetail, t, tab]);

  // ============================
  // Export handler
  // ============================

  const handleExport = useCallback(async () => {
    const exportSkillId = selectedSkillId;
    if (!exportSkillId || !isViewCurrent() || loadedGeneration !== refreshSeqRef.current) return;
    const generation = refreshSeqRef.current;
    const valid = () => isViewCurrent() && generation === refreshSeqRef.current;
    setExportLoading(true);
    try {
      const result = await exportSkill({
        management_mode: tab === 'fixed' ? 'management' : 'ordinary',
        user_id: myUserId,
        team_id: activeTeamId ?? '',
        agent_id: actorAgentId || undefined,
        skill_id: exportSkillId,
      });
      if (!valid()) return;
      // base64 → Blob → download
      const byteChars = atob(result.zip_base64);
      const byteNums = new Array(byteChars.length);
      for (let i = 0; i < byteChars.length; i++) {
        byteNums[i] = byteChars.charCodeAt(i);
      }
      const blob = new Blob([new Uint8Array(byteNums)], { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = result.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      if (result.warnings.length > 0) {
        tea.notify.warning(t('skills.export.partial', { warnings: result.warnings.join('; ') }));
      }
    } catch (err: unknown) {
      if (!valid()) return;
      if (tab === "fixed") {
        // Destroy the originating pane and all its held request channels. No
        // failed protected export may leave an apparently trusted old detail.
        invalidateDetail(); setSelectedSkillId(null); setExportLoading(false);
      }
      const errorName = err instanceof Error ? err.name : '';
      const msg =
        errorName === 'AbortError' || errorName === 'TimeoutError'
          ? t('skills.export.timeout')
          : (err instanceof Error ? err.message : String(err));
      tea.notify.error({ description: msg });
    } finally {
      if (valid()) setExportLoading(false);
    }
  }, [selectedSkillId, activeTeamId, myUserId, actorAgentId, isViewCurrent, loadedGeneration, tab, invalidateDetail]);

  // ============================
  // Visibility toggle (shared/private)
  // ============================
  // 共享/私密切换：原「个人资产」tab 的能力，迁到「Agent 资产(fixed)」tab 的资产项上，
  // 仅 owner 可切（SkillsPanel 渲染处按 owner_user_id 判断）。skill_id === asset_id。
  const handleToggleVisibility = useCallback(async (skill: SkillSummary, scope: 'team' | 'private') => {
    if (!canMutate(skill) || mutationFlights.current.has(skill.skill_id)) return;
    const token = {}; const generation = refreshSeqRef.current;
    const valid = () => canMutate(skill) && generation === refreshSeqRef.current;
    mutationFlights.current.set(skill.skill_id, token);
    try {
      let asset = assetMetadata.current.get(skill.skill_id);
      if (!asset || !validAsset(asset, skill.skill_id)) {
        asset = await assetsApi.get(skill.skill_id);
        if (!valid()) return;
        if (!validAsset(asset, skill.skill_id)) throw new Error(t('skills.notify.freshMetadataRequired'));
        rememberAsset(asset);
      }
      if (!valid() || asset.visibility === scope) return;
      const updated = await assetsApi.setVisibility(skill.skill_id, asset.version, scope);
      if (!valid()) return;
      if (!validAsset(updated, skill.skill_id)) throw new Error(t('skills.notify.freshMetadataRequired'));
      // Only the authoritative Asset supplies version, visibility and governance status.
      rememberAsset(updated);
      invalidateDetail(skill.skill_id);
      if (updated.visibility === 'team' && !isSkillPublished(updated.status)) {
        tea.notify.warning(t('skills.notify.sharingPendingReview'));
      }
    } catch (err) {
      if (!valid()) return;
      tea.notify.error(err);
      // Refresh metadata after CAS/other failures. Never blindly retry a mutation.
      assetMetadata.current.delete(skill.skill_id);
      setAssetVersionMap((prev) => { const next = { ...prev }; delete next[skill.skill_id]; return next; });
      try {
        const fresh = await assetsApi.get(skill.skill_id);
        if (valid() && validAsset(fresh, skill.skill_id)) rememberAsset(fresh);
      } catch { /* Next user action must fetch fresh authority. */ }
    } finally {
      if (mutationFlights.current.get(skill.skill_id) === token) mutationFlights.current.delete(skill.skill_id);
    }
  }, [canMutate, rememberAsset, invalidateDetail, t]);

  // 列表加载态（供左侧 AssetListPanel 使用）。
  // fixed tab 依赖 agent，需覆盖三段"数据未就绪"期，否则会先闪空态：
  //   1) agentsLoading：agent 列表请求中
  //   2) teamAgents 已就绪但 selectedAgent 尚未由 effect 设定的 gap
  //   3) loading：按 agent 拉 skill 列表请求中
  // team tab 不依赖 agent，直接用 skill 列表 loading。
  const listLoading =
    tab === 'fixed'
      ? agentsLoading || loading || (teamAgents.length > 0 && !selectedAgent)
      : loading;

  return {
    // context
    viewScopeKey: viewKey,
    isViewCurrent,
    assetStatusMap,
    assetVersionMap,
    detailPendingReview: !!selectedSkillId && visibilityMap[selectedSkillId] === 'team' &&
      !!assetStatusMap[selectedSkillId] && !isSkillPublished(assetStatusMap[selectedSkillId]),
    activeTeam,
    activeTeamId,
    myUserId,
    teamAgents,
    agentNameMap,
    // state
    tab,
    setTab,
    selectedAgent: authAgentId,
    actorAgentId,
    setSelectedAgent,
    skills: visibleSkills,
    loading: listLoading,
    selectedSkillId: loadedViewKey === viewKey ? selectedSkillId : null,
    setSelectedSkillId,
    showImport,
    setShowImport,
    showFork,
    setShowFork,
    deleteLoading,
    exportLoading,
    visibilityMap,
    // cache
    handleDetailInvalidated,
    skillsWithCache,
    preloadSkillDetail,
    applyCachedDetail,
    cacheVersion,
    // handlers
    refresh,
    handleDelete,
    handleExport,
    handleToggleVisibility,
    selectedSkill,
  };
}

export type SkillsStore = ReturnType<typeof useSkillsPanel>;
