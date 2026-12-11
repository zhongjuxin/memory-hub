import { nativeSkillInitialRef, type NativeSkillInitialBinding, type NativeSkillWriteFence } from "../../core/skill/skill-publication.js";
import { createHash, type KeyObject } from "node:crypto";
import { verifyInitialPublicationProof, type InitialPublicationProof, type InitialPublicationClaim } from "./private-wiki-initial-proof.js";
/**
 * MetadataService — 元数据业务编排层。
 *
 * 对应设计文档 §2 / §7 / §10。在 IMetadataStore 之上叠加业务约束：
 *   - createAgent/createTask/createAsset 校验 team 存在
 *   - createTask linkAgents 校验 agent 同 team
 *   - setAgentFixedAssets 用 canBindAsset 校验 visibility
 *   - listAgentFixedAssetsWithDetail 聚合 agent + 详情 +（可选）visibility 过滤 + touchUsage
 *   - checkAssetPermission 懒加载 ACL（角色默认覆盖时不查表）
 *   - user_key 生成/刷新
 *
 * 不感知具体后端（SQLite / MongoDB），保证存储可切换。
 */

import { DuplicateUserKeyError, type IMetadataStore, type WorkerFenceContext } from "../store/interface.js";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { SqliteMetadataStore } from "../store/sqlite-adapter.js";
// UserSessionDefaultService (v3.3): 值 import, 用于 MetadataService.userSessionDefault
// 懒初始化。循环 import 风险: 该 service 回头 import MetadataError (值) + MetadataService
// (类型), MetadataError 是本模块的 class, 顶层 class 声明在 import 之前已完成 hoisting,
// 真实实例化只发生在 Router 调用时, 届时所有模块已完成初始化, 不会 ReferenceError。
import { UserSessionDefaultService as UserSessionDefaultServiceCtor } from "./user-session-default-service.js";
import {
  checkPermission,
  canBindAsset,
  roleDefaultCovers,
  type PermCheckResult,
  type PermCheckLogger,
} from "./permission-checker.js";
import {
  maskUserKey, maskKeyValue, isUserKeyExpired, DEFAULT_MAX_ACTIVE_USER_KEYS,
} from "../utils/user-key.js";
import {
  lookupMemorySystemUser,
  isMemorySystemUserKey,
  toMemorySystemVerifyUser,
  type MemorySystemUserConfig,
} from "../system-user.js";
import { resolveUserId } from "./resolve-user-id.js";
import type { V3AuthContext } from "../router/auth.js";
import { DEFAULT_INSTANCE_ID, DEFAULT_AUTH_PROVIDER } from "../constants.js";
import {
  canManageUsers,
  canViewUser,
  filterVisibleUsers,
  isSystemAdminUser,
  toPublicUser,
} from "./user-visibility.js";
import type {
  UserEntity,
  UserPublic,
  UserKeyEntity,
  UserKeyPublic,
  UserKeyCreated,
  TeamEntity,
  TeamMemberEntity,
  TeamMemberView,
  AgentEntity,
  TaskEntity,
  TaskAgentEntity,
  ParticipationLogEntity,
  AppendParticipationLogInput,
  ParticipationLogFilter,
  AssetEntity,
  FixedAssetBindingEntity,
  AgentFixedAssetSummary,
  AgentFixedAssetSummaryResult,
  FixedAssetTypeCounts,
  SummarizeAgentFixedAssetsParams,
  AclEntity,
  CreateUserInput,
  InitAdminInput,
  InitAdminResult,
  CreateUserApiResult,
  CreateTeamInput,
  AddTeamMemberInput,
  CreateAgentInput,
  CreateTaskInput,
  CreateAssetInput,
  FixedAssetBindingInput,
  GrantAclInput,
  AgentFilter,
  TaskFilter,
  AssetFilter,
  BatchDeleteResult,
  AssetType,
  AssetVisibility,
  AssetStatus,
  InjectionMode,
  Permission,
  UserType,
  PaginatedResult,
  PaginationParams,
  InstanceUserListFilter,
  UserListFilter,
  InstanceUpstreamConfigEntity,
  InstanceUpstreamConfigFilter,
  CreateInstanceUpstreamGroupInput,
  UpdateInstanceUpstreamGroupInput,
  ToggleInstanceUpstreamGroupInput,
  DeleteInstanceUpstreamGroupInput,
  SupportedAgent,
  GroupType,
  UpstreamMode,
} from "../types.js";
import {
  DEFAULT_GROUP_NAME,
  EXTRACTION_GROUP_NAME,
  InstanceUpstreamWriteConflictError,
} from "../types.js";
import { formatListResult, paginateArray, resolvePagination, wrapPaginated, DEFAULT_PAGINATION } from "../pagination.js";
import { generateId, ID_PREFIX } from "../utils/id-generator.js";
import { buildChatMemoryAssetId, resolveChatMemoryAgentId } from "../utils/chat-memory-asset.js";

/** Opaque binding, created only from the captured verified caller and ordered request. */
export interface TaskImportOperation {
  operationId: string;
  bindingJson: string;
}

export interface TaskImportReceiptResult {
  created: Array<{ external_id: string; task_id: string }>;
  failed: Array<{ external_id: string; error: string }>;
}

// ── 默认 Agent / Team 常量 ──

const DEFAULT_TEAM_NAME = "default-team";
const DEFAULT_TEAM_DESCRIPTION = "系统初始化时自动创建的默认团队，用于存放默认助手";

const DEFAULT_AGENT_NAME = "default-agent";
const DEFAULT_AGENT_DESCRIPTION = "默认助手，可处理通用开发任务与日常协作。";

// prompt 拼接格式与前端手动创建 Agent 完全一致：
// [card.rolePrompt, card.rulesPrompt].filter(Boolean).join('\n\n')
const DEFAULT_AGENT_ROLE_PROMPT = "";
const DEFAULT_AGENT_RULES_PROMPT = "";
const DEFAULT_AGENT_PROMPT = [DEFAULT_AGENT_ROLE_PROMPT, DEFAULT_AGENT_RULES_PROMPT]
  .filter(Boolean)
  .join("\n\n");

// metadata_json 存储拆分后的 role_prompt / rules_prompt，
// 与前端 writeAgentUiMeta / readAgentUiMeta 的 "ui" namespace 格式一致，
// 保证 Agent 详情页「角色定位 prompt」和「规则固定 prompt」分开显示。
const DEFAULT_AGENT_METADATA_JSON = JSON.stringify({
  ui: {
    role_prompt: DEFAULT_AGENT_ROLE_PROMPT,
    rules_prompt: DEFAULT_AGENT_RULES_PROMPT,
  },
});

/** 业务校验错误，带可映射到 HTTP 状态的 code。 */
export class MetadataError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    /**
     * 可选:结构化 detail,会带进 envelope response 供前端渲染
     * (如 AGENTS_OVERLAP 的 conflict_groups 列表, DEFAULT_GROUP_IMMUTABLE_FIELDS 的 rejected_fields)。
     */
    public readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MetadataError";
  }
}

/**
 * 清空某个 (team, agent) 的 chat_memory 内容（L0/L1/L2/L3 + 向量 + 文件）。
 *
 * 由 gateway 装配处实现并注入（见 MetadataService.setChatMemoryContentCleaner），
 * 因为内容存放在 IMemoryStore / StorageAdapter，不在 metadata store 里。
 */
export type ChatMemoryContentCleaner = (params: {
  teamId: string;
  agentId: string;
}) => Promise<void>;

/** Detect unique constraint violation (SQLite UNIQUE or MongoDB E11000) on a specific column. */
function isUniqueViolation(err: unknown, column?: string): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  if (/UNIQUE constraint failed/.test(msg)) {
    return column ? msg.includes(column) : true;
  }
  if ((err as any).code === 11000) {
    if (!column) return true;
    const kp = (err as any).keyPattern;
    return kp ? column in kp : msg.includes(column);
  }
  return false;
}

export interface AgentBasicData {
  agent_id: string;
  team_id: string;
  owner_user_id: string;
  prompt: string | null;
  visibility: AssetVisibility;
  status: string;
}

export interface AgentAssetView {
  asset_id: string;
  asset_type: AssetType;
  name: string;
  description: string | null;
  status: AssetStatus;
  visibility: AssetVisibility;
  injection_mode: InjectionMode;
  priority: number;
  created_at: string;
}

export interface ListWithDetailParams {
  agent_id: string;
  apply_visibility_filter?: boolean;
  touch_usage?: boolean;
  limit?: number;
  offset?: number;
  /** 可选类型过滤：只返回列表中匹配的 asset_type；省略 / 空数组 = 不过滤。 */
  asset_types?: Array<"skill" | "llm_wiki" | "code_graph" | "chat_memory">;
}

export interface AgentFixedAssetDetailResult {
  agent: AgentBasicData;
  items: AgentAssetView[];
  total: number;
  limit: number;
  offset: number;
}

export interface CheckPermissionParams {
  user_id?: string;
  user_key?: string;
  asset_id: string;
  action: Permission;
  agent_id?: string;
}

export interface ListAccessibleAssetsParams {
  user_id?: string;
  user_key?: string;
  team_id?: string;
  action?: Permission;
  asset_type?: AssetType;
  agent_id?: string;
  /**
   * 可选的 visibility 白名单，用于在权限判定后再做二次过滤。
   * 例：`["team"]` = 只返回团队可见的（管控页"团队资产"tab 用）；
   * 不传 = 返回所有可访问的（含自己的 private）。
   * 目的：让前端从 HTTP 响应上就拿不到不需要的数据（安全 + 减小载荷）。
   */
  visibility?: AssetEntity["visibility"] | AssetEntity["visibility"][];
  limit?: number;
  offset?: number;
}

const FILTERED_STATUSES: AssetStatus[] = ["archived", "deprecated", "rejected", "failed"];

export interface MetadataQuotaLimits {
  maxUsersPerInstance: number;
  maxTeamsPerInstance: number;
}

export const DEFAULT_METADATA_QUOTA_LIMITS: MetadataQuotaLimits = {
  maxUsersPerInstance: 500,
  maxTeamsPerInstance: 100,
};

export class MetadataService {
  private readonly quota: MetadataQuotaLimits;
  private readonly memorySystemUser?: MemorySystemUserConfig;
  private _configParams?: import("./config-param-service.js").IConfigParamService;
  private _userSessionDefault?: import("./user-session-default-service.js").IUserSessionDefaultService;

  /**
   * 进程内 LRU 缓存：已确认（在 store 里存在的） chat_memory 资产 id 集合。
   *
   * 命中即可跳过 getAssetById + createAsset + addAgentFixedAsset 三次 DB 往返。
   * 未命中就走完整 ensure 流程，成功后写入缓存。跨进程/多 pod 时各自维护自己
   * 的 LRU —— 一致性由 store 主键约束保证。
   *
   * 用 Map 的插入序 + 达到上限时淘汰最老项。达不到严格 LRU（不做 touch），
   * 但对于这个"只写一次、后续都命中"的场景足够：一旦确认存在，条目要么持续
   * 命中要么被更新的 team+agent 挤走再重新走一遍 DB —— 冷淘汰的代价只是一次
   * 数据库查询。maxSize 由 CHAT_MEMORY_ENSURE_CACHE_SIZE 控制。
   */
  private readonly ensuredChatMemoryAssets = new Map<string, true>();
  private static readonly CHAT_MEMORY_ENSURE_CACHE_SIZE = 4096;

  /**
   * skill 资产登记的进程内 LRU：key = skill_id（即 asset_id）。
   * 语义与 ensuredChatMemoryAssets 一致，短路 ensureSkillAsset 的重复 create+bind。
   */
  private readonly ensuredSkillAssets = new Map<string, true>();
  private nativeSkillPublicationAuthority?: () => Promise<((assetId: string, managementAsset?: Pick<AssetEntity,"asset_id"|"team_id"|"owner_user_id"|"visibility"|"content_ref">) => { native_version: number; content_ref: string; write_reserved: boolean; owner_agent_id?: string; owner_user_id?: string; team_id?: string }) | null>;

  setNativeSkillPublicationAuthority(resolve: () => Promise<((assetId: string, managementAsset?: Pick<AssetEntity,"asset_id"|"team_id"|"owner_user_id"|"visibility"|"content_ref">) => { native_version: number; content_ref: string; write_reserved: boolean; owner_agent_id?: string; owner_user_id?: string; team_id?: string }) | null>): void {
    this.nativeSkillPublicationAuthority = resolve;
  }
  private static readonly SKILL_ENSURE_CACHE_SIZE = 4096;

  /** 由 gateway 注入的 chat_memory 内容清理器；未注入时归档只删资产不清内容。 */
  private _chatMemoryContentCleaner?: ChatMemoryContentCleaner;

  constructor(
    private readonly store: IMetadataStore,
    private readonly instanceId: string = DEFAULT_INSTANCE_ID,
    private readonly logger: PermCheckLogger = { debug: () => {} },
    quotaLimits?: Partial<MetadataQuotaLimits>,
    memorySystemUser?: MemorySystemUserConfig,
  ) {
    this.quota = { ...DEFAULT_METADATA_QUOTA_LIMITS, ...quotaLimits };
    this.memorySystemUser = memorySystemUser;
  }

  get scopedInstanceId(): string {
    return this.instanceId;
  }

  get configParams(): import("./config-param-service.js").IConfigParamService {
    if (!this._configParams) {
      throw new Error("ConfigParamService not initialized. Call setConfigParamService() after store.init().");
    }
    return this._configParams;
  }

  setConfigParamService(svc: import("./config-param-service.js").IConfigParamService): void {
    this._configParams = svc;
  }

  // ── UserSessionDefault (v3.3) ──
  //
  // 用户级 session 默认 (team, agent, task) 三元组。
  //
  // 懒初始化: UserSessionDefaultService 自包含 (只依赖 store + 本 metaService),
  // 不需要外部装配。首次访问 .userSessionDefault 时才创建 —— 避免构造期触发
  // 循环 import 执行序问题 (该 service 内部 import { MetadataError } 回本模块)。
  get userSessionDefault(): import("./user-session-default-service.js").IUserSessionDefaultService {
    if (!this._userSessionDefault) {
      this._userSessionDefault = new (UserSessionDefaultServiceCtor as unknown as new (
        store: IMetadataStore, svc: MetadataService,
      ) => import("./user-session-default-service.js").IUserSessionDefaultService)(
        this.store, this,
      );
    }
    return this._userSessionDefault;
  }

  /**
   * 注入「chat_memory 内容清理器」。
   *
   * 为什么用可选钩子而不是直接依赖 store：metadata 层只持有 IMetadataStore
   * （元数据），拿不到 IMemoryStore / StorageAdapter（L0–L3 内容）。归档
   * Agent 时要顺带删掉它的记忆内容，就需要由gateway 装配处把清理能力注入
   * 进来 —— 与 setConfigParamService 同一模式，保持依赖方向不反转。
   *
   * 未注入时 archiveAgent 退化为原行为（只删资产，不清内容），因此
   * 单测/ 迁移脚本等不装配该钩子的场景不受影响。
   */
  setChatMemoryContentCleaner(cleaner: ChatMemoryContentCleaner): void {
    this._chatMemoryContentCleaner = cleaner;
  }

  /** memory 静态 key 仅用于 auth/verify body，不可作 Header 鉴权。 */
  isConfiguredMemorySystemUserKey(userKey: string): boolean {
    return isMemorySystemUserKey(userKey, this.memorySystemUser);
  }

  private pag(input: { limit?: number; offset?: number }): PaginationParams {
    return resolvePagination(input);
  }

  private async allAclRecords(assetId: string): Promise<AclEntity[]> {
    const out: AclEntity[] = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const page = await this.store.listAclByAsset(assetId, { limit, offset });
      out.push(...page.items);
      if (offset + page.items.length >= page.total) break;
      offset += limit;
    }
    return out;
  }

  /** internal：按实例分页列出用户（含 system_admin，不脱敏）。 */
  async listUsersByInstance(
    instanceId: string,
    pagination: PaginationParams,
    filter?: InstanceUserListFilter,
  ): Promise<PaginatedResult<UserEntity>> {
    void instanceId;
    const page = await this.store.listUsers(pagination, filter);
    return formatListResult(page, pagination);
  }

  /** 校验用户存在，否则抛 not_found。 */
  private async requireUser(userId: string): Promise<UserEntity> {
    const user = await this.getUserById(userId);
    if (!user) throw new MetadataError("user_not_found", `user not found: ${userId}`);
    return user;
  }

  get rawStore(): IMetadataStore {
    return this.store;
  }

  private governanceDb(): DatabaseSync {
    if (!this.store.getRawDb || !this.store.runGovernanceTransaction) {
      throw new MetadataError("governance_backend_unsupported", "atomic governance requires SQLite");
    }
    return this.store.getRawDb();
  }

  private syncMember(db: DatabaseSync, actorId: string, teamId: string, epoch?: number): TeamMemberEntity {
    const user = db.prepare("SELECT status, auth_epoch FROM meta_users WHERE user_id = ?").get(actorId);
    const team = db.prepare("SELECT status FROM meta_teams WHERE team_id = ?").get(teamId);
    const member = db.prepare("SELECT * FROM meta_team_members WHERE team_id = ? AND user_id = ?").get(teamId, actorId);
    if (!user || user.status !== "active" || !team || team.status !== "active" || !member || member.status !== "active") {
      throw new MetadataError("permission_denied", "active user, team and membership required");
    }
    if (epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch !== Number(user.auth_epoch))) {
      throw new MetadataError("AUTH_EPOCH_STALE", "authorization epoch is stale");
    }
    return member as unknown as TeamMemberEntity;
  }

  private syncAssetDeny(db: DatabaseSync, assetId: string, actorId: string, member: TeamMemberEntity, action: Permission, agentId?: string): boolean {
    return !!db.prepare(`SELECT 1 FROM meta_asset_acl WHERE asset_id = ? AND permission = ? AND effect = 'deny'
      AND ((subject_type = 'user' AND subject_id = ?) OR (subject_type = 'team_role' AND subject_id = ?)
      OR (subject_type = 'agent' AND subject_id = ?)) LIMIT 1`).get(assetId, action, actorId, member.role, agentId ?? "");
  }

  private syncCallerKey(db: DatabaseSync, ctx: V3AuthContext): void {
    // Native coordinators pass no token and retain their own trusted-actor fence.
    if (!ctx.token) return;
    const key = db.prepare("SELECT expires_at FROM meta_user_keys WHERE key_value = ? AND user_id = ? AND status = 'active' AND revoked_at IS NULL")
      .get(ctx.token, this.requireCallerId(ctx));
    if (!key || (key.expires_at !== null && (!Number.isFinite(Date.parse(String(key.expires_at))) || Date.parse(String(key.expires_at)) <= Date.now()))) {
      throw new MetadataError("permission_denied", "original user key expired or revoked");
    }
  }

  private syncCanReadAssetMetadata(db: DatabaseSync, asset: AssetEntity, ctx: V3AuthContext): boolean {
    const actorId = this.requireCallerId(ctx);
    const member = this.syncMember(db, actorId, asset.team_id, ctx.authEpoch);
    if (this.syncAssetDeny(db, asset.asset_id, actorId, member, "read")) return false;
    if (asset.owner_user_id === actorId) return true;
    const published = asset.status === "approved" || asset.status === "active";
    const reviewable = ["draft", "candidate", "rejected"].includes(asset.status) &&
      (member.role === "admin" || member.role === "reviewer");
    if (!published && !reviewable) return false;
    // 审核读放行（2026-12-10 ACL 修复）：reviewable 已约束 reviewer/admin，
    // 但下方 checkPermission 对 visibility=private 一律拒绝非 owner，
    // 导致 review/revision 的前置读 403（candidate 审核关口走不通）。deny 已在上面的 syncAssetDeny 检查。
    if (!published) return true;
    const aclRecords = db.prepare("SELECT * FROM meta_asset_acl WHERE asset_id = ?").all(asset.asset_id) as unknown as AclEntity[];
    return checkPermission({
      user: { user_id: actorId }, asset: { ...asset, status: "active" },
      membership: member, action: "read", aclRecords, logger: this.logger,
    }).allowed;
  }

  /** Same SQLite connection, no async lookups. B owns receipt validation and its own commit journal. */
  getWorkerFenceAuthority(): { db: DatabaseSync; assertCurrent: (ctx: WorkerFenceContext) => void } {
    const db = this.governanceDb();
    return { db, assertCurrent: (ctx) => {
      if (!ctx.actorId || !ctx.teamId || !ctx.operationId || !Array.isArray(ctx.assetIds) || !Array.isArray(ctx.actions) ||
          ctx.actions.length === 0 || ctx.actions.some((v) => !["read", "write", "delete", "assign", "share", "use"].includes(v)) ||
          !Number.isSafeInteger(ctx.authEpoch)) throw new MetadataError("permission_denied", "invalid worker fence context");
      const originMember = this.syncMember(db, ctx.actorId, ctx.teamId, ctx.authEpoch);
      let actorId = ctx.actorId;
      let member = originMember;
      if (ctx.reviewer) {
        member = this.syncMember(db, ctx.reviewer.actorId, ctx.teamId, ctx.reviewer.authEpoch);
        if (!["admin", "reviewer"].includes(member.role) || ctx.reviewer.actorId === ctx.actorId) {
          throw new MetadataError("permission_denied", "independent reviewer or team admin required");
        }
        actorId = ctx.reviewer.actorId;
      }
      const team = db.prepare("SELECT metadata_json FROM meta_teams WHERE team_id = ?").get(ctx.teamId)!;
      let agent: Record<string, unknown> | undefined;
      if (ctx.agentId) {
        agent = db.prepare("SELECT * FROM meta_agents WHERE agent_id = ?").get(ctx.agentId);
        if (!agent || agent.team_id !== ctx.teamId || agent.status !== "active" ||
            (agent.visibility === "private" && (agent.owner_user_id !== ctx.actorId || agent.owner_user_id !== actorId))) {
          throw new MetadataError("permission_denied", "worker agent unavailable");
        }
      }
      if (ctx.requireCapture) {
        const policy = this.parseMetadata(String(agent?.metadata_json ?? team.metadata_json)).team_interaction_capture as Record<string, unknown> | undefined;
        // An agent without an override inherits team policy; explicit false overrides it.
        const effective = policy ?? this.parseMetadata(String(team.metadata_json)).team_interaction_capture as Record<string, unknown> | undefined;
        if (!effective || effective.enabled !== true || effective.scope !== "team_interactions" || effective.review_required !== true) {
          throw new MetadataError("permission_denied", "team interaction capture is not opted in");
        }
      }
      for (const id of ctx.assetIds) {
        const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(id) as unknown as AssetEntity | undefined;
        if (!asset || asset.team_id !== ctx.teamId || ["archived", "deprecated", "rejected", "failed"].includes(asset.status)) {
          throw new MetadataError("permission_denied", "worker asset unavailable");
        }
        const acls = db.prepare("SELECT * FROM meta_asset_acl WHERE asset_id = ?").all(id) as unknown as AclEntity[];
        for (const [subject, membership] of [[ctx.actorId, originMember], [actorId, member]] as const) {
          for (const action of ctx.actions) {
            if (this.syncAssetDeny(db, id, subject, membership, action, ctx.agentId)) {
              throw new MetadataError("permission_denied", `explicit deny: ${action}`);
            }
            // Review grants only candidate-write; it is not a private/recall bypass.
            const reviewWrite = !!ctx.reviewer && subject === actorId && action === "write" &&
              asset.visibility !== "private" && ["draft", "candidate", "approved", "active"].includes(asset.status);
            if (!reviewWrite && !checkPermission({ user: { user_id: subject }, asset, membership, action, aclRecords: acls, agentId: ctx.agentId }).allowed) {
              throw new MetadataError("permission_denied", `worker asset action denied: ${action}`);
            }
          }
        }
      }
    } };
  }

  private async assertUserQuota(): Promise<void> {
    const count = await this.store.countUsers();
    const limit = this._configParams
      ? await this._configParams.getEffectiveInt("quota", "max_users_per_instance")
      : this.quota.maxUsersPerInstance;
    if (count >= limit) {
      throw new MetadataError(
        "user_limit_exceeded",
        `user limit ${limit} reached for instance ${this.instanceId} (current: ${count})`,
      );
    }
  }

  private async assertTeamQuota(): Promise<void> {
    const count = await this.store.countTeams();
    const limit = this._configParams
      ? await this._configParams.getEffectiveInt("quota", "max_teams_per_instance")
      : this.quota.maxTeamsPerInstance;
    if (count >= limit) {
      throw new MetadataError(
        "team_limit_exceeded",
        `team limit ${limit} reached for instance ${this.instanceId} (current: ${count})`,
      );
    }
  }

  // ============================================================
  // User（含 user_key 生成/刷新）
  // ============================================================
  async initAdminUser(input: InitAdminInput): Promise<InitAdminResult> {
    if ((await this.store.countUsers()) > 0) {
      throw new MetadataError("already_initialized", "system already has users; init-admin requires empty database");
    }
    if ((await this.store.countSystemAdmins()) > 0) {
      throw new MetadataError("already_initialized", "system_admin already exists");
    }

    // 核心操作：创建 admin 用户
    const created = await this.createUserWithType(
      { username: input.username, default_key_value: input.user_key },
      "system_admin",
    );

    // 辅助操作：自动创建默认 Team 和 Agent（失败不阻塞核心流程）
    try {
      const team = await this.createTeam({
        name: DEFAULT_TEAM_NAME,
        description: DEFAULT_TEAM_DESCRIPTION,
        owner_user_id: created.user_id,
      });

      try {
        const agentName = `${DEFAULT_AGENT_NAME}-${input.username}`;
        await this.createAgent({
          team_id: team.team_id,
          owner_user_id: created.user_id,
          name: agentName,
          description: DEFAULT_AGENT_DESCRIPTION,
          prompt: DEFAULT_AGENT_PROMPT,
          metadata_json: DEFAULT_AGENT_METADATA_JSON,
          visibility: "team",
          status: "active",
        });
      } catch (err) {
        console.warn(
          `[init-admin] 默认 Agent 创建失败，已跳过 (user=${created.user_id})`,
          err instanceof Error ? err.message : err,
        );
      }
    } catch (err) {
      console.warn(
        `[init-admin] 默认 Team 创建失败，已跳过 (user=${created.user_id})`,
        err instanceof Error ? err.message : err,
      );
    }

    return { user_id: created.user_id, user_key: created.default_user_key };
  }

  async createNormalUser(input: CreateUserInput): Promise<CreateUserApiResult> {
    return this.createUserWithType(input, "normal");
  }

  /**
   * 仅供 /v3/meta/user/create-with-key 使用：允许 system_admin 在建号时显式指定 user_key。
   *
   * 两层去重：
   *   1. 前置 getUserByKey：正常路径快速失败，不进事务
   *   2. store 层 UNIQUE 约束（DuplicateUserKeyError）：TOCTOU / 并发兜底
   *
   * router 层需先调 assertCanManageUsers 做鉴权。
   */
  async createNormalUserWithKey(input: {
    username: string;
    user_key: string;
    /** 外部认证建号时传（如 WOA 工号），用于下次登录判断是否初次。 */
    external_id?: string;
    /** 外部认证体系标识（如 woa）；与 external_id 同域，缺省回落 local。 */
    auth_provider?: string;
    display_name?: string;
    email?: string;
  }): Promise<CreateUserApiResult> {
    const existing = await this.store.getUserByKey(input.user_key);
    if (existing) {
      throw new MetadataError("duplicate_user_key", "user_key already exists");
    }
    try {
      return await this.createUserWithType(
        {
          username: input.username,
          default_key_value: input.user_key,
          external_id: input.external_id,
          auth_provider: input.auth_provider,
          display_name: input.display_name,
          email: input.email,
        },
        "normal",
      );
    } catch (err) {
      if (err instanceof DuplicateUserKeyError) {
        throw new MetadataError("duplicate_user_key", "user_key already exists");
      }
      throw err;
    }
  }

  /** 未传 auth_provider / external_id 时补默认值（local / user_id）。 */
  private resolveCreateUserInput(
    input: CreateUserInput,
  ): CreateUserInput & { auth_provider: string; external_id: string } {
    // 显式带 external_id = 外部认证建号：即使调用方省略 auth_provider，也要落
    // 到外部域，与 find-by-external 的读取同域。
    // 否则会"写进 local 域、按外部域查"，下次登录被误判为初次。
    const externalId = input.external_id?.trim();
    const authProvider = input.auth_provider?.trim() || DEFAULT_AUTH_PROVIDER;
    if (externalId) {
      return { ...input, auth_provider: authProvider, external_id: externalId };
    }
    const userId = input.user_id ?? generateId(ID_PREFIX.user);
    return { ...input, auth_provider: authProvider, user_id: userId, external_id: userId };
  }

  private async createUserWithType(input: CreateUserInput, userType: UserType): Promise<CreateUserApiResult> {
    const resolved = this.resolveCreateUserInput(input);
    await this.assertUserQuota();
    const user = await this.store.createUser({
      ...resolved,
      password: null,
      user_type: userType,
    });
    const defaultKey = await this.store.getDefaultUserKey(user.user_id);
    if (!defaultKey) {
      throw new MetadataError("internal_error", "default user key not created");
    }
    return {
      user_id: user.user_id,
      user_type: user.user_type,
      created_at: user.created_at,
      default_user_key: defaultKey.key_value,
    };
  }

  async getUserForCaller(userId: string, ctx: V3AuthContext): Promise<UserPublic> {
    const user = await this.getUserById(userId);
    if (!user || !canViewUser(user, ctx)) {
      throw new MetadataError("user_not_found", `user not found: ${userId}`);
    }
    return toPublicUser(user, ctx);
  }

  async getUserById(userId: string): Promise<UserEntity | null> {
    return this.store.getUserById(userId);
  }

  async getUserByKey(userKey: string): Promise<UserEntity | null> {
    return this.store.getUserByKey(userKey);
  }

  async getUserByExternalId(authProvider: string, externalId: string): Promise<UserEntity | null> {
    return this.store.getUserByExternalId(authProvider, externalId);
  }

  /**
   * 外部认证（如 WOA）登录后判断是否初次：按 (auth_provider, external_id) 反查 user。
   *
   * 复用 core 既有的 meta_users.external_id 字段（origin 引入，原为太湖 OAuth2 的
   * sub/工号而设，语义与本需求一致），不新建关联表。
   *
   * 注意：未绑定外部身份的账号，其 external_id 由 resolveCreateUserInput 兜底填
   * user_id（`usr-xxx`），与工号格式不同，因此不会误命中。
   */
  async findUserByExternalId(
    externalId: string,
    authProvider?: string,
  ): Promise<UserEntity | null> {
    const provider = authProvider?.trim() || DEFAULT_AUTH_PROVIDER;
    return this.store.getUserByExternalId(provider, externalId);
  }

  /**
   * 把外部认证唯一标识绑定到**已有**账号（存量账号接入外部认证）。
   *
   * 只写 external_id，**不改 auth_provider**——存量账号原本用 user_key 登录，
   * 绑定后仍可用原 user_key 登录，外部认证只是新增一种入口。
   *
   * 冲突：该 external_id 已绑到**另一个** user 时抛错，避免一个外部身份对应多个账号。
   * 幂等：重复绑定同一个 external_id 到同一 user 直接返回。
   */
  async bindExternalIdToUser(
    userId: string,
    externalId: string,
    authProvider?: string,
    displayName?: string,
  ): Promise<UserEntity> {
    const provider = authProvider?.trim() || DEFAULT_AUTH_PROVIDER;
    // 先确认目标账号存在，避免把外部身份绑到不存在的 user 上。
    const user = await this.requireUser(userId);

    const existing = await this.store.getUserByExternalId(provider, externalId);
    if (existing && existing.user_id !== userId) {
      throw new MetadataError(
        "external_id_already_bound",
        `external_id is already bound to another user: ${existing.user_id}`,
      );
    }

    // 绑定前先摘掉"未绑定占位 external_id"（= user_id）可能带来的误撞：
    // 目标账号若正持有占位值，而待绑的 external_id 恰好等于它（极端场景），
    // 上面的 existing 判定会被自己命中而提前返回，故统一走一次写入。
    const patch: Partial<UserEntity> = {
      external_id: externalId,
      auth_provider: provider,
    };
    // 展示名只在"有值且目标账号当前为空"时补写：
    // 不覆盖人工改过的名字，也不把 IdP 的空值写进去把已有名字抹掉。
    const incomingName = displayName?.trim();
    if (incomingName && !user.display_name) patch.display_name = incomingName;

    if (existing && existing.user_id === userId && !patch.display_name) return user;

    const updated = await this.store.updateUser(userId, patch);
    if (!updated) throw new MetadataError("user_not_found", `user not found: ${userId}`);
    return updated;
  }

  async deleteUsersForCaller(userIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    if (!canManageUsers(ctx)) {
      throw new MetadataError("permission_denied", "user management requires system admin");
    }
    let deletingSystemAdmins = 0;
    for (const id of userIds) {
      const u = await this.getUserById(id);
      if (u && isSystemAdminUser(u)) deletingSystemAdmins++;
    }
    const totalAdmins = await this.store.countSystemAdmins();
    if (totalAdmins > 0 && totalAdmins - deletingSystemAdmins < 1) {
      throw new MetadataError("last_system_admin", "cannot delete the last system_admin user");
    }
    return this.deleteUsers(userIds);
  }

  async deleteUsers(userIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteUsers(userIds);
  }

  async listUsersForCaller(
    input: { team_id?: string } & UserListFilter,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<UserPublic>> {
    const filtersPresent = !!(input.user_ids?.length || input.username);
    const storeFilter = this.buildUserListStoreFilter(input);

    if (!input.team_id) {
      if (!ctx.isSystemAdmin) {
        throw new MetadataError("missing_team_id", "team_id is required for non-system-admin callers");
      }
      const page = await this.store.listUsers(pagination, storeFilter);
      const items = filterVisibleUsers(page.items, ctx);
      return formatListResult({ items, total: page.total }, pagination);
    }

    const teamId = input.team_id;

    if (ctx.isSystemAdmin) {
      const page = await this.store.listUsersByTeam(teamId, pagination, storeFilter);
      const items = filterVisibleUsers(page.items, ctx);
      return formatListResult({ items, total: page.total }, pagination);
    }

    if (!ctx.userId) {
      throw new MetadataError("permission_denied", "authentication required");
    }

    const member = await this.store.getTeamMember(teamId, ctx.userId);
    if (!member || member.status !== "active") {
      throw new MetadataError("permission_denied", "not a team member");
    }

    const isTeamAdmin = member.role === "admin";
    if (isTeamAdmin) {
      const page = await this.store.listUsersByTeam(teamId, pagination, storeFilter);
      const items = filterVisibleUsers(page.items, ctx, { allowTeamPeers: true });
      return formatListResult({ items, total: page.total }, pagination);
    }

    if (filtersPresent) {
      throw new MetadataError("filter_not_allowed", "filters are not allowed for normal team members");
    }

    const self = await this.store.getUserById(ctx.userId);
    if (!self) {
      throw new MetadataError("user_not_found", `user not found: ${ctx.userId}`);
    }
    const visible = filterVisibleUsers([self], ctx);
    if (pagination.offset > 0) {
      return wrapPaginated([], 1, pagination);
    }
    return wrapPaginated(visible, 1, pagination);
  }

  private buildUserListStoreFilter(input: UserListFilter): InstanceUserListFilter | undefined {
    const filter: InstanceUserListFilter = {};
    if (input.user_ids?.length) filter.user_ids = input.user_ids;
    if (input.username) filter.username = input.username;
    return Object.keys(filter).length ? filter : undefined;
  }

  /** @deprecated 使用 listUsersForCaller */
  async listUsersByTeamForCaller(
    teamId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<UserPublic>> {
    return this.listUsersForCaller({ team_id: teamId }, ctx, pagination);
  }

  async listUsersByTeam(teamId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<UserEntity>> {
    const page = await this.store.listUsersByTeam(teamId, pagination);
    return formatListResult(page, pagination);
  }

  assertCanManageUsers(ctx: V3AuthContext): void {
    if (!canManageUsers(ctx)) {
      throw new MetadataError("permission_denied", "user management requires system admin");
    }
  }

  canManageUserScope(userId: string, ctx: V3AuthContext): boolean {
    return ctx.isAdmin || ctx.isSystemAdmin || ctx.userId === userId;
  }

  assertUserScope(userId: string, callerUserId?: string, isAdmin = false, isSystemAdmin = false): void {
    if (isAdmin || isSystemAdmin || userId === callerUserId) return;
    throw new MetadataError("permission_denied", "cannot access another user's keys");
  }

  assertCallerIsOwner(targetUserId: string, callerId: string): void {
    if (targetUserId !== callerId) {
      throw new MetadataError("permission_denied", "user_id does not match caller");
    }
  }

  async verifyAuthForCaller(userKey: string, ctx: V3AuthContext): Promise<{ valid: boolean; user: (UserPublic & { auth_epoch?: number }) | null }> {
    const user = await this.verifyAuth(userKey);
    if (!user) return { valid: false, user: null };
    const visibilityCtx: V3AuthContext = ctx.userId
      ? ctx
      : {
          token: userKey,
          userId: user.user_id,
          isAdmin: false,
          isSystemAdmin: user.user_type === "system_admin",
        };
    if (!canViewUser(user, visibilityCtx)) {
      return { valid: true, user: null };
    }
    if (this.memorySystemUser && user.user_id === this.memorySystemUser.userId) {
      return {
        valid: true,
        user: {
          user_id: user.user_id,
          user_type: user.user_type,
          username: user.username,
          created_at: user.created_at,
        },
      };
    }
    const publicUser = toPublicUser(user, visibilityCtx);
    return {
      valid: true,
      user: visibilityCtx.userId === user.user_id
        ? { ...publicUser, auth_epoch: user.auth_epoch ?? 1 }
        : publicUser,
    };
  }

  /** F2: optional idempotency receipt storage (SQLite profile implements it). */
  async getOperationReceipt(operationId: string): Promise<{ operation_id: string; response_json: string } | null> {
    const store = this.store as unknown as { getOperationReceipt?: (id: string) => Promise<{ operation_id: string; response_json: string } | null> | { operation_id: string; response_json: string } | null };
    if (!store.getOperationReceipt) return null;
    return await store.getOperationReceipt(operationId);
  }

  async putOperationReceipt(operationId: string, responseJson: string): Promise<void> {
    const store = this.store as unknown as { putOperationReceipt?: (id: string, json: string) => Promise<void> | void };
    if (!store.putOperationReceipt) return;
    await store.putOperationReceipt(operationId, responseJson);
  }

  /** 校验 user_key 并返回对应用户（无效、已撤销或用户非 active 返回 null）。 */
  async verifyAuth(userKey: string): Promise<UserEntity | null> {
    if (!userKey) return null;
    const configured = lookupMemorySystemUser(userKey, this.instanceId, this.memorySystemUser);
    if (configured) return configured.status === "active" ? configured : null;
    const user = await this.store.getUserByKey(userKey);
    // F2: an active key must not authenticate an inactive/removed user.
    if (!user || user.status !== "active") return null;
    return user;
  }

  toPublicUserKey(entity: UserKeyEntity): UserKeyPublic {
    return {
      key_id: entity.key_id,
      user_id: entity.user_id,
      key_prefix: maskUserKey(entity.key_value),
      name: entity.name ?? null,
      status: entity.status,
      is_default: entity.is_default,
      last_used_at: entity.last_used_at ?? null,
      expires_at: entity.expires_at ?? null,
      created_at: entity.created_at,
      revoked_at: entity.revoked_at ?? null,
    };
  }

  async createUserKey(
    userId: string,
    input: { name?: string | null; expires_at?: string | null },
  ): Promise<UserKeyCreated> {
    await this.requireUser(userId);

    const active = await this.store.countActiveUserKeys(userId);
    if (active >= this.maxActiveUserKeys) {
      throw new MetadataError("key_limit_exceeded", `active user key limit ${this.maxActiveUserKeys} reached`);
    }

    const entity = await this.store.createUserKey({
      user_id: userId,
      name: input.name,
      expires_at: input.expires_at,
      is_default: false,
    });
    return { ...this.toPublicUserKey(entity), key_value: entity.key_value };
  }

  async listUserKeys(userId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<UserKeyPublic>> {
    await this.requireUser(userId);
    const page = await this.store.listUserKeys(userId, pagination);
    const items = page.items.map((k) => this.toPublicUserKey(k));
    return formatListResult({ items, total: page.total }, pagination);
  }

  async getUserKey(keyId: string): Promise<UserKeyPublic> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    return this.toPublicUserKey(entity);
  }

  /** 校验调用方有权访问该 key（本人、system_admin 或 bootstrap），返回脱敏详情。 */
  async getUserKeyForCaller(
    keyId: string,
    callerUserId?: string,
    isAdmin = false,
    isSystemAdmin = false,
  ): Promise<UserKeyPublic> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    const owner = await this.getUserById(entity.user_id);
    if (!owner) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }
    if (!isAdmin && !isSystemAdmin && entity.user_id !== callerUserId) {
      throw new MetadataError("permission_denied", "cannot access another user's key");
    }
    if (isSystemAdminUser(owner) && !isAdmin && callerUserId !== owner.user_id) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }
    return this.toPublicUserKey(entity);
  }

  async revokeUserKey(keyId: string): Promise<void> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    if (!(await this.getUserById(entity.user_id))) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }

    const active = await this.store.countActiveUserKeys(entity.user_id);
    if (active <= 1) {
      throw new MetadataError("last_key_cannot_revoke", "cannot revoke the last active user key");
    }

    console.info(
      `[META] revokeUserKey: user_id=${entity.user_id} key_id=${entity.key_id} key_prefix=${maskUserKey(entity.key_value)}`,
    );
    await this.store.revokeUserKey(keyId, { promoteNextDefault: true });
  }

  async updateUserKey(
    keyId: string,
    patch: { name?: string | null; expires_at?: string | null },
  ): Promise<UserKeyPublic> {
    const existing = await this.store.getUserKeyById(keyId);
    if (!existing) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    if (!(await this.getUserById(existing.user_id))) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }

    const updated = await this.store.updateUserKey(keyId, patch);
    if (!updated) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    return this.toPublicUserKey(updated);
  }

  private get maxActiveUserKeys(): number {
    const fromEnv = Number(process.env.TDAI_USER_KEY_MAX_ACTIVE);
    return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_MAX_ACTIVE_USER_KEYS;
  }

  // ============================================================
  // Team
  // ============================================================
  async createTeam(input: CreateTeamInput): Promise<TeamEntity> {
    await this.assertTeamQuota();
    return this.store.createTeam(input);
  }

  async getTeamById(teamId: string): Promise<TeamEntity | null> {
    return this.store.getTeamById(teamId);
  }

  async updateTeam(teamId: string, patch: Partial<TeamEntity>): Promise<TeamEntity> {
    if (!(await this.getTeamById(teamId))) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    const updated = await this.store.updateTeam(teamId, patch);
    if (!updated) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    return updated;
  }

  async deleteTeams(teamIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteTeams(teamIds);
  }

  async listTeamsByUser(userId: string, pagination: PaginationParams = DEFAULT_PAGINATION, filter?: { name?: string }): Promise<PaginatedResult<TeamEntity>> {
    const page = await this.store.listTeamsByUser(userId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  // ============================================================
  // TeamMember
  // ============================================================
  async addTeamMember(input: AddTeamMemberInput): Promise<TeamMemberEntity> {
    const team = await this.getTeamById(input.team_id);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${input.team_id}`);
    const reqRole = input.role ?? "member";
    // owner 由 createTeam 固定为 admin；禁止经 add upsert 降级，否则会出现
    // 「仍是 owner 但 role≠admin」——面板当 admin、team-member/add 却 403。
    if (input.user_id === team.owner_user_id && reqRole !== "admin") {
      throw new MetadataError("permission_denied", "cannot demote team owner");
    }
    const existing = await this.store.getTeamMember(input.team_id, input.user_id);
    if (existing?.status === "active" && existing.role === reqRole) {
      throw new MetadataError(
        "member_already_exists",
        `member already exists: ${input.team_id}/${input.user_id}`,
      );
    }

    // 核心操作：将用户加入 Team
    const result = await this.store.addTeamMember({ ...input, role: reqRole });

    return result;
  }

  async removeTeamMember(teamId: string, userId: string): Promise<void> {
    await this.store.removeTeamMember(teamId, userId);
  }

  async listTeamMembers(teamId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TeamMemberEntity>> {
    const page = await this.store.listTeamMembers(teamId, pagination);
    return formatListResult(page, pagination);
  }

  async getTeamMember(teamId: string, userId: string): Promise<TeamMemberEntity | null> {
    return this.store.getTeamMember(teamId, userId);
  }

  // ============================================================
  // Agent（校验 team 存在）
  // ============================================================
  async createAgent(input: CreateAgentInput): Promise<AgentEntity> {
    await this.assertTeamExists(input.team_id);
    const agent = await this.store.createAgent(input);
    // 建 agent 的同一事务边界外，立即 mint 该 agent 的 chat_memory 资产 +
    // 绑定到 fixed_assets。avoids Bug 2：首次对话触发时 asset 还不存在 →
    // profile-memory-injector 首个 session prewarm 走 fallback 到 tools-only、
    // 且 session_init 缓存策略下当 session 内永远读不到 L3。
    //
    // 幂等：ensureChatMemoryAsset 内部对已存在 asset / 已存在 binding 走 no-op。
    // 失败非致命：agent 已建成功，chat_memory 只是"更早准备好"，
    // 即便这里失败，/conversation/add 那条链路依然会重试 ensure，故此处仅 log warn。
    try {
      await this.ensureChatMemoryAsset({
        team_id: agent.team_id,
        agent_id: agent.agent_id,
      });
    } catch (err) {
      // 这里没有专用 warn logger（service 层只有 PermCheckLogger.debug），
      // 用 console.warn 与 v2-router.handleConversationAdd 里同类 catch 保持一致。
      console.warn(
        `[META] createAgent: ensureChatMemoryAsset failed (agent=${agent.agent_id} team=${agent.team_id}): ` +
        (err instanceof Error ? err.message : String(err)),
      );
    }
    return agent;
  }

  async getAgentById(agentId: string): Promise<AgentEntity | null> {
    return this.store.getAgentById(agentId);
  }

  async updateAgent(agentId: string, patch: Partial<AgentEntity>): Promise<AgentEntity> {
    if (!(await this.getAgentById(agentId))) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const updated = await this.store.updateAgent(agentId, patch);
    if (!updated) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    return updated;
  }

  async deleteAgents(agentIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteAgents(agentIds);
  }

  async listAgentsByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AgentFilter,
  ): Promise<PaginatedResult<AgentEntity>> {
    const page = await this.store.listAgentsByTeam(teamId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  async listAgentsByOwner(
    userId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AgentFilter,
  ): Promise<PaginatedResult<AgentEntity>> {
    const page = await this.store.listAgentsByOwner(userId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /** Caller visibility is applied before pagination, including owner-only lists. */
  async listAgentsForCaller(
    params: AgentFilter & { team_id?: string },
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<AgentEntity>> {
    const callerId = this.requireCallerId(ctx);
    const { team_id: teamId, ...filter } = params;
    if (teamId) {
      await this.requireActiveTeamMember(ctx, teamId);
    } else if (!filter.owner_user_id || filter.owner_user_id !== callerId) {
      throw new MetadataError("permission_denied", "cannot list another user's agents");
    }
    const visible: AgentEntity[] = [];
    const memberships = new Map<string, boolean>();
    if (teamId) memberships.set(teamId, true);
    for (let offset = 0; ; offset += 100) {
      const page = teamId
        ? await this.store.listAgentsByTeam(teamId, { limit: 100, offset }, filter)
        : await this.store.listAgentsByOwner(callerId, { limit: 100, offset }, filter);
      for (const agent of page.items) {
        if (!memberships.has(agent.team_id)) {
          const member = await this.store.getTeamMember(agent.team_id, callerId);
          memberships.set(agent.team_id, member?.status === "active");
        }
        if (memberships.get(agent.team_id) && (agent.visibility !== "private" || agent.owner_user_id === callerId)) {
          visible.push(agent);
        }
      }
      if (page.items.length === 0 || offset + page.items.length >= page.total) break;
    }
    return paginateArray(visible, pagination);
  }

  /**
   * 归档（软关闭）agent。
   *
   * 顺序很关键 —— **先清内容，再删资产**：
   *   1. status → inactive
   *   2.清空该 agent 的 chat_memory 内容（L0/L1/L2/L3 + 向量 + 文件）
   *   3. 删除自身 chat_memory 资产记录（并级联清掉其它 agent 的借入绑定）
   *
   * 若把顺序颠倒（先删资产再清内容），资产记录一没，就再也无法从
   * asset_id 定位到 (team, agent)，内容会变成**永久不可达的孤儿数据**
   * 留在库里 —— 这正是本次修复的问题。
   *
   * 内容清理失败时**中止归档**并向上抛：宁可让调用方重试，也不要留下
   * "资产已删、内容还在"的不一致状态。未注入 cleaner 时（单测 / 迁移
   * 脚本）跳过第 2 步，退化为原行为。
   */
  async archiveAgent(agentId: string, actorId?: string, authEpoch?: number): Promise<AgentEntity> {
    const db=this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const existing=db.prepare("SELECT * FROM meta_agents WHERE agent_id=?").get(agentId) as unknown as AgentEntity | undefined;
      if(!existing)throw new MetadataError("agent_not_found",`agent not found: ${agentId}`);
      const actor=actorId??existing.owner_user_id;
      this.syncMember(db,actor,existing.team_id,authEpoch);
      if(actor!==existing.owner_user_id)throw new MetadataError("permission_denied","agent owner required");
      const now=new Date().toISOString();
      const archived=this.store.updateAgent(agentId,{status:"inactive"}) as AgentEntity;
      const assetId=buildChatMemoryAssetId(existing.team_id,existing.agent_id);
      const asset=db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(assetId) as unknown as AssetEntity | undefined;
      if(asset&&!['archived','deprecated'].includes(asset.status)){
        const member=this.syncMember(db,actor,existing.team_id,authEpoch);
        if(this.syncAssetDeny(db,assetId,actor,member,"write"))throw new MetadataError("permission_denied","chat memory archive explicitly denied");
        if(!db.prepare("SELECT 1 FROM meta_asset_versions WHERE asset_id=? AND version=?").get(assetId,asset.version))db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(assetId,asset.version,JSON.stringify(asset),"baseline",actor,now);
        const metadata=this.parseMetadata(asset.metadata_json);metadata.offline={by:actor,reason:"agent archived; retained content",at:now};
        db.prepare("UPDATE meta_assets SET status='archived',version=version+1,metadata_json=?,updated_at=? WHERE asset_id=? AND version=?").run(JSON.stringify(metadata),now,assetId,asset.version);
        const tombstone=db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(assetId) as unknown as AssetEntity;
        db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(assetId,tombstone.version,JSON.stringify(tombstone),"agent.archive",actor,now);
        db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES(?,?,?,?,?,?)").run("asset.agent.archive",actor,asset.team_id,assetId,JSON.stringify({from_version:asset.version,version:tombstone.version,status:"archived",content_retained:true}),now);
      }
      // No physical cleaner and no deleteAssets: body/profile/ACL/history remain.
      // Reactivating the agent does not reactivate this independently tombstoned asset.
      return archived;
    });
  }

  // ============================================================
  // Task（校验 team 存在 + linked agents 同 team）
  // ============================================================
  async createTask(input: CreateTaskInput): Promise<TaskEntity> {
    await this.assertTeamExists(input.team_id);
    for (const link of input.linked_agents ?? []) {
      const agent = await this.getAgentById(link.agent_id);
      if (!agent) {
        throw new MetadataError("agent_not_found", `agent not found: ${link.agent_id}`);
      }
      if (agent.team_id !== input.team_id) {
        throw new MetadataError(
          "agent_team_mismatch",
          `agent ${link.agent_id} not in team ${input.team_id}`,
        );
      }
    }
    return this.store.createTask(input);
  }

  async getTaskById(taskId: string): Promise<TaskEntity | null> {
    return this.store.getTaskById(taskId);
  }

  async updateTask(taskId: string, patch: Partial<TaskEntity>): Promise<TaskEntity> {
    if (!(await this.getTaskById(taskId))) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    const updated = await this.store.updateTask(taskId, patch);
    if (!updated) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    return updated;
  }

  async deleteTasks(taskIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteTasks(taskIds);
  }

  async listTasksByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: TaskFilter,
  ): Promise<PaginatedResult<TaskEntity>> {
    const page = await this.store.listTasksByTeam(teamId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  async listTasks(filter: TaskFilter, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TaskEntity>> {
    const page = await this.store.listTasks(filter, pagination);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /** 归档（软关闭）task：status → completed。 */
  async getTaskForCaller(taskId: string, ctx: V3AuthContext): Promise<TaskEntity> {
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    await this.requireActiveTeamMember(ctx, task.team_id);
    return task;
  }

  async listTasksForCaller(params: TaskFilter & { team_id?: string }, ctx: V3AuthContext, pagination: PaginationParams): Promise<PaginatedResult<TaskEntity>> {
    if (params.team_id) {
      await this.requireActiveTeamMember(ctx, params.team_id);
      return this.listTasksByTeam(params.team_id, pagination, params);
    }
    const callerId = this.requireCallerId(ctx);
    if (!params.creator_user_id || params.creator_user_id !== callerId) {
      throw new MetadataError("permission_denied", "self creator or an authorized team scope required");
    }
    // Ownership survives removal in storage, but must not preserve team access.
    const visible: TaskEntity[] = [];
    const memberships = new Map<string, boolean>();
    for (let offset = 0; ; offset += 100) {
      const page = await this.store.listTasks(params, { limit: 100, offset });
      for (const task of page.items) {
        if (!memberships.has(task.team_id)) {
          const member = await this.store.getTeamMember(task.team_id, callerId);
          memberships.set(task.team_id, member?.status === "active");
        }
        if (memberships.get(task.team_id)) visible.push(task);
      }
      if (page.items.length === 0 || offset + page.items.length >= page.total) break;
    }
    return paginateArray(visible, pagination);
  }

  async listTaskAgentsForCaller(taskId: string, ctx: V3AuthContext, pagination: PaginationParams): Promise<PaginatedResult<TaskAgentEntity>> {
    await this.getTaskForCaller(taskId, ctx);
    return this.listTaskAgents(taskId, pagination);
  }

  async archiveTask(taskId: string): Promise<TaskEntity> {
    return this.updateTask(taskId, { status: "completed" });
  }

  // ============================================================
  // TaskAgent
  // ============================================================
  async linkTaskAgent(taskId: string, agentId: string, roleInTask?: string): Promise<TaskAgentEntity> {
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    if (agent.team_id !== task.team_id) {
      throw new MetadataError("agent_team_mismatch", `agent ${agentId} not in team ${task.team_id}`);
    }
    return this.store.linkTaskAgent(taskId, agentId, roleInTask);
  }

  async unlinkTaskAgent(taskId: string, agentId: string): Promise<void> {
    if (!(await this.getTaskById(taskId))) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    await this.store.unlinkTaskAgent(taskId, agentId);
  }

  async listTaskAgents(taskId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TaskAgentEntity>> {
    const page = await this.store.listTaskAgents(taskId, pagination);
    return formatListResult(page, pagination);
  }

  // ============================================================
  // ParticipationLog
  // ============================================================
  async appendParticipationLog(input: AppendParticipationLogInput): Promise<ParticipationLogEntity> {
    await this.assertParticipationContext(input.team_id, input.task_id, input.agent_id, input.user_id);
    return this.store.appendParticipationLog(input);
  }

  async listParticipationLogs(
    filter: ParticipationLogFilter,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<ParticipationLogEntity>> {
    const page = await this.store.listParticipationLogs(filter, pagination);
    return formatListResult(page, pagination);
  }

  private async assertParticipationContext(
    teamId: string,
    taskId: string,
    agentId: string,
    userId: string,
  ): Promise<void> {
    await this.assertTeamExists(teamId);
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    if (task.team_id !== teamId) {
      throw new MetadataError("permission_denied", `task ${taskId} not in team ${teamId}`);
    }
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    // if (agent.team_id !== teamId) {
    //   throw new MetadataError("agent_team_mismatch", `agent ${agentId} not in team ${teamId}`);
    // }
    const member = await this.getTeamMember(teamId, userId);
    if (!member || member.status !== "active") {
      throw new MetadataError("member_not_found", `member not found: ${teamId}/${userId}`);
    }
    // const links = await this.store.listTaskAgents(taskId, { limit: 1000, offset: 0 });
    // if (!links.items.some((l) => l.agent_id === agentId)) {
    //   throw new MetadataError("task_agent_not_linked", `task ${taskId} not linked to agent ${agentId}`);
    // }
  }

  // ============================================================
  // Asset（仅主表）
  // ============================================================
  async createAsset(input: CreateAssetInput): Promise<AssetEntity> {
    await this.assertTeamExists(input.team_id);
    return this.store.createAsset(input);
  }

  async getAssetById(assetId: string): Promise<AssetEntity | null> {
    return this.store.getAssetById(assetId);
  }

  async updateAsset(assetId: string, patch: Partial<AssetEntity>): Promise<AssetEntity> {
    if (!(await this.getAssetById(assetId))) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    const updated = await this.store.updateAsset(assetId, patch);
    if (!updated) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    return updated;
  }

  async deleteAssets(assetIds: string[]): Promise<BatchDeleteResult> {
    const result = await this.store.deleteAssets(assetIds);
    // 清 ensure 缓存，避免删后短路径误判「仍存在」
    for (const id of result.deleted_ids) {
      this.ensuredSkillAssets.delete(id);
      this.ensuredChatMemoryAssets.delete(id);
    }
    return result;
  }

  async listAssetsByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AssetFilter,
  ): Promise<PaginatedResult<AssetEntity>> {
    const page = await this.store.listAssetsByTeam(teamId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /** Explicit deny is action-specific and precedes every management role/owner allow. */
  private async hasAssetDeny(assetId: string, callerId: string, member: TeamMemberEntity, action: Permission): Promise<boolean> {
    return (await this.allAclRecords(assetId)).some((acl) =>
      acl.permission === action && acl.effect === "deny" &&
      ((acl.subject_type === "user" && acl.subject_id === callerId) ||
        (acl.subject_type === "team_role" && acl.subject_id === member.role)),
    );
  }

  /** State-independent gate: rejected drafts must remain editable/resubmittable. */
  private async assertAssetManagementAction(ctx: V3AuthContext, asset: AssetEntity, action: Permission): Promise<TeamMemberEntity> {
    const member = await this.requireActiveTeamMember(ctx, asset.team_id);
    if (await this.hasAssetDeny(asset.asset_id, this.requireCallerId(ctx), member, action)) {
      throw new MetadataError("permission_denied", `explicit deny: ${action}`);
    }
    return member;
  }

  /** Management reads are not recall: owner history and review candidates remain usable. */
  private async canReadAssetMetadata(asset: AssetEntity, ctx: V3AuthContext): Promise<boolean> {
    if (!ctx.userId) return false;
    const user = await this.store.getUserById(ctx.userId);
    const team = await this.store.getTeamById(asset.team_id);
    if (!user || user.status !== "active" || !team || team.status !== "active" || (ctx.authEpoch !== undefined && user.auth_epoch !== ctx.authEpoch)) return false;
    const member = await this.store.getTeamMember(asset.team_id, ctx.userId);
    if (!member || member.status !== "active") return false;
    if (await this.hasAssetDeny(asset.asset_id, ctx.userId, member, "read")) return false;
    if (asset.owner_user_id === ctx.userId) return true;
    const published = asset.status === "approved" || asset.status === "active";
    const reviewable = ["draft", "candidate", "rejected"].includes(asset.status) &&
      (member.role === "admin" || member.role === "reviewer");
    if (!published && !reviewable) return false;
    // 审核读放行（2026-12-10 ACL 修复）：candidate 是「私密→共享」人工关口，
    // reviewable 已约束同团队 reviewer/admin；否则 checkPermission 的
    // visibility=private 分支拒绝非 owner，审核前置读恒 403。deny 已检查。
    if (!published) return true;
    // Normalize only the status after selecting an explicit management workflow.
    // Visibility/private/restricted ACL rules still apply; this does not grant data-plane recall.
    return checkPermission({
      user: { user_id: ctx.userId }, asset: { ...asset, status: "active" },
      membership: member, action: "read", aclRecords: await this.allAclRecords(asset.asset_id), logger: this.logger,
    }).allowed;
  }

  /** Unauthorized metadata is null (router maps to 404); system role is no membership bypass. */
  async getAssetForCaller(assetId: string, ctx: V3AuthContext): Promise<AssetEntity | null> {
    const asset = await this.getAssetById(assetId);
    return asset && await this.canReadAssetMetadata(asset, ctx) ? asset : null;
  }

  /** Caller metadata visibility is filtered before pagination, never by instance-admin bypass. */
  async listAssetsForCaller(
    params: { team_id: string } & AssetFilter & PaginationParams,
    ctx: V3AuthContext,
  ): Promise<PaginatedResult<AssetEntity>> {
    const pagination = this.pag(params);
    const { team_id, limit: _limit, offset: _offset, ...filter } = params;
    if (!ctx.userId) return paginateArray([], pagination);
    const member = await this.store.getTeamMember(team_id, ctx.userId);
    if (!member || member.status !== "active") return paginateArray([], pagination);

    const result: AssetEntity[] = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const page = await this.store.listAssetsByTeam(team_id, { limit, offset }, filter);
      for (const asset of page.items) {
        if (await this.canReadAssetMetadata(asset, ctx)) result.push(asset);
      }
      if (offset + page.items.length >= page.total) break;
      offset += limit;
    }
    return paginateArray(result, pagination);
  }

  async touchAssetUsage(assetId: string): Promise<void> {
    if (!(await this.getAssetById(assetId))) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    await this.store.touchAssetUsage(assetId);
  }

  async listAgentFixedAssets(
    agentId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<FixedAssetBindingEntity>> {
    const page = await this.store.listAgentFixedAssets(agentId, pagination);
    return formatListResult(page, pagination);
  }

  /** Binding visibility is not authorization: evaluate the authenticated user's read ACL. */
  private async readableFixedAssets(
    agentId: string,
    ctx: V3AuthContext,
    assetTypes?: readonly string[],
  ): Promise<Array<{ binding: FixedAssetBindingEntity; asset: AssetEntity }>> {
    await this.getAgentForCaller(agentId, ctx);
    const callerId = this.requireCallerId(ctx);
    const visible: Array<{ binding: FixedAssetBindingEntity; asset: AssetEntity }> = [];
    for (let offset = 0; ; offset += 100) {
      const page = await this.store.listAgentFixedAssets(agentId, { limit: 100, offset }, { assetTypes });
      for (const binding of page.items) {
        const asset = await this.getAssetById(binding.asset_id);
        if (!asset || FILTERED_STATUSES.includes(asset.status)) continue;
        // Never use getAssetForCaller here: its management-owner shortcut skips deny ACLs.
        const permission = await this.checkAssetPermission({ user_id: callerId, asset_id: asset.asset_id, action: "read" });
        if (permission.allowed) visible.push({ binding, asset });
      }
      if (page.items.length === 0 || offset + page.items.length >= page.total) break;
    }
    return visible;
  }

  async listAgentFixedAssetsForCaller(
    agentId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<FixedAssetBindingEntity>> {
    const visible = await this.readableFixedAssets(agentId, ctx);
    return paginateArray(visible.map(({ binding }) => binding), pagination);
  }

  async summarizeAgentFixedAssetsForCaller(
    params: SummarizeAgentFixedAssetsParams,
    ctx: V3AuthContext,
  ): Promise<AgentFixedAssetSummaryResult> {
    const items: AgentFixedAssetSummary[] = [];
    for (const agentId of new Set(params.agent_ids)) {
      const visible = await this.readableFixedAssets(agentId, ctx);
      const counts: FixedAssetTypeCounts = { skill: 0, code_graph: 0, llm_wiki: 0, chat_memory: 0 };
      let total = 0;
      for (const { asset } of visible) {
        if (params.asset_id && asset.asset_id !== params.asset_id) continue;
        counts[asset.asset_type] += 1;
        total += 1;
      }
      items.push({ agent_id: agentId, counts, total });
    }
    return { items, total: items.length };
  }

  /**
   * 多 agent 固定资产分配汇总。缺失 agent / type 补 0；items 顺序与请求 agent_ids 一致。
   * 可选 asset_id：只统计绑定了该资产的行（用于 bound_agent_count）。
   */
  async summarizeAgentFixedAssetsByAgents(
    params: SummarizeAgentFixedAssetsParams,
  ): Promise<AgentFixedAssetSummaryResult> {
    const agentIds = [...new Set(params.agent_ids.filter((id) => id.length > 0))];
    if (agentIds.length === 0) {
      return { items: [], total: 0 };
    }

    const emptyCounts = (): FixedAssetTypeCounts => ({
      skill: 0,
      code_graph: 0,
      llm_wiki: 0,
      chat_memory: 0,
    });

    const rows = await this.store.summarizeAgentFixedAssetsByAgents(agentIds, {
      assetId: params.asset_id,
    });

    const byAgent = new Map<string, FixedAssetTypeCounts>();
    const totals = new Map<string, number>();
    for (const id of agentIds) {
      byAgent.set(id, emptyCounts());
      totals.set(id, 0);
    }
    for (const row of rows) {
      const counts = byAgent.get(row.agent_id);
      if (!counts) continue;
      if (row.asset_type in counts) {
        counts[row.asset_type] = row.cnt;
      }
      totals.set(row.agent_id, (totals.get(row.agent_id) ?? 0) + row.cnt);
    }

    const items: AgentFixedAssetSummary[] = agentIds.map((agent_id) => ({
      agent_id,
      counts: byAgent.get(agent_id) ?? emptyCounts(),
      total: totals.get(agent_id) ?? 0,
    }));

    return { items, total: items.length };
  }

  // ============================================================
  // AgentFixedAsset（canBindAsset 校验 + 详情聚合）
  // ============================================================
  async setAgentFixedAssets(agentId: string, bindings: FixedAssetBindingInput[]): Promise<void> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);

    for (const b of bindings) {
      const asset = await this.getAssetById(b.asset_id);
      if (!asset) {
        throw new MetadataError("asset_not_found", `asset not found: ${b.asset_id}`);
      }
      if (!canBindAsset(agent, asset)) {
        throw new MetadataError(
          "asset_not_bindable",
          `asset ${b.asset_id} (visibility=${asset.visibility}) cannot bind to agent ${agentId}`,
        );
      }
    }
    await this.store.setAgentFixedAssets(agentId, bindings);
  }

  /**
   * 追加一条 agent 绑定（保留已有绑定）。用于自动登记 chat_memory 资产等
   * 增量场景；不同于 setAgentFixedAssets 的全量替换。
   *
   * 校验：agent / asset 必须都在当前 instance；canBindAsset 必须通过。
   * 幂等：store 层靠 (agent_id, asset_id) unique 约束，重复调用无副作用。
   */
  async addAgentFixedAsset(agentId: string, b: FixedAssetBindingInput): Promise<void> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const asset = await this.getAssetById(b.asset_id);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${b.asset_id}`);
    if (!canBindAsset(agent, asset)) {
      throw new MetadataError(
        "asset_not_bindable",
        `asset ${b.asset_id} (visibility=${asset.visibility}) cannot bind to agent ${agentId}`,
      );
    }
    await this.store.addAgentFixedAsset(agentId, b);
  }

  /**
   * 幂等确保 (team, agent) 对应的 chat_memory 资产存在并已绑定到 agent。
   *
   * 首次调用时会同步完成三件事（严格顺序）：
   *   1. createAsset({asset_type:'chat_memory', visibility:'private',
   *      owner_user_id: agent.owner_user_id})
   *   2. store.addAgentFixedAsset(agent, {asset_id, injection_mode:'summary'})
   *   3. 写入进程内 LRU 缓存，后续同 (team, agent) 请求直接短路
   *
   * 幂等保证：
   *   - asset_id = chat_memory-{team}-{agent} 是稳定确定的
   *   - meta_assets.asset_id 是主键 → 并发 create 撞冲突后回读
   *   - meta_agent_fixed_assets (agent_id, asset_id) 是 unique → 重复
   *     addAgentFixedAsset 由 store 层吸收为 no-op
   *
   * 失败策略：本方法**会抛错**（agent_not_found / team_mismatch / DB 故障）。
   * 调用方（v2-router 里 handleConversationAdd）负责 catch + 只打 warn，
   * 不阻塞主流程 conversation 写入。
   */
  /** F2: a deprecated/rejected/archived chat_memory asset must not be recalled. */
  async isChatMemoryOffline(teamId: string, agentId: string): Promise<boolean> {
    const asset = await this.getAssetById(buildChatMemoryAssetId(teamId, agentId));
    return !!asset && ["deprecated", "rejected", "archived"].includes(asset.status);
  }

  async ensureChatMemoryAsset(params: {
    team_id: string;
    agent_id: string;
  }): Promise<AssetEntity> {
    const assetId = buildChatMemoryAssetId(params.team_id, params.agent_id);

    // 1. 缓存短路：已确认存在直接返回轻量占位（如果调用方需要实体，才回 store）
    //    实践中调用方并不消费返回值（fire-and-forget），命中缓存时不再查 store。
    if (this.ensuredChatMemoryAssets.has(assetId)) {
      const cached = await this.getAssetById(assetId);
      if (cached) return cached;
      // 缓存脏了（被外部删除）—— 清掉重来
      this.ensuredChatMemoryAssets.delete(assetId);
    }

    // 2. 拿 agent，取 owner + team 用于 create + canBindAsset
    //    先拉 agent 是为了在任何路径下都能校验 team_mismatch，同时后续 bind
    //    要用到 owner_user_id 作 created_by。
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) {
      throw new MetadataError(
        "agent_not_found",
        `cannot ensure chat_memory asset: agent ${params.agent_id} not found`,
      );
    }
    if (agent.team_id !== params.team_id) {
      throw new MetadataError(
        "team_mismatch",
        `cannot ensure chat_memory asset: agent ${params.agent_id} belongs to team ` +
        `${agent.team_id}, not ${params.team_id}`,
      );
    }

    // 3. 拿或建 asset：先看是否已在 store（冷启动 / 其他 pod 已建），否则新建。
    //    createAsset 遇主键冲突 = 并发 race，回读兜底。
    let asset = await this.getAssetById(assetId);
    if (!asset) {
      try {
        asset = await this.createAsset({
          asset_id: assetId,
          team_id: params.team_id,
          asset_type: "chat_memory",
          name: `Memory of ${agent.name}`,
          owner_user_id: agent.owner_user_id,
          source_type: "auto",
          // Team-visible agents expose team-shared memory; private agents stay owner-only.
          // Existing private assets are not auto-promoted: sharing still requires review.
          visibility: agent.visibility === "team" ? "team" : "private",
          status: "active",
        });
      } catch (err) {
        const raced = await this.getAssetById(assetId);
        if (raced) {
          asset = raced;
        } else {
          throw err;
        }
      }
    }

    // 4. 无论 asset 是新建还是已存在，都要**幂等**补一次绑定。
    //    上一次可能只完成 create、bind 阶段失败；bind 有 UNIQUE 约束，重复
    //    调用无副作用。这里直接调 store 跳过 addAgentFixedAsset 的重复校验
    //    —— 我们上面已经查过 agent / asset。
    await this.store.addAgentFixedAsset(params.agent_id, {
      asset_id: assetId,
      asset_type: "chat_memory",
      injection_mode: "summary",
      priority: 50,
      created_by: agent.owner_user_id,
    });

    this.rememberEnsuredChatMemoryAsset(assetId);
    return asset;
  }

  /** LRU-ish 记录：达到上限时淘汰最早写入的条目。 */
  private rememberEnsuredChatMemoryAsset(assetId: string): void {
    if (this.ensuredChatMemoryAssets.has(assetId)) return;
    if (this.ensuredChatMemoryAssets.size >= MetadataService.CHAT_MEMORY_ENSURE_CACHE_SIZE) {
      const oldest = this.ensuredChatMemoryAssets.keys().next().value;
      if (oldest !== undefined) this.ensuredChatMemoryAssets.delete(oldest);
    }
    this.ensuredChatMemoryAssets.set(assetId, true);
  }

  //  ============================================================
  //  Skill Asset — 同款 ensure 模式
  //  ============================================================

  /**
   * 登记 skill 资产并绑定到 agent。与 ensureChatMemoryAsset 同款 5 步结构：
   *
   *   1. LRU 短路（key = skill_id，即 asset_id）
   *   2. 查 agent 取 owner + 校验 team
   *   3. 幂等 createAsset（asset_id = skill_id）
   *   4. 幂等 addAgentFixedAsset（injection_mode = reference）
   *   5. 记入 LRU
   *
   * 幂等保证：
   *   - asset_id 即为外部 skill_id（core 层生成 skl-xxxx），稳定唯一
   *   - meta_assets.asset_id 主键 → 并发 create 冲突时回读
   *   - meta_agent_fixed_assets (agent_id, asset_id) UNIQUE → bind 幂等
   *
   * 失败策略：
   *   - v1 创建路径（onSkillCreated context）：抛出异常以中断 create，
   *     避免 "skill 落库但前端看不到" 的不可自愈状态
   *   - 读时自愈路径（onSkillAccessed context）：由调用方 try/catch，
   *     不影响 skill 返回
   */
  async ensureSkillAsset(params: {
    skill_id: string;
    team_id: string;
    agent_id: string;
    name: string;
    creation?: { visibility: "private" | "team"; owner_user_id: string; content_ref?: string };
  }): Promise<AssetEntity> {
    const assetId = params.skill_id; // skill_id === asset_id（约定）

    // 1. LRU 短路
    if (this.ensuredSkillAssets.has(assetId)) {
      const cached = await this.getAssetById(assetId);
      if (cached) return cached;
      this.ensuredSkillAssets.delete(assetId);
    }

    // 2. 拿 agent 取 owner + 校验 team
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) {
      throw new MetadataError(
        "agent_not_found",
        `cannot ensure skill asset: agent ${params.agent_id} not found`,
      );
    }
    if (agent.team_id !== params.team_id) {
      throw new MetadataError(
        "team_mismatch",
        `cannot ensure skill asset: agent ${params.agent_id} belongs to team ` +
        `${agent.team_id}, not ${params.team_id}`,
      );
    }

    const creation = params.creation;
    if (creation) {
      const user = await this.getUserById(creation.owner_user_id);
      const member = await this.getTeamMember(params.team_id, creation.owner_user_id);
      const team = await this.getTeamById(params.team_id);
      if (!user || user.status !== "active" || team?.status !== "active" || member?.status !== "active" || agent.status !== "active" ||
        (agent.visibility === "private" && agent.owner_user_id !== creation.owner_user_id)) throw new MetadataError("permission_denied", "active creator/team/agent scope required");
    }

    // 3. 幂等 createAsset
    //
    // 默认 visibility = "private"（2026-07 变更）：
    //   - 新建的 skill 默认只有 owner 和 team admin 能看到（严格私密）。
    //   - 想让 team 内所有人可读 → 用户显式在管控页切成"共享"（asset/update visibility=team）。
    //   - 想让特定 user/agent 可读 → 用 acl/grant + visibility=restricted。
    //
    // 为什么不是 "team"：Skill 内容常包含内部知识、脚本、凭证注释等，
    // "默认对整个 team 可见"对隐私敏感场景（例如个人调试用的 skill）不够安全。
    // 私密 → 主动共享的心智更符合直觉。
    let asset = await this.getAssetById(assetId);
    if (!asset) {
      try {
        const input: CreateAssetInput = {
          asset_id: assetId,
          team_id: params.team_id,
          asset_type: "skill",
          name: params.name,
          owner_user_id: creation?.owner_user_id ?? agent.owner_user_id,
          source_type: "extracted",
          visibility: creation?.visibility ?? "private",
          status: creation?.visibility === "team" ? "draft" : "active",
          content_ref: creation?.content_ref,
        };
        if (creation?.visibility === "team") {
          if (!creation.content_ref?.startsWith(`skill-initial:${assetId}:`)) throw new MetadataError("permission_denied", "native publication binding required");
          const user = await this.getUserById(creation.owner_user_id);
          asset = await this.createAssetForCaller(input, { token: "", userId: creation.owner_user_id, authEpoch: user!.auth_epoch, isAdmin: user!.user_type === "system_admin", isSystemAdmin: user!.user_type === "system_admin" });
        } else asset = await this.createAsset(input);
      } catch (err) {
        const raced = await this.getAssetById(assetId);
        if (raced) {
          asset = raced;
        } else {
          throw err;
        }
      }
    }

    // 4. 幂等 addAgentFixedAsset
    await this.store.addAgentFixedAsset(params.agent_id, {
      asset_id: assetId,
      asset_type: "skill",
      injection_mode: "reference",
      priority: 50,
      created_by: agent.owner_user_id,
    });

    this.rememberEnsuredSkillAsset(assetId);
    return asset;
  }

  /** LRU-ish 记录：达到上限时淘汰最早写入的条目。 */
  private rememberEnsuredSkillAsset(assetId: string): void {
    if (this.ensuredSkillAssets.has(assetId)) return;
    if (this.ensuredSkillAssets.size >= MetadataService.SKILL_ENSURE_CACHE_SIZE) {
      const oldest = this.ensuredSkillAssets.keys().next().value;
      if (oldest !== undefined) this.ensuredSkillAssets.delete(oldest);
    }
    this.ensuredSkillAssets.set(assetId, true);
  }

  async listAgentFixedAssetsWithDetailForCaller(
    params: ListWithDetailParams,
    ctx: V3AuthContext,
  ): Promise<AgentFixedAssetDetailResult> {
    const agent = await this.getAgentForCaller(params.agent_id, ctx);
    const pagination = this.pag(params);
    // Explicit existing owner-management contract: caller disables bindability
    // filtering AND usage touching. Ordinary list/summary paths remain unchanged.
    const ownerManagement = params.apply_visibility_filter === false && params.touch_usage === false &&
      agent.status === "active" && agent.owner_user_id === this.requireCallerId(ctx);
    let visible: Array<{binding:FixedAssetBindingEntity;asset:AssetEntity}>;
    if (ownerManagement) {
      const authority = await this.nativeSkillPublicationAuthority?.();
      const selected: Array<{binding:FixedAssetBindingEntity;asset:AssetEntity}> = [];
      for (let offset=0;;offset+=100) {
        const page = await this.store.listAgentFixedAssets(agent.agent_id,{limit:100,offset},{assetTypes:params.asset_types});
        for (const binding of page.items) {
          const asset = await this.getAssetForCaller(binding.asset_id,ctx);
          if (asset && asset.asset_type === "skill" && asset.owner_user_id === ctx.userId &&
              asset.team_id === agent.team_id && ["active","approved","draft","candidate","rejected"].includes(asset.status)) selected.push({binding,asset});
        }
        if (!page.items.length || offset+page.items.length>=page.total) break;
      }
      const db = this.governanceDb();
      const key = db.prepare("SELECT key_id FROM meta_user_keys WHERE key_value=? AND user_id=?").get(ctx.token,this.requireCallerId(ctx));
      if (!authority || !key || !Number.isSafeInteger(ctx.authEpoch)) throw new MetadataError("permission_denied","owner Skill binding authority unavailable");
      visible=[];
      // Last await above. Each item is fenced against original key, epoch,
      // membership, deny ACL, exact current asset and active selected agent.
      for (const item of selected) {
        this.assertNativeSkillReadSnapshot({skill_id:item.asset.asset_id,team_id:item.asset.team_id,version:0},
          {userId:this.requireCallerId(ctx),authEpoch:ctx.authEpoch!,keyId:String(key.key_id)},current=>{
            const currentAgent=db.prepare("SELECT * FROM meta_agents WHERE agent_id=? AND owner_user_id=? AND team_id=? AND status='active'").get(agent.agent_id,ctx.userId!,agent.team_id);
            const binding=db.prepare("SELECT 1 FROM meta_agent_fixed_assets WHERE agent_id=? AND asset_id=?").get(agent.agent_id,current.asset_id);
            if (!currentAgent || !binding || current.version !== item.asset.version || current.status !== item.asset.status || current.content_ref !== item.asset.content_ref || current.visibility !== item.asset.visibility) throw new MetadataError("permission_denied","owner Skill binding snapshot changed");
            const native=authority(current.asset_id,current);
            if (native.write_reserved || native.content_ref !== current.content_ref) throw new MetadataError("permission_denied","native Skill binding changed");
            // Binding can be allocation, not ownership. Never infer selected agent.
            if (native.owner_agent_id === agent.agent_id && native.owner_user_id === ctx.userId && native.team_id === agent.team_id) visible.push(item);
          },false,{ownerOnly:true});
      }
    } else {
      visible = await this.readableFixedAssets(params.agent_id, ctx, params.asset_types);
    }
    // Optional bindability filtering can only narrow the mandatory caller ACL filter.
    if (params.apply_visibility_filter) visible = visible.filter(({ asset }) => canBindAsset(agent, asset));
    const page = paginateArray(visible, pagination);
    const items: AgentAssetView[] = [];
    for (const { binding, asset } of page.items) {
      if (!ownerManagement && params.touch_usage) await this.store.touchAssetUsage(asset.asset_id);
      items.push({
        asset_id: asset.asset_id,
        asset_type: asset.asset_type,
        name: asset.name,
        description: asset.description ?? null,
        status: asset.status,
        visibility: asset.visibility,
        injection_mode: binding.injection_mode,
        priority: binding.priority,
        created_at: asset.created_at,
      });
    }
    return {
      agent: {
        agent_id: agent.agent_id,
        team_id: agent.team_id,
        owner_user_id: agent.owner_user_id,
        prompt: agent.prompt ?? null,
        visibility: agent.visibility,
        status: agent.status,
      },
      ...page,
      items,
    };
  }

  async listAgentFixedAssetsWithDetail(
    params: ListWithDetailParams,
  ): Promise<AgentFixedAssetDetailResult> {
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${params.agent_id}`);

    const pagination = this.pag(params);
    const assetTypes = params.asset_types && params.asset_types.length > 0
      ? params.asset_types
      : undefined;
    const bindingPage = await this.store.listAgentFixedAssets(params.agent_id, pagination, { assetTypes });
    const items: AgentAssetView[] = [];

    for (const b of bindingPage.items) {
      const asset = await this.getAssetById(b.asset_id);
      if (!asset) continue;

      if (FILTERED_STATUSES.includes(asset.status)) continue;

      if (params.apply_visibility_filter && !canBindAsset(agent, asset)) continue;

      if (params.touch_usage) {
        await this.store.touchAssetUsage(asset.asset_id);
      }

      items.push({
        asset_id: asset.asset_id,
        asset_type: asset.asset_type,
        name: asset.name,
        description: asset.description ?? null,
        status: asset.status,
        visibility: asset.visibility,
        injection_mode: b.injection_mode,
        priority: b.priority,
        created_at: asset.created_at,
      });
    }

    return {
      agent: {
        agent_id: agent.agent_id,
        team_id: agent.team_id,
        owner_user_id: agent.owner_user_id,
        prompt: agent.prompt ?? null,
        visibility: agent.visibility,
        status: agent.status,
      },
      items,
      total: bindingPage.total,
      limit: pagination.limit,
      offset: pagination.offset,
    };
  }

  // ============================================================
  // ACL
  // ============================================================
  async grantAcl(input: GrantAclInput): Promise<AclEntity> {
    const asset = await this.getAssetById(input.asset_id);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${input.asset_id}`);
    return this.store.grantAcl(input);
  }

  async revokeAcl(id: string): Promise<void> {
    await this.store.revokeAcl(id);
  }

  async listAclByAsset(assetId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<AclEntity>> {
    const page = await this.store.listAclByAsset(assetId, pagination);
    return formatListResult(page, pagination);
  }

  // ============================================================
  // 权限判定（懒加载 ACL）
  // ============================================================
  async checkAssetPermission(params: CheckPermissionParams): Promise<PermCheckResult> {
    const userId = await resolveUserId(this, params);
    const asset = await this.getAssetById(params.asset_id);
    if (!asset || asset.status === "archived") {
      return { allowed: false, reason: "asset_not_available" };
    }

    // Membership is mandatory even for owners; the pure checker retains legacy
    // owner-first behavior and cannot by itself enforce revocation at this boundary.
    const user = await this.store.getUserById(userId);
    const team = await this.store.getTeamById(asset.team_id);
    if (!user || user.status !== "active" || !team || team.status !== "active") return { allowed: false, reason: "inactive_subject_or_team" };
    const membership = await this.store.getTeamMember(asset.team_id, userId);
    if (!membership || membership.status !== "active") {
      return { allowed: false, reason: "not_team_member" };
    }

    // F2: explicit deny must be evaluated even when a role default would allow,
    // so ACL records are always loaded before the final decision.
    const action = params.action;
    const aclRecords = await this.allAclRecords(params.asset_id);
    return checkPermission({
      user: { user_id: userId },
      asset,
      membership,
      action,
      aclRecords,
      agentId: params.agent_id,
      logger: this.logger,
    });
  }

  /** 按用户过滤其有权限访问的资产列表（权限聚合后 offset 分页）。 */
  async listAccessibleAssets(params: ListAccessibleAssetsParams): Promise<PaginatedResult<AssetEntity>> {
    const userId = await resolveUserId(this, params);
    const action = params.action ?? "read";
    const pagination = this.pag(params);

    // visibility 白名单（服务端过滤，避免前端拿到不该看到的数据）
    const visFilter: Set<AssetEntity["visibility"]> | null = params.visibility
      ? new Set(Array.isArray(params.visibility) ? params.visibility : [params.visibility])
      : null;

    let teamIds: string[];
    if (params.team_id) {
      const member = await this.store.getTeamMember(params.team_id, userId);
      if (!member || member.status !== "active") {
        return paginateArray([], pagination);
      }
      teamIds = [params.team_id];
    } else {
      const allTeams: TeamEntity[] = [];
      let offset = 0;
      const limit = 100;
      while (true) {
        const page = await this.store.listTeamsByUser(userId, { limit, offset });
        allTeams.push(...page.items);
        if (offset + page.items.length >= page.total) break;
        offset += limit;
      }
      teamIds = allTeams.map((t) => t.team_id);
    }

    const result: AssetEntity[] = [];
    const seen = new Set<string>();

    for (const teamId of teamIds) {
      let offset = 0;
      const limit = 100;
      while (true) {
        const page = await this.store.listAssetsByTeam(
          teamId,
          { limit, offset },
          { asset_type: params.asset_type },
        );
        for (const asset of page.items) {
          if (seen.has(asset.asset_id)) continue;
          if (FILTERED_STATUSES.includes(asset.status)) continue;
          // visibility 白名单过滤（在权限判定前先剔除，节省 checkAssetPermission 开销）
          if (visFilter && !visFilter.has(asset.visibility)) continue;
          const perm = await this.checkAssetPermission({
            user_id: userId,
            asset_id: asset.asset_id,
            action,
            agent_id: params.agent_id,
          });
          const readable = perm.allowed && (action === "read" || (await this.checkAssetPermission({
            user_id: userId, asset_id: asset.asset_id, action: "read", agent_id: params.agent_id,
          })).allowed);
          if (readable) {
            seen.add(asset.asset_id);
            result.push(asset);
          }
        }
        if (offset + page.items.length >= page.total) break;
        offset += limit;
      }
    }

    result.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return paginateArray(result, pagination);
  }

  // ============================================================
  // Helpers
  // ============================================================
  private async assertTeamExists(teamId: string): Promise<void> {
    const team = await this.store.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
  }

  private requireCallerId(ctx: V3AuthContext): string {
    if (!ctx.userId) {
      throw new MetadataError("permission_denied", "authentication required");
    }
    return ctx.userId;
  }

  private assertCallerIsResourceOwner(ctx: V3AuthContext, ownerUserId: string): void {
    const callerId = this.requireCallerId(ctx);
    if (callerId !== ownerUserId) {
      throw new MetadataError("permission_denied", "caller is not resource owner");
    }
  }

  private async requireActiveTeamMember(ctx: V3AuthContext, teamId: string): Promise<TeamMemberEntity> {
    const callerId = this.requireCallerId(ctx);
    const user = await this.store.getUserById(callerId);
    const team = await this.store.getTeamById(teamId);
    if (!user || user.status !== "active" || !team || team.status !== "active") throw new MetadataError("permission_denied", "active user and team required");
    if (ctx.authEpoch !== undefined && ctx.authEpoch !== user.auth_epoch) throw new MetadataError("AUTH_EPOCH_STALE", "authorization epoch is stale");
    const member = await this.store.getTeamMember(teamId, callerId);
    if (!member || member.status !== "active") {
      throw new MetadataError("permission_denied", "not a team member");
    }
    return member;
  }

  private async assertCallerIsTeamAdmin(ctx: V3AuthContext, teamId: string): Promise<void> {
    const member = await this.requireActiveTeamMember(ctx, teamId);
    if (member.role !== "admin") {
      throw new MetadataError("permission_denied", "caller is not team admin");
    }
  }

  private async assertCallerIsTeamOwnerOrAdmin(ctx: V3AuthContext, teamId: string): Promise<TeamEntity> {
    const callerId = this.requireCallerId(ctx);
    const team = await this.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    await this.requireActiveTeamMember(ctx, teamId);
    if (team.owner_user_id === callerId) return team;
    await this.assertCallerIsTeamAdmin(ctx, teamId);
    return team;
  }

  private async assertCallerIsAgentOwner(ctx: V3AuthContext, agentId: string): Promise<AgentEntity> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    await this.requireActiveTeamMember(ctx, agent.team_id);
    this.assertCallerIsResourceOwner(ctx, agent.owner_user_id);
    return agent;
  }

  /**
   * agent 固定资产写操作的权限：owner 本人，或该 agent 所属团队的 team admin。
   * 用于冷启动「admin 代新用户挂载默认 Agent 资产」等场景（参照 asset 的
   * assertCallerIsAssetOwnerOrTeamAdmin 先例，放通 team admin）。
   */
  private async assertCallerIsAgentOwnerOrTeamAdmin(ctx: V3AuthContext, agentId: string): Promise<AgentEntity> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const callerId = this.requireCallerId(ctx);
    await this.requireActiveTeamMember(ctx, agent.team_id);
    if (agent.owner_user_id === callerId) return agent;
    await this.assertCallerIsTeamAdmin(ctx, agent.team_id);
    return agent;
  }

  private async assertCallerIsTaskCreator(ctx: V3AuthContext, taskId: string): Promise<TaskEntity> {
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    await this.requireActiveTeamMember(ctx, task.team_id);
    this.assertCallerIsResourceOwner(ctx, task.creator_user_id);
    return task;
  }

  private async assertCallerIsAssetOwner(ctx: V3AuthContext, assetId: string, action: Permission = "write"): Promise<AssetEntity> {
    const asset = await this.getAssetById(assetId);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    await this.assertAssetManagementAction(ctx, asset, action);
    this.assertCallerIsResourceOwner(ctx, asset.owner_user_id);
    return asset;
  }

  private async assertCallerIsAssetOwnerOrTeamAdmin(ctx: V3AuthContext, assetId: string, action: Permission = "read"): Promise<AssetEntity> {
    const asset = await this.getAssetById(assetId);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    const member = await this.assertAssetManagementAction(ctx, asset, action);
    if (asset.owner_user_id !== ctx.userId && member.role !== "admin") {
      throw new MetadataError("permission_denied", "asset owner or team admin required");
    }
    return asset;
  }

  // ============================================================
  // Caller-scoped mutations（L-12 / L-14）
  // ============================================================
  async createTeamForCaller(input: CreateTeamInput, ctx: V3AuthContext): Promise<TeamEntity> {
    this.assertCallerIsResourceOwner(ctx, input.owner_user_id);
    this.assertCapturePolicyUnchanged(undefined, input.metadata_json);
    return this.createTeam(input);
  }

  async updateTeamForCaller(
    teamId: string,
    patch: Partial<TeamEntity>,
    ctx: V3AuthContext,
  ): Promise<TeamEntity> {
    const current = await this.assertCallerIsTeamOwnerOrAdmin(ctx, teamId);
    if (patch.metadata_json !== undefined) {
      const db = this.governanceDb();
      return this.store.runGovernanceTransaction!(() => {
        const fresh = db.prepare("SELECT * FROM meta_teams WHERE team_id = ?").get(teamId)!;
        const member = this.syncMember(db, this.requireCallerId(ctx), teamId, ctx.authEpoch);
        if (fresh.owner_user_id !== ctx.userId && member.role !== "admin") throw new MetadataError("permission_denied", "team owner/admin required");
        this.assertCapturePolicyUnchanged(String(fresh.metadata_json), patch.metadata_json);
        return this.store.updateTeam(teamId, patch) as TeamEntity;
      });
    }
    return this.updateTeam(teamId, patch);
  }

  async deleteTeamsForCaller(teamIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const teamId of teamIds) {
      await this.assertCallerIsTeamOwnerOrAdmin(ctx, teamId);
    }
    return this.deleteTeams(teamIds);
  }

  async addTeamMemberForCaller(input: AddTeamMemberInput, ctx: V3AuthContext): Promise<TeamMemberEntity> {
    await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    const callerId = this.requireCallerId(ctx);
    // 「添加成员」不应用来改自己的角色；选自己 + role=member 会把 admin 降级。
    if (input.user_id === callerId) {
      throw new MetadataError("permission_denied", "cannot add yourself as a team member");
    }
    const member = await this.addTeamMember(input);
    await this.appendAudit("team.member.add", callerId, {
      user_id: member.user_id,
      role: member.role,
      status: member.status,
    }, { team_id: input.team_id });
    return member;
  }

  async removeTeamMemberForCaller(teamId: string, userId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerIsTeamAdmin(ctx, teamId);
    const team = await this.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    if (userId === team.owner_user_id) {
      throw new MetadataError("permission_denied", "cannot remove team owner");
    }
    await this.removeTeamMember(teamId, userId);
    await this.appendAudit("team.member.remove", this.requireCallerId(ctx), { user_id: userId }, { team_id: teamId });
  }

  async getTeamForCaller(teamId: string, ctx: V3AuthContext): Promise<TeamEntity> {
    // F2: team metadata is visible only to active members. A service credential
    // or a forged body subject is not membership.
    await this.requireActiveTeamMember(ctx, teamId);
    const team = await this.getTeamById(teamId);
    if (!team || team.status !== "active") {
      throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    }
    return team;
  }

  async getAgentForCaller(agentId: string, ctx: V3AuthContext): Promise<AgentEntity> {
    const agent = await this.getAgentById(agentId);
    if (!agent || agent.status !== "active") {
      throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    }
    await this.requireActiveTeamMember(ctx, agent.team_id);
    if (agent.visibility === "private" && agent.owner_user_id !== ctx.userId) {
      throw new MetadataError("permission_denied", "private agent is owner-only");
    }
    return agent;
  }

  async assertActiveMembership(userId: string, teamId: string): Promise<TeamMemberEntity> {
    const member = await this.store.getTeamMember(teamId, userId);
    if (!member || member.status !== "active") {
      throw new MetadataError("permission_denied", "not an active team member");
    }
    return member;
  }

  /**
   * Caller-scoped accessible-asset listing. The body subject is only accepted
   * when it exactly matches the authenticated caller; it is never trusted as
   * an authorization source.
   */
  async listAccessibleAssetsForCaller(
    params: ListAccessibleAssetsParams,
    ctx: V3AuthContext,
  ): Promise<PaginatedResult<AssetEntity>> {
    const callerId = this.requireCallerId(ctx);
    if ((params.user_id && params.user_id !== callerId) || (params.user_key && params.user_key !== ctx.token)) {
      throw new MetadataError("permission_denied", "body subject does not match authenticated caller");
    }
    return this.listAccessibleAssets({ ...params, user_id: callerId, user_key: undefined });
  }

  /**
   * Caller-scoped permission check. `acl/check` must answer for the
   * authenticated caller, not for a body-supplied subject.
   */
  async checkAssetPermissionForCaller(
    params: CheckPermissionParams,
    ctx: V3AuthContext,
  ): Promise<PermCheckResult> {
    const callerId = this.requireCallerId(ctx);
    if ((params.user_id && params.user_id !== callerId) || (params.user_key && params.user_key !== ctx.token)) {
      throw new MetadataError("permission_denied", "body subject does not match authenticated caller");
    }
    return this.checkAssetPermission({ ...params, user_id: callerId, user_key: undefined });
  }

  async listTeamMembersForCaller(
    teamId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<TeamMemberView>> {
    await this.requireActiveTeamMember(ctx, teamId);
    const page = await this.store.listTeamMembersWithProfile(teamId, pagination);
    return formatListResult(page, pagination);
  }

  async getTeamMemberForCaller(
    teamId: string,
    userId: string,
    ctx: V3AuthContext,
  ): Promise<TeamMemberView> {
    await this.requireActiveTeamMember(ctx, teamId);
    const member = await this.store.getTeamMemberWithProfile(teamId, userId);
    if (!member) {
      throw new MetadataError("member_not_found", `member not found: ${teamId}/${userId}`);
    }
    return member;
  }

  async createAgentForCaller(input: CreateAgentInput, ctx: V3AuthContext): Promise<AgentEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    // owner 本人，或该 team 的 team admin（admin 代新用户创建默认 Agent）
    const callerId = this.requireCallerId(ctx);
    if (input.owner_user_id !== callerId) {
      await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    }
    this.assertCapturePolicyUnchanged(undefined, input.metadata_json);
    return this.createAgent(input);
  }

  async updateAgentForCaller(
    agentId: string,
    patch: Partial<AgentEntity>,
    ctx: V3AuthContext,
  ): Promise<AgentEntity> {
    const current = await this.assertCallerIsAgentOwner(ctx, agentId);
    if (patch.metadata_json !== undefined) {
      const db = this.governanceDb();
      return this.store.runGovernanceTransaction!(() => {
        const fresh = db.prepare("SELECT * FROM meta_agents WHERE agent_id = ?").get(agentId)!;
        this.syncMember(db, this.requireCallerId(ctx), String(fresh.team_id), ctx.authEpoch);
        if (fresh.owner_user_id !== ctx.userId) throw new MetadataError("permission_denied", "agent owner required");
        this.assertCapturePolicyUnchanged(String(fresh.metadata_json), patch.metadata_json);
        return this.store.updateAgent(agentId, patch) as AgentEntity;
      });
    }
    return this.updateAgent(agentId, patch);
  }

  async deleteAgentsForCaller(agentIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const agentId of agentIds) {
      await this.assertCallerIsAgentOwner(ctx, agentId);
    }
    return this.deleteAgents(agentIds);
  }

  async archiveAgentForCaller(agentId: string, ctx: V3AuthContext): Promise<AgentEntity> {
    const agent = await this.assertCallerIsAgentOwner(ctx, agentId);
    const archived = await this.archiveAgent(agentId, this.requireCallerId(ctx), ctx.authEpoch);
    await this.appendAudit("agent.archive", this.requireCallerId(ctx), { agent_id: agentId, status: archived.status }, { team_id: agent.team_id });
    return archived;
  }

  async createTaskForCaller(
    input: CreateTaskInput,
    ctx: V3AuthContext,
    receipt?: { operation: TaskImportOperation; itemIndex: number; externalId: string },
  ): Promise<TaskEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    this.assertCallerIsResourceOwner(ctx, input.creator_user_id);
    for (const link of input.linked_agents ?? []) {
      await this.getAgentForCaller(link.agent_id, ctx);
    }
    if (!receipt) return this.createTask(input);
    if ((input.linked_agents?.length ?? 0) !== 0 || input.task_id !== undefined) {
      throw new MetadataError("task_import_conflict", "import receipt requires an unlinked generated task");
    }
    const binding = JSON.parse(receipt.operation.bindingJson);
    if (binding.actor_id !== ctx.userId || binding.team_id !== input.team_id ||
        binding.auth_epoch !== ctx.authEpoch || binding.key_digest !== createHash("sha256").update(ctx.token).digest("hex")) {
      throw new MetadataError("task_import_conflict", "import caller binding changed");
    }
    try {
      return this.nativeTaskImportStore().createTaskWithImportReceipt(input, {
        operationId: receipt.operation.operationId,
        bindingJson: receipt.operation.bindingJson,
        itemIndex: receipt.itemIndex,
        externalId: receipt.externalId,
        assertCurrent: () => {
          const db = this.governanceDb();
          this.syncMember(db, this.requireCallerId(ctx), input.team_id, ctx.authEpoch);
          this.syncCallerKey(db, ctx);
        },
      });
    } catch (err) {
      if (err instanceof MetadataError) throw err;
      // Do not retry, turn a possibly committed write into failure, or erase its claim.
      throw new MetadataError("task_import_unknown", "import write outcome unknown; automatic replay forbidden");
    }
  }

  async updateTaskForCaller(
    taskId: string,
    patch: Partial<TaskEntity>,
    ctx: V3AuthContext,
  ): Promise<TaskEntity> {
    await this.assertCallerIsTaskCreator(ctx, taskId);
    return this.updateTask(taskId, patch);
  }

  async deleteTasksForCaller(taskIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const taskId of taskIds) {
      await this.assertCallerIsTaskCreator(ctx, taskId);
    }
    return this.deleteTasks(taskIds);
  }

  async archiveTaskForCaller(taskId: string, ctx: V3AuthContext): Promise<TaskEntity> {
    const task = await this.assertCallerIsTaskCreator(ctx, taskId);
    const archived = await this.archiveTask(taskId);
    await this.appendAudit("task.archive", this.requireCallerId(ctx), { task_id: taskId, status: archived.status }, { team_id: task.team_id });
    return archived;
  }

  /**
   * 外部来源导入门控：team 存在 + caller 是该 team 的 active member。
   *
   * 供 task-source 模块调用（import-service 无法访问本类的 private 门控）。
   * 与 createTaskForCaller 的前两步同语义，只是把「resource owner」那步留给
   * createTaskForCaller 自己（creator 恒为 caller）。
   */
  async assertExternalTaskImportAllowed(teamId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertTeamExists(teamId);
    await this.requireActiveTeamMember(ctx, teamId);
    const current = await this.verifyAuth(ctx.token);
    if (!current || current.user_id !== ctx.userId || !Number.isSafeInteger(ctx.authEpoch) || current.auth_epoch !== ctx.authEpoch) {
      throw new MetadataError("permission_denied", "original caller key or epoch is no longer valid");
    }
    // Last check is synchronous on native SQLite, immediately before the caller dispatches.
    if (this.store.getRawDb) {
      const db = this.store.getRawDb();
      this.syncMember(db, this.requireCallerId(ctx), teamId, ctx.authEpoch);
      this.syncCallerKey(db, ctx);
    }
  }

  private nativeTaskImportStore(): Pick<SqliteMetadataStore,
    "beginTaskImport" | "createTaskWithImportReceipt" | "finishTaskImport"> {
    const native = this.store as unknown as Partial<Pick<SqliteMetadataStore,
      "beginTaskImport" | "createTaskWithImportReceipt" | "finishTaskImport">>;
    if (!native.beginTaskImport || !native.createTaskWithImportReceipt || !native.finishTaskImport ||
        !this.store.getRawDb || !this.store.runGovernanceTransaction) {
      throw new MetadataError("task_import_backend_unsupported", "durable import requires native SQLite receipt hooks");
    }
    return native as Pick<SqliteMetadataStore, "beginTaskImport" | "createTaskWithImportReceipt" | "finishTaskImport">;
  }

  async beginTaskImportForCaller(
    operationId: string, providerId: string, teamId: string,
    items: Array<{ external_id: string; item_type: string; scope: string }>,
    ctx: V3AuthContext,
  ): Promise<{ operation: TaskImportOperation; replay: TaskImportReceiptResult | null }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(operationId)) {
      throw new MetadataError("task_import_conflict", "invalid import operation_id");
    }
    await this.assertExternalTaskImportAllowed(teamId, ctx);
    const actorId = this.requireCallerId(ctx);
    const operation: TaskImportOperation = {
      operationId,
      bindingJson: JSON.stringify({
        version: 1, actor_id: actorId, team_id: teamId, provider_id: providerId,
        key_digest: createHash("sha256").update(ctx.token).digest("hex"),
        auth_epoch: ctx.authEpoch,
        items: items.map(i => ({ external_id: i.external_id, item_type: i.item_type, scope: i.scope })),
        request_digest: createHash("sha256").update(JSON.stringify({
          provider_id: providerId, team_id: teamId,
          items: items.map(i => ({ external_id: i.external_id, item_type: i.item_type, scope: i.scope })),
        })).digest("hex"),
      }),
    };
    const native = this.nativeTaskImportStore();
    let claim: ReturnType<SqliteMetadataStore["beginTaskImport"]>;
    try {
      claim = native.beginTaskImport(operation.operationId, operation.bindingJson, () => {
        const db = this.governanceDb();
        this.syncMember(db, actorId, teamId, ctx.authEpoch);
        this.syncCallerKey(db, ctx);
      });
    } catch (err) {
      if (err instanceof MetadataError) throw err;
      throw new MetadataError("task_import_unknown", "import claim outcome unknown; automatic replay forbidden");
    }
    if (claim.state === "conflict") throw new MetadataError("task_import_conflict", "operation_id belongs to a different request or caller binding");
    if (claim.state === "unknown") throw new MetadataError("task_import_unknown", "import is in flight or incomplete; automatic replay forbidden");
    return { operation, replay: claim.resultJson === null ? null : JSON.parse(claim.resultJson) as TaskImportReceiptResult };
  }

  finishTaskImport(operation: TaskImportOperation, result: TaskImportReceiptResult): TaskImportReceiptResult {
    try {
      // Records only known outcomes; not a task write. Revocation may already have stopped the loop.
      return JSON.parse(this.nativeTaskImportStore().finishTaskImport(
        operation.operationId, operation.bindingJson, JSON.stringify(result),
      )) as TaskImportReceiptResult;
    } catch {
      throw new MetadataError("task_import_unknown", "import completion outcome unknown; automatic replay forbidden");
    }
  }

  async linkTaskAgentForCaller(
    taskId: string,
    agentId: string,
    roleInTask: string | undefined,
    ctx: V3AuthContext,
  ): Promise<TaskAgentEntity> {
    await this.assertCallerIsTaskCreator(ctx, taskId);
    await this.getAgentForCaller(agentId, ctx);
    return this.linkTaskAgent(taskId, agentId, roleInTask);
  }

  async unlinkTaskAgentForCaller(taskId: string, agentId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerIsTaskCreator(ctx, taskId);
    return this.unlinkTaskAgent(taskId, agentId);
  }

  async appendParticipationLogForCaller(
    input: AppendParticipationLogInput,
    ctx: V3AuthContext,
  ): Promise<ParticipationLogEntity> {
    await this.requireActiveTeamMember(ctx, input.team_id);
    const callerId = this.requireCallerId(ctx);
    if (input.user_id !== callerId) {
      await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    }
    return this.appendParticipationLog(input);
  }

  async listParticipationLogsForCaller(
    filter: ParticipationLogFilter,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<ParticipationLogEntity>> {
    await this.requireActiveTeamMember(ctx, filter.team_id);
    return this.listParticipationLogs(filter, pagination);
  }

  async createAssetForCaller(input: CreateAssetInput, ctx: V3AuthContext): Promise<AssetEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    this.assertCallerIsResourceOwner(ctx, input.owner_user_id);
    if (input.status !== undefined && input.status !== "draft") throw new MetadataError("governance_field_forbidden", "create must start as draft; use submit/review");
    const meta = this.parseMetadata(input.metadata_json);
    if (["review", "offline", "publication_state", "team_interaction_capture"].some((key) => key in meta)) throw new MetadataError("governance_field_forbidden", "reserved governance metadata");
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      this.syncMember(db, this.requireCallerId(ctx), input.team_id, ctx.authEpoch);
      const created = this.store.createAsset({ ...input, status: "draft" }) as AssetEntity;
      db.prepare("INSERT INTO meta_asset_versions(asset_id, version, snapshot_json, action, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(created.asset_id, created.version, JSON.stringify(created), "create", ctx.userId!, created.created_at);
      db.prepare("INSERT INTO meta_audit_events(event, actor_id, team_id, asset_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("asset.create", ctx.userId!, created.team_id, created.asset_id, JSON.stringify({ status: created.status, version: created.version, source_ref: created.source_ref ?? null }), created.created_at);
      return created;
    });
  }


  async appendAudit(event: string, actorId: string, detail: Record<string, unknown> = {}, scope: { team_id?: string | null; asset_id?: string | null } = {}): Promise<void> {
    const store = this.store as unknown as { appendAuditEvent?: (input: { event: string; actor_id: string; team_id?: string | null; asset_id?: string | null; detail_json: string }) => Promise<void> | void };
    if (!store.appendAuditEvent) return;
    await store.appendAuditEvent({ event, actor_id: actorId, team_id: scope.team_id ?? null, asset_id: scope.asset_id ?? null, detail_json: JSON.stringify(detail) });
  }

  /**
   * Audit write that must be durable. Callers that gate an irreversible action
   * on an audit record use this instead of appendAudit(), which may silently
   * no-op on stores without audit support.
   */
  async appendRequiredAudit(event: string, actorId: string, detail: Record<string, unknown> = {}, scope: { team_id?: string | null; asset_id?: string | null } = {}): Promise<void> {
    if (!actorId || actorId.trim().length === 0) throw new Error("AUDIT_ACTOR_REQUIRED");
    const store = this.store as unknown as { appendAuditEvent?: (input: { event: string; actor_id: string; team_id?: string | null; asset_id?: string | null; detail_json: string }) => Promise<void> | void };
    if (!store.appendAuditEvent) throw new Error("AUDIT_PERSISTENCE_UNAVAILABLE");
    await store.appendAuditEvent({ event, actor_id: actorId, team_id: scope.team_id ?? null, asset_id: scope.asset_id ?? null, detail_json: JSON.stringify(detail) });
  }

  async listAuditEvents(teamId: string, ctx: V3AuthContext, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<Array<{ id: number; event: string; actor_id: string; team_id: string | null; asset_id: string | null; detail_json: string; created_at: string }>> {
    const member = await this.assertActiveMembership(ctx.userId!, teamId);
    if (member.role !== "admin" && member.role !== "reviewer" && !ctx.isSystemAdmin) {
      throw new MetadataError("permission_denied", "audit read requires reviewer or team admin");
    }
    const store = this.store as unknown as { listAuditEvents?: (filter: { team_id?: string; limit: number; offset: number }) => Promise<Array<{ id: number; event: string; actor_id: string; team_id: string | null; asset_id: string | null; detail_json: string; created_at: string }>> | Array<{ id: number; event: string; actor_id: string; team_id: string | null; asset_id: string | null; detail_json: string; created_at: string }> };
    if (!store.listAuditEvents) return [];
    return await store.listAuditEvents({ team_id: teamId, limit: pagination.limit, offset: pagination.offset });
  }

  async appendAssetVersion(asset: AssetEntity, action: string, actorId: string): Promise<void> {
    const store = this.store as unknown as { appendAssetVersion?: (input: { asset_id: string; version: number; snapshot_json: string; action: string; actor_id: string }) => Promise<void> | void };
    if (!store.appendAssetVersion) return;
    await store.appendAssetVersion({ asset_id: asset.asset_id, version: asset.version, snapshot_json: JSON.stringify(asset), action, actor_id: actorId });
  }

  /** Offline history is an admin-only management read, never a shared-read permission. */
  private async canReadAssetHistory(asset: AssetEntity, ctx: V3AuthContext): Promise<boolean> {
    if (asset.status === "deprecated" || asset.status === "archived") {
      if (!ctx.userId) return false;
      const member = await this.store.getTeamMember(asset.team_id, ctx.userId);
      if (!member || member.status !== "active" || member.role !== "admin") return false;
      // Reuse live user/team/epoch, deny and visibility checks. Normalization is
      // local to this history endpoint; private remains owner-only, even for admin.
      return this.canReadAssetMetadata({ ...asset, status: "active" }, ctx);
    }
    return this.canReadAssetMetadata(asset, ctx);
  }

  async listAssetVersionsForCaller(assetId: string, ctx: V3AuthContext): Promise<Array<{ version: number; snapshot_json: string; action: string; actor_id: string; created_at: string }>> {
    const current = await this.getAssetById(assetId);
    if (!current || !await this.canReadAssetHistory(current, ctx)) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    // Do not even query history until the current resource has passed authorization.
    const versions = await this.listAssetVersions(assetId);
    const visible: typeof versions = [];
    for (const row of versions) {
      let snapshot: AssetEntity;
      try { snapshot = JSON.parse(row.snapshot_json); } catch { continue; }
      // Snapshots are separately authorized; publishing today must not expose old
      // private drafts or historical data from another team. Preserve all stored rows.
      if (!snapshot || snapshot.asset_id !== assetId || snapshot.team_id !== current.team_id ||
        typeof snapshot.owner_user_id !== "string" || typeof snapshot.status !== "string" ||
        typeof snapshot.visibility !== "string") continue;
      if (await this.canReadAssetHistory(snapshot, ctx)) visible.push(row);
    }
    return visible;
  }

  async listAssetVersions(assetId: string): Promise<Array<{ version: number; snapshot_json: string; action: string; actor_id: string; created_at: string }>> {
    const store = this.store as unknown as { listAssetVersions?: (id: string) => Promise<Array<{ version: number; snapshot_json: string; action: string; actor_id: string; created_at: string }>> | Array<{ version: number; snapshot_json: string; action: string; actor_id: string; created_at: string }> };
    if (!store.listAssetVersions) return [];
    return await store.listAssetVersions(assetId);
  }

  /** Lock, fresh authorization, state + CAS + immutable snapshot + audit: one SQLite transaction. */
  private mutateGovernedAsset(
    assetId: string, expectedVersion: number | undefined, ctx: V3AuthContext,
    action: "submit" | "approve" | "reject" | "offline" | "update" | "archive" | "share",
    patch: Partial<AssetEntity> = {}, note?: string,
    nativeAuthority?: (assetId: string) => { native_version: number; content_ref: string; write_reserved: boolean; owner_agent_id?: string; owner_user_id?: string; team_id?: string },
  ): AssetEntity {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(assetId) as unknown as AssetEntity | undefined;
      if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
      const actorId = this.requireCallerId(ctx);
      const member = this.syncMember(db, actorId, asset.team_id, ctx.authEpoch);
      this.syncCallerKey(db, ctx);
      if (this.syncAssetDeny(db, assetId, actorId, member, "write")) {
        throw new MetadataError("permission_denied", "explicit deny: write");
      }
      if (action === "approve" || action === "reject") {
        if (!["reviewer", "admin"].includes(member.role) || actorId === asset.owner_user_id) {
          throw new MetadataError("permission_denied", "independent reviewer or team admin required");
        }
        if (!this.syncCanReadAssetMetadata(db, asset, ctx)) throw new MetadataError("permission_denied", "reviewer metadata read required");
      } else if (action === "offline" || action === "archive") {
        if (member.role !== "admin") throw new MetadataError("permission_denied", "active team admin required for offline/archive");
      } else if (actorId !== asset.owner_user_id) {
        throw new MetadataError("permission_denied", "asset owner required");
      }
      const expected = expectedVersion;
      if (!Number.isSafeInteger(expected) || expected! < 1) {
        throw new MetadataError("expected_version_required", "positive expected_version is required");
      }
      if (asset.version !== expected) {
        throw new MetadataError("version_conflict", "asset version changed", {
          asset_id: assetId, expected_version: expected, current_version: asset.version, current_status: asset.status,
        });
      }
      if (["submit", "approve", "reject"].includes(action) && asset.asset_type === "skill" &&
        asset.content_ref?.startsWith("skill-initial:") && asset.visibility === "private") {
        throw new MetadataError("permission_denied", "private native Skill first review is not authorized");
      }
      if ((action === "submit" || action === "approve") && asset.asset_type === "skill" && asset.content_ref?.startsWith("skill-initial:")) {
        if (!nativeAuthority) throw new MetadataError("governance_backend_unsupported", "native Skill publication authority unavailable");
        const current = nativeAuthority(assetId);
        if (current.write_reserved || current.content_ref !== asset.content_ref) throw new MetadataError("version_conflict", "native Skill content/resources changed or write reserved");
      }
      const meta = this.parseMetadata(asset.metadata_json);
      let changes: Partial<AssetEntity>;
      if (action === "submit") {
        if (!["draft", "rejected"].includes(asset.status)) throw new MetadataError("invalid_asset_state", `cannot submit from ${asset.status}`);
        changes = { status: "candidate" };
      } else if (action === "approve" || action === "reject") {
        if (asset.status !== "candidate") throw new MetadataError("invalid_asset_state", `cannot review from ${asset.status}`);
        meta.review = { decision: action, reviewer: actorId, note: note ?? null, reviewed_at: new Date().toISOString() };
        // 批准即兑现「私密→共享」（2026-12-10 治理定稿）：candidate 审核通过后
        // private 资产升级为 team 可见；拒绝维持原 visibility（保持私密）。
        changes = action === "approve"
          ? { status: "approved", visibility: asset.visibility === "private" ? "team" : asset.visibility, metadata_json: JSON.stringify(meta) }
          : { status: "rejected", metadata_json: JSON.stringify(meta) };
      } else if (action === "offline" || action === "archive") {
        if (["deprecated", "archived"].includes(asset.status)) throw new MetadataError("invalid_asset_state", "asset already offline");
        meta.offline = { by: actorId, reason: note ?? null, at: new Date().toISOString() };
        changes = { status: action === "archive" ? "archived" : "deprecated", metadata_json: JSON.stringify(meta) };
      } else if (action === "share") {
        // Explicit in-place owner promotion; native records and historical read rules stay unchanged.
        if (asset.asset_type !== "chat_memory" || asset.source_type !== "auto") throw new MetadataError("permission_denied", "only canonical auto chat memory may be shared");
        if (asset.visibility !== "private") throw new MetadataError("invalid_asset_state", `cannot share a ${asset.visibility} asset to team`);
        if (asset.status !== "active") throw new MetadataError("invalid_asset_state", `cannot share asset from status ${asset.status}`);
        if (asset.expires_at != null && (!Number.isFinite(Date.parse(asset.expires_at)) || Date.parse(asset.expires_at) <= Date.now())) {
          throw new MetadataError("permission_denied", "expired chat memory cannot be shared");
        }
        const agents = db.prepare(`SELECT a.* FROM meta_agents a JOIN meta_agent_fixed_assets b ON b.agent_id = a.agent_id
          WHERE a.team_id = ? AND b.asset_id = ? AND b.asset_type = 'chat_memory'`).all(asset.team_id, assetId) as unknown as AgentEntity[];
        const agent = agents.find((candidate) => buildChatMemoryAssetId(asset.team_id, candidate.agent_id) === assetId);
        if (!agent || agent.status !== "active" || agent.visibility !== "team" || agent.owner_user_id !== actorId) {
          throw new MetadataError("permission_denied", "canonical active team-visible memory agent and binding required");
        }
        if ((["share", "write"] as const).some((permission) => this.syncAssetDeny(db, assetId, actorId, member, permission, agent.agent_id))) {
          throw new MetadataError("permission_denied", "explicit deny: share or write");
        }
        changes = { visibility: "team", status: "draft" };
      } else {
        if (asset.asset_type === "skill" && asset.content_ref?.startsWith("skill-initial:") && patch.content_ref !== undefined && (typeof patch.content_ref !== "string" || !patch.content_ref.startsWith(`skill-initial:${assetId}:`))) throw new MetadataError("governance_field_forbidden", "native Skill publication binding cannot be removed or replaced by an external reference");
        const forbidden = ["asset_id", "owner_user_id", "team_id", "version", "asset_type", "source_type", "status"];
        if (forbidden.some((key) => Object.prototype.hasOwnProperty.call(patch, key))) {
          throw new MetadataError("governance_field_forbidden", "identity, status and version must not be patched");
        }
        // KP-16 narrow scope-only exception: an ACTIVE chat_memory asset may change its
        // visibility alone (owner-only check above is retained; the expected_version CAS,
        // version bump, version snapshot and audit record below apply as for every verb).
        // Any other patch on an active asset — or any patch mixing visibility with other
        // fields — still hits the draft/rejected-only rule below, exactly as before.
        const chatMemoryScopeOnly = asset.asset_type === "chat_memory" && asset.status === "active" &&
          patch.visibility !== undefined && Object.keys(patch).length === 1;
        if (!chatMemoryScopeOnly) {
          if (!["draft", "rejected"].includes(asset.status)) throw new MetadataError("invalid_asset_state", "only own draft/rejected asset may be edited; published content is immutable");
          if (patch.visibility === "team" && asset.visibility !== "team") {
            throw new MetadataError("permission_denied", "personal-to-team migration needs separate explicit authorization");
          }
        }
        if (patch.metadata_json !== undefined) {
          const nextMeta = this.parseMetadata(patch.metadata_json);
          for (const key of ["review", "offline", "publication_state", "owner_user_id", "team_id", "version", "team_interaction_capture"]) {
            if (JSON.stringify(nextMeta[key]) !== JSON.stringify(meta[key])) throw new MetadataError("governance_field_forbidden", `reserved metadata field: ${key}`);
          }
        }
        changes = patch;
      }
      const append = (snapshot: AssetEntity, verb: string) => db.prepare(
        "INSERT INTO meta_asset_versions(asset_id, version, snapshot_json, action, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(assetId, snapshot.version, JSON.stringify(snapshot), verb, actorId, new Date().toISOString());
      // Capture a legacy baseline without changing/deleting any historical row.
      if (!db.prepare("SELECT 1 FROM meta_asset_versions WHERE asset_id = ? AND version = ?").get(assetId, asset.version)) append(asset, "baseline");
      const allowed = ["name", "description", "visibility", "status", "confidence", "expires_at", "content_ref", "source_ref", "metadata_json"] as const;
      const entries = allowed.filter((key) => changes[key] !== undefined).map((key) => [key, changes[key]] as const);
      const nextVersion = asset.version + 1;
      const now = new Date().toISOString();
      const values = entries.map(([, value]) => value as SQLInputValue);
      const update = db.prepare(`UPDATE meta_assets SET ${entries.map(([key]) => `${key} = ?, `).join("")}version = ?, updated_at = ? WHERE asset_id = ? AND version = ?`)
        .run(...values, nextVersion, now, assetId, expected!);
      if (Number(update.changes) !== 1) throw new MetadataError("version_conflict", "atomic asset CAS failed", { asset_id: assetId, expected_version: expected });
      const updated = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(assetId) as unknown as AssetEntity;
      append(updated, action);
      const event = action === "approve" || action === "reject" ? `asset.review.${action}` : `asset.${action}`;
      db.prepare("INSERT INTO meta_audit_events(event, actor_id, team_id, asset_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(event, actorId, asset.team_id, assetId, JSON.stringify({ from_status: asset.status, status: updated.status, from_version: asset.version, version: nextVersion, note: note ?? null, source_ref: updated.source_ref ?? null }), now);
      return updated;
    });
  }

  async submitAssetForCaller(assetId: string, expectedVersion: number | undefined, ctx: V3AuthContext): Promise<AssetEntity> {
    const authority = await this.nativeSkillPublicationAuthority?.();
    return this.mutateGovernedAsset(assetId, expectedVersion, ctx, "submit", {}, undefined, authority ?? undefined);
  }

  /**
   * Owner-only explicit "share my memory asset to the team" transition.
   *
   * Required because auto-created chat_memory assets are private+active, while independent
   * review (D1=B) needs team visibility. This is the only promotion entry point: it demands the
   * exact expected_version, records an immutable snapshot plus an `asset.share` audit event, and
   * lands in draft so submit/review still gate publication.
   */
  async shareAssetToTeamForCaller(assetId: string, expectedVersion: number | undefined, ctx: V3AuthContext): Promise<AssetEntity> {
    return this.mutateGovernedAsset(assetId, expectedVersion, ctx, "share");
  }

  async reviewAssetForCaller(assetId: string, action: "approve" | "reject", expectedVersion: number, note: string | undefined, ctx: V3AuthContext): Promise<AssetEntity> {
    if (action !== "approve" && action !== "reject") throw new MetadataError("invalid_asset_state", "invalid review decision");
    const authority = action === "approve" ? await this.nativeSkillPublicationAuthority?.() : undefined;
    return this.mutateGovernedAsset(assetId, expectedVersion, ctx, action, {}, note, authority ?? undefined);
  }

  /** Internal capability factory; never forwarded from a request/body/metadata field. */
  createNativeSkillWriteFence(
    assetId: string, expectedVersion: number | undefined,
    actor: { userId: string; authEpoch: number; keyId?: string; revalidate: () => Promise<unknown> },
  ): NativeSkillWriteFence {
    const db = this.governanceDb();
    const subject = Object.freeze({ userId: actor.userId, authEpoch: actor.authEpoch, keyId: actor.keyId });
    const fresh = (): AssetEntity => {
      if (!subject.keyId || !Number.isSafeInteger(subject.authEpoch)) throw new MetadataError("permission_denied", "original Skill writer key and epoch required");
      const key = db.prepare("SELECT expires_at FROM meta_user_keys WHERE key_id=? AND user_id=? AND status='active' AND revoked_at IS NULL").get(subject.keyId, subject.userId);
      if (!key || (key.expires_at !== null && (!Number.isFinite(Date.parse(String(key.expires_at))) || Date.parse(String(key.expires_at)) <= Date.now()))) throw new MetadataError("permission_denied", "original Skill writer key expired or revoked");
      const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(assetId) as unknown as AssetEntity | undefined;
      if (!asset || asset.asset_type !== "skill") throw new MetadataError("asset_not_found", "native Skill asset unavailable");
      const member = this.syncMember(db, subject.userId, asset.team_id, subject.authEpoch);
      if (asset.owner_user_id !== subject.userId || this.syncAssetDeny(db, assetId, subject.userId, member, "write")) throw new MetadataError("permission_denied", "native Skill owner write denied");
      const editable = (asset.visibility === "private" && asset.status === "active") ||
        (["private", "team"].includes(asset.visibility) && ["draft", "rejected"].includes(asset.status));
      if (!editable) throw new MetadataError("invalid_asset_state", "published/candidate Skill is immutable; independent revision review required");
      return asset;
    };
    const captured = this.store.runGovernanceTransaction!(() => {
      const asset = fresh();
      if ((asset.visibility !== "private" || expectedVersion !== undefined) &&
          (!Number.isSafeInteger(expectedVersion) || expectedVersion !== asset.version)) throw new MetadataError("version_conflict", "Skill write requires exact current asset version");
      return Object.freeze({ version: asset.version, status: asset.status, visibility: asset.visibility, teamId: asset.team_id, owner: asset.owner_user_id });
    });
    const assertCurrent = (): AssetEntity => {
      const asset = fresh();
      if (asset.version !== captured.version || asset.status !== captured.status || asset.visibility !== captured.visibility ||
          asset.team_id !== captured.teamId || asset.owner_user_id !== captured.owner) throw new MetadataError("version_conflict", "Skill writer admission is stale");
      return asset;
    };
    let admitted = false, committed = false;
    return Object.freeze({
      revalidate: async () => { await actor.revalidate(); },
      admit: <T>(operation: () => T): T => this.store.runGovernanceTransaction!(() => {
        if (admitted || committed) throw new MetadataError("version_conflict", "Skill writer capability already used");
        assertCurrent();
        const result = operation();
        if (result && typeof (result as { then?: unknown }).then === "function") throw new MetadataError("governance_backend_unsupported", "synchronous native admission required");
        admitted = true;
        return result;
      }),
      commit: <T>(binding: NativeSkillInitialBinding, operation: () => T): T => this.store.runGovernanceTransaction!(() => {
        if (!admitted || committed) throw new MetadataError("version_conflict", "Skill writer capability is not admitted or already committed");
        const asset = assertCurrent();
        // Every editable native append rebinds the exact metadata publication
        // snapshot, including private active. Legacy private callers may omit the
        // expected asset token, but captured.version still fences admission/CAS.
        // Visibility/status remain unchanged; this is never implicit publication.
        if ((asset.visibility === "private" && asset.status === "active") || ["draft", "rejected"].includes(asset.status)) {
          const now = new Date().toISOString();
          if (!db.prepare("SELECT 1 FROM meta_asset_versions WHERE asset_id=? AND version=?").get(assetId, asset.version)) db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(assetId,asset.version,JSON.stringify(asset),"baseline",subject.userId,now);
          const changed = db.prepare("UPDATE meta_assets SET content_ref=?,version=version+1,updated_at=? WHERE asset_id=? AND version=?").run(nativeSkillInitialRef(assetId,binding),now,assetId,captured.version);
          if (Number(changed.changes) !== 1) throw new MetadataError("version_conflict", "native editable binding CAS failed");
          const updated = db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(assetId) as unknown as AssetEntity;
          db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(assetId,updated.version,JSON.stringify(updated),"update",subject.userId,now);
          db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES(?,?,?,?,?,?)").run("asset.update",subject.userId,asset.team_id,assetId,JSON.stringify({from_status:asset.status,status:updated.status,from_version:asset.version,version:updated.version,note:null,source_ref:updated.source_ref??null}),now);
        }
        // Lock order is metadata -> native. Native append must be synchronous;
        // no transaction or metadata lock is held across an await.
        const result = operation();
        if (result && typeof (result as { then?: unknown }).then === "function") throw new MetadataError("governance_backend_unsupported", "synchronous native commit required");
        committed = true;
        return result;
      }),
    });
  }

  /** Final synchronous authorization of the exact native response snapshot. */
  assertNativeSkillReadSnapshot(
    row: { skill_id: string; team_id: string; version: number },
    actor: { userId: string; authEpoch: number; keyId?: string },
    verify: (asset: AssetEntity) => void, history = false,
    management?: { ownerOnly: boolean },
  ): void {
    const db = this.governanceDb();
    this.store.runGovernanceTransaction!(() => {
      if (!actor.keyId || !Number.isSafeInteger(actor.authEpoch)) throw new MetadataError("permission_denied", "original Skill reader key required");
      const key = db.prepare("SELECT expires_at FROM meta_user_keys WHERE key_id=? AND user_id=? AND status='active' AND revoked_at IS NULL").get(actor.keyId, actor.userId);
      if (!key || (key.expires_at !== null && (!Number.isFinite(Date.parse(String(key.expires_at))) || Date.parse(String(key.expires_at)) <= Date.now()))) throw new MetadataError("permission_denied", "Skill reader key expired or revoked");
      const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(row.skill_id) as unknown as AssetEntity | undefined;
      if (!asset || asset.asset_type !== "skill" || asset.team_id !== row.team_id) throw new MetadataError("asset_not_found", "Skill snapshot unavailable");
      const member = this.syncMember(db,actor.userId,asset.team_id,actor.authEpoch);
      const ctx: V3AuthContext = { token:"",userId:actor.userId,authEpoch:actor.authEpoch,isAdmin:false,isSystemAdmin:false };
      if (management) {
        if (!this.syncCanReadAssetMetadata(db,asset,ctx) ||
            (management.ownerOnly && actor.userId !== asset.owner_user_id) ||
            (actor.userId !== asset.owner_user_id && asset.status !== "candidate") ||
            !["active","approved","draft","candidate","rejected"].includes(asset.status)) {
          throw new MetadataError("asset_not_found", "Skill management snapshot denied");
        }
      } else if (history) {
        const offline = ["deprecated","archived"].includes(asset.status);
        if ((offline && member.role !== "admin") || !this.syncCanReadAssetMetadata(db,offline ? {...asset,status:"active"} : asset,ctx)) throw new MetadataError("asset_not_found", "Skill history denied");
      } else if (!["active","approved"].includes(asset.status) || !this.syncCanReadAssetMetadata(db,asset,ctx)) {
        throw new MetadataError("asset_not_found", "Skill snapshot not published or denied");
      }
      verify(asset);
    });
  }

  /** Native Skill owner-only private/draft tombstone. Never a published team admin bypass. */
  async archiveNativeSkillForCaller(assetId: string, expectedVersion: number, ctx: V3AuthContext, operationId?: string): Promise<AssetEntity> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(assetId) as unknown as AssetEntity | undefined;
      if (!asset || asset.asset_type !== "skill") throw new MetadataError("asset_not_found", "native Skill asset unavailable");
      const actor = this.requireCallerId(ctx), member = this.syncMember(db, actor, asset.team_id, ctx.authEpoch);
      if (actor !== asset.owner_user_id || this.syncAssetDeny(db,assetId,actor,member,"write") || this.syncAssetDeny(db,assetId,actor,member,"delete")) throw new MetadataError("permission_denied", "Skill owner archive denied");
      if (!(asset.visibility === "private" || ["draft","rejected"].includes(asset.status))) throw new MetadataError("permission_denied", "published team Skill requires team admin offline");
      if (asset.version !== expectedVersion) throw new MetadataError("version_conflict", "asset version changed");
      if (["deprecated","archived"].includes(asset.status)) return asset;
      if (!db.prepare("SELECT 1 FROM meta_asset_versions WHERE asset_id=? AND version=?").get(assetId,asset.version)) db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(assetId,asset.version,JSON.stringify(asset),"baseline",actor,new Date().toISOString());
      const now=new Date().toISOString(),meta=this.parseMetadata(asset.metadata_json);
      meta.offline={by:actor,reason:"native Skill owner archive",operation_id:operationId??null,at:now};
      const changed=db.prepare("UPDATE meta_assets SET status='archived',version=version+1,metadata_json=?,updated_at=? WHERE asset_id=? AND version=?").run(JSON.stringify(meta),now,assetId,expectedVersion);
      if(Number(changed.changes)!==1)throw new MetadataError("version_conflict","asset archive CAS failed");
      const updated=db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(assetId) as unknown as AssetEntity;
      db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(assetId,updated.version,JSON.stringify(updated),"native.archive",actor,now);
      db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES(?,?,?,?,?,?)").run("asset.native.archive",actor,asset.team_id,assetId,JSON.stringify({from_version:asset.version,version:updated.version,from_status:asset.status,status:"archived"}),now);
      return updated;
    });
  }

  /**
   * Owner-only CAS transition for published native Skills, never an approval.
   * Private -> team always becomes draft and binds the verified current head.
   * Submit and independent review must revalidate that binding and reservations.
   * Team -> private preserves status; a later promotion still requires new review.
   * Content bytes, native history, references and metadata are never rewritten.
   */
  async setNativeSkillVisibilityForCaller(
    assetId: string,
    expectedVersion: number,
    visibility: "private" | "team",
    ctx: V3AuthContext,
  ): Promise<AssetEntity> {
    if (typeof ctx.token !== "string" || ctx.token.trim().length === 0) {
      throw new MetadataError("permission_denied", "original user key required for Skill visibility change");
    }
    if (!Number.isSafeInteger(ctx.authEpoch)) {
      throw new MetadataError("AUTH_EPOCH_STALE", "authorization epoch required for Skill visibility change");
    }
    if (visibility !== "private" && visibility !== "team") {
      throw new MetadataError("invalid_asset_state", "only private/team Skill visibility is supported");
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new MetadataError("expected_version_required", "positive expected_version is required");
    }
    const resolveNative = visibility === "team" ? await this.nativeSkillPublicationAuthority?.() : null;
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(assetId) as unknown as AssetEntity | undefined;
      if (!asset || asset.asset_type !== "skill") throw new MetadataError("asset_not_found", "native Skill asset unavailable");
      const actor = this.requireCallerId(ctx);
      this.syncCallerKey(db, ctx);
      const member = this.syncMember(db, actor, asset.team_id, ctx.authEpoch);
      if (actor !== asset.owner_user_id) throw new MetadataError("permission_denied", "Skill owner visibility change denied");
      if (this.syncAssetDeny(db, assetId, actor, member, "write") ||
          (visibility === "team" && this.syncAssetDeny(db, assetId, actor, member, "share"))) {
        throw new MetadataError("permission_denied", "explicit deny: share or write");
      }
      if (asset.visibility !== "private" && asset.visibility !== "team") {
        throw new MetadataError("invalid_asset_state", "only private/team Skill visibility may change");
      }
      if (asset.version !== expectedVersion) {
        throw new MetadataError("version_conflict", "asset version changed", { asset_id: assetId, expected_version: expectedVersion, current_version: asset.version });
      }
      if (!["approved", "active"].includes(asset.status)) throw new MetadataError("invalid_asset_state", "published Skill required");
      if (asset.visibility === visibility) return asset;
      if (!asset.content_ref?.startsWith(`skill-initial:${assetId}:`)) {
        throw new MetadataError("invalid_asset_state", "native Skill publication binding required");
      }
      const nextStatus = visibility === "team" ? "draft" : asset.status;
      let nextContentRef: string | undefined;
      if (visibility === "team") {
        if (!resolveNative) throw new MetadataError("invalid_asset_state", "native Skill publication authority unavailable");
        let native: { native_version: number; content_ref: string; write_reserved: boolean; owner_agent_id?: string; owner_user_id?: string; team_id?: string };
        try {
          native = resolveNative(assetId);
        } catch {
          throw new MetadataError("invalid_asset_state", "native Skill publication binding unavailable");
        }
        if (native.write_reserved) throw new MetadataError("version_conflict", "Skill write in progress");
        if (!Number.isSafeInteger(native.native_version) || native.native_version < 1 ||
            typeof native.content_ref !== "string" || !native.content_ref.startsWith(`skill-initial:${assetId}:v${native.native_version}:`)) {
          throw new MetadataError("invalid_asset_state", "native Skill publication binding invalid");
        }
        if (native.content_ref !== asset.content_ref) nextContentRef = native.content_ref;
      }
      const now = new Date().toISOString();
      if (!db.prepare("SELECT 1 FROM meta_asset_versions WHERE asset_id = ? AND version = ?").get(assetId, asset.version)) {
        db.prepare("INSERT INTO meta_asset_versions(asset_id, version, snapshot_json, action, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(assetId, asset.version, JSON.stringify(asset), "baseline", actor, now);
      }
      const changed = db.prepare("UPDATE meta_assets SET visibility = ?, status = ?, content_ref = ?, version = version + 1, updated_at = ? WHERE asset_id = ? AND version = ?")
        .run(visibility, nextStatus, nextContentRef ?? asset.content_ref, now, assetId, expectedVersion);
      if (Number(changed.changes) !== 1) throw new MetadataError("version_conflict", "asset visibility CAS failed");
      const updated = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(assetId) as unknown as AssetEntity;
      db.prepare("INSERT INTO meta_asset_versions(asset_id, version, snapshot_json, action, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(assetId, updated.version, JSON.stringify(updated), "asset.visibility", actor, now);
      db.prepare("INSERT INTO meta_audit_events(event, actor_id, team_id, asset_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("asset.visibility", actor, asset.team_id, assetId, JSON.stringify({
          from_visibility: asset.visibility, visibility, from_version: asset.version, version: updated.version,
          from_status: asset.status, status: updated.status, native_rebound: nextContentRef !== undefined,
        }), now);
      return updated;
    });
  }

  async offlineAssetForCaller(assetId: string, expectedVersion: number | undefined, reason: string | undefined, ctx: V3AuthContext): Promise<AssetEntity> {
    return this.mutateGovernedAsset(assetId, expectedVersion, ctx, "offline", {}, reason);
  }

  async submitAssetRevisionForCaller(assetId: string, expectedVersion: number, patch: Partial<AssetEntity>, ctx: V3AuthContext): Promise<Record<string, unknown>> {
    return this.submitAssetRevisionInternal(assetId, expectedVersion, patch, ctx, false);
  }

  /** Internal native staging coordinator only; no router forwards this capability. */
  async submitNativeSkillRevisionForCaller(assetId: string, expectedVersion: number, patch: Partial<AssetEntity>, ctx: V3AuthContext): Promise<Record<string, unknown>> {
    if (!/^skill-native:skr-[a-f0-9-]+:[a-f0-9]{64}$/.test(patch.content_ref ?? "")) throw new MetadataError("governance_field_forbidden", "server-generated native staging reference required");
    return this.submitAssetRevisionInternal(assetId, expectedVersion, patch, ctx, true);
  }

  private submitAssetRevisionInternal(assetId: string, expectedVersion: number, patch: Partial<AssetEntity>, ctx: V3AuthContext, nativeCoordinator: boolean): Record<string, unknown> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(assetId) as unknown as AssetEntity | undefined;
      if (!asset) throw new MetadataError("asset_not_found", "asset not found");
      const actor = this.requireCallerId(ctx);
      const member = this.syncMember(db, actor, asset.team_id, ctx.authEpoch);
      if (actor !== asset.owner_user_id || this.syncAssetDeny(db, assetId, actor, member, "write")) throw new MetadataError("permission_denied", "asset owner write required");
      if (expectedVersion !== asset.version) throw new MetadataError("version_conflict", "asset version changed", { asset_id: assetId, expected_version: expectedVersion, current_version: asset.version, current_status: asset.status });
      if (!["approved", "active"].includes(asset.status)) throw new MetadataError("invalid_asset_state", "revision requires published asset");
      if (asset.asset_type === "skill" && !nativeCoordinator && patch.content_ref !== undefined && patch.content_ref !== asset.content_ref &&
        (/^skill-(initial|native):/.test(asset.content_ref ?? "") || /^skill-(initial|native):/.test(patch.content_ref ?? ""))) {
        throw new MetadataError("governance_field_forbidden", "native Skill content reference is owned by the native revision coordinator");
      }
      const allowed = ["name", "description", "content_ref", "source_ref", "metadata_json"];
      if (!Object.keys(patch).length || Object.keys(patch).some((key) => !allowed.includes(key))) throw new MetadataError("governance_field_forbidden", "only revision content fields allowed");
      if (patch.metadata_json !== undefined) {
        const oldMeta = this.parseMetadata(asset.metadata_json), nextMeta = this.parseMetadata(patch.metadata_json);
        for (const key of ["review", "offline", "publication_state", "owner_user_id", "team_id", "version", "team_interaction_capture"]) {
          if (JSON.stringify(oldMeta[key]) !== JSON.stringify(nextMeta[key])) throw new MetadataError("governance_field_forbidden", `reserved metadata field: ${key}`);
        }
      }
      const id = generateId("rev");
      const now = new Date().toISOString();
      const snapshot = { ...asset, ...patch, status: "candidate", version: asset.version + 1 };
      db.prepare("INSERT INTO meta_asset_revisions(revision_id, asset_id, base_version, snapshot_json, status, submitter_id, created_at) VALUES (?, ?, ?, ?, 'candidate', ?, ?)")
        .run(id, assetId, asset.version, JSON.stringify(snapshot), actor, now);
      db.prepare("INSERT INTO meta_audit_events(event, actor_id, team_id, asset_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("asset.revision.submit", actor, asset.team_id, assetId, JSON.stringify({ revision_id: id, base_version: asset.version, status: "candidate", source_ref: snapshot.source_ref ?? null }), now);
      return db.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id = ?").get(id)!;
    });
  }

  /** D1=B: already-published private Wiki only. Never a generic update/review bypass. */
  private privateWikiOwnerAuthority(db: DatabaseSync, assetId: string, ctx: V3AuthContext): AssetEntity {
    const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(assetId) as unknown as AssetEntity | undefined;
    const actor = this.requireCallerId(ctx);
    if (!asset || asset.asset_type !== "llm_wiki" || asset.visibility !== "private" ||
      !["approved", "active"].includes(asset.status) || actor !== asset.owner_user_id) {
      throw new MetadataError("permission_denied", "published private Wiki owner required");
    }
    // Unlike trusted native callers, this operation requires the original user key.
    if (!ctx.token || !Number.isSafeInteger(ctx.authEpoch)) throw new MetadataError("permission_denied", "original key and current epoch required");
    const member = this.syncMember(db, actor, asset.team_id, ctx.authEpoch);
    this.syncCallerKey(db, ctx);
    if (this.syncAssetDeny(db, assetId, actor, member, "read") || this.syncAssetDeny(db, assetId, actor, member, "write")) {
      throw new MetadataError("permission_denied", "private Wiki owner read/write denied");
    }
    return asset;
  }

  private privateWikiBinding(input: { asset_id: string; expected_version: number; expected_wiki_version: number; expected_parent_ref: string | null; stage_id: string; head_sha256: string; content_ref: string }): string {
    if (!Number.isSafeInteger(input.expected_version) || input.expected_version < 1 ||
      !Number.isSafeInteger(input.expected_wiki_version) || input.expected_wiki_version < 0 ||
      !/^wpr-[a-f0-9]{64}$/.test(input.stage_id) || !/^[a-f0-9]{64}$/.test(input.head_sha256) ||
      input.content_ref !== `knowledge-approved-page-head:${input.asset_id}:${input.head_sha256}`) {
      throw new MetadataError("governance_field_forbidden", "exact private page head binding required");
    }
    return JSON.stringify({ asset_id: input.asset_id, expected_version: input.expected_version,
      expected_wiki_version: input.expected_wiki_version, expected_parent_ref: input.expected_parent_ref,
      stage_id: input.stage_id, head_sha256: input.head_sha256, content_ref: input.content_ref });
  }

  async submitPrivateWikiOwnerRevisionForCaller(input: { asset_id: string; expected_version: number; expected_wiki_version: number; expected_parent_ref: string | null; stage_id: string; head_sha256: string; content_ref: string }, ctx: V3AuthContext): Promise<Record<string, unknown>> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const asset = this.privateWikiOwnerAuthority(db, input.asset_id, ctx), binding = this.privateWikiBinding(input);
      if (asset.version !== input.expected_version || (asset.content_ref ?? null) !== input.expected_parent_ref) throw new MetadataError("version_conflict", "private Wiki base changed");
      const old = db.prepare("SELECT r.* FROM meta_asset_revisions r JOIN meta_private_wiki_owner_bindings b USING(revision_id) WHERE r.asset_id = ? AND b.binding_json = ?").get(asset.asset_id, binding);
      if (old) return old;
      const id = generateId("rev"), now = new Date().toISOString();
      const snapshot = { ...asset, content_ref: input.content_ref, version: asset.version + 1 };
      db.prepare("INSERT INTO meta_asset_revisions(revision_id,asset_id,base_version,snapshot_json,status,submitter_id,created_at) VALUES(?,?,?,?, 'candidate',?,?)")
        .run(id, asset.asset_id, asset.version, JSON.stringify(snapshot), ctx.userId!, now);
      db.prepare("INSERT INTO meta_private_wiki_owner_bindings(revision_id,binding_json) VALUES(?,?)").run(id, binding);
      db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES(?,?,?,?,?,?)")
        .run("asset.revision.private-owner-submit", ctx.userId!, asset.team_id, asset.asset_id, JSON.stringify({revision_id:id,binding:JSON.parse(binding)}), now);
      return db.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id = ?").get(id)!;
    });
  }

  async applyPrivateWikiOwnerRevisionForCaller(input: { asset_id: string; expected_version: number; expected_wiki_version: number; expected_parent_ref: string | null; stage_id: string; head_sha256: string; content_ref: string; revision_id: string; operation_id: string; owner_apply: true }, ctx: V3AuthContext): Promise<Record<string, unknown>> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const asset = this.privateWikiOwnerAuthority(db, input.asset_id, ctx), binding = this.privateWikiBinding(input);
      if (input.owner_apply !== true || !/^[A-Za-z0-9._:-]{8,200}$/.test(input.operation_id)) throw new MetadataError("permission_denied", "explicit owner apply required");
      const revision = db.prepare("SELECT r.*,b.binding_json FROM meta_asset_revisions r JOIN meta_private_wiki_owner_bindings b USING(revision_id) WHERE revision_id = ?").get(input.revision_id);
      if (!revision || revision.asset_id !== asset.asset_id || revision.submitter_id !== ctx.userId || revision.binding_json !== binding) throw new MetadataError("permission_denied", "owner candidate binding mismatch");
      const snapshot = JSON.parse(String(revision.snapshot_json));
      const committed = db.prepare("SELECT * FROM meta_private_wiki_owner_decisions WHERE revision_id = ?").get(input.revision_id);
      if (committed) {
        if (committed.operation_id !== input.operation_id || committed.actor_id !== ctx.userId || asset.version !== Number(committed.asset_version) || asset.content_ref !== input.content_ref) throw new MetadataError("version_conflict", "owner decision no longer current");
        return { revision, asset, owner_decision: committed };
      }
      if (revision.status !== "candidate" || asset.version !== input.expected_version || Number(revision.base_version) !== asset.version || (asset.content_ref ?? null) !== input.expected_parent_ref) throw new MetadataError("version_conflict", "private Wiki revision base changed");
      // Only content_ref/version may differ from the captured published snapshot.
      if (JSON.stringify(snapshot) !== JSON.stringify({...asset,content_ref:input.content_ref,version:asset.version+1})) throw new MetadataError("version_conflict", "private Wiki snapshot changed");
      const now = new Date().toISOString();
      if (!db.prepare("SELECT 1 FROM meta_asset_versions WHERE asset_id=? AND version=?").get(asset.asset_id,asset.version)) {
        db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(asset.asset_id,asset.version,JSON.stringify(asset),"baseline",ctx.userId!,now);
      }
      const changed = db.prepare("UPDATE meta_assets SET content_ref=?,version=version+1,updated_at=? WHERE asset_id=? AND version=? AND visibility='private' AND status=? AND owner_user_id=? AND content_ref IS ?")
        .run(input.content_ref,now,asset.asset_id,input.expected_version,asset.status,ctx.userId!,input.expected_parent_ref);
      if (Number(changed.changes) !== 1) throw new MetadataError("version_conflict", "private Wiki owner CAS failed");
      const updated = db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(asset.asset_id)!;
      db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(asset.asset_id,updated.version,JSON.stringify(updated),"revision.owner-apply",ctx.userId!,now);
      db.prepare("UPDATE meta_asset_revisions SET status='owner_applied' WHERE revision_id=? AND status='candidate'").run(input.revision_id);
      db.prepare("INSERT INTO meta_private_wiki_owner_decisions(revision_id,operation_id,actor_id,asset_version,created_at) VALUES(?,?,?,?,?)").run(input.revision_id,input.operation_id,ctx.userId!,updated.version,now);
      db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES(?,?,?,?,?,?)")
        .run("asset.revision.owner-apply",ctx.userId!,asset.team_id,asset.asset_id,JSON.stringify({revision_id:input.revision_id,operation_id:input.operation_id,binding:JSON.parse(binding),from_version:asset.version,version:updated.version,decision_kind:"private_owner_apply",independent_review:false}),now);
      return { revision:db.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id=?").get(input.revision_id),asset:updated,
        owner_decision:db.prepare("SELECT * FROM meta_private_wiki_owner_decisions WHERE revision_id=?").get(input.revision_id) };
    });
  }

  /** Server-owned configuration only: never populated from headers/body or user keys. Missing => disabled. */
  private initialPublicationKeys?: ReadonlyMap<string,KeyObject>;
  setInitialPublicationVerifierKeys(serviceId:string,keys:ReadonlyMap<string,KeyObject>):void {
    if(serviceId!==this.instanceId)throw new MetadataError("permission_denied","native proof service mismatch");
    for(const[id,key]of keys)if(!/^[A-Za-z0-9._-]{1,80}$/.test(id)||key.type!=="public"||key.asymmetricKeyType!=="ed25519")throw new MetadataError("permission_denied","dedicated Ed25519 public verifier required");
    this.initialPublicationKeys=new Map(keys);
  }
  private verifyInitialNative(input:{asset_id:string;expected_version:number;expected_wiki_version:number;expected_parent_ref:string|null;stage_id:string;head_sha256:string;content_ref:string},asset:AssetEntity,ctx:V3AuthContext,phase:'staged'|'fenced',nonce:string,submitOp:string,operationId:string,fenceHash:string|null,proof:InitialPublicationProof):string {
    const expected:InitialPublicationClaim={domain:'f2.private-wiki.initial-publication.v1',phase,
      service_id:this.instanceId,team_id:asset.team_id,owner_user_id:asset.owner_user_id,auth_epoch:ctx.authEpoch!,original_key_sha256:createHash('sha256').update(ctx.token!).digest('hex'),
      asset_id:input.asset_id,stage_id:input.stage_id,head_sha256:input.head_sha256,content_ref:input.content_ref,expected_parent_ref:input.expected_parent_ref,
      expected_version:input.expected_version,expected_wiki_version:input.expected_wiki_version,initial_owner_publish:true,
      reservation_nonce:nonce,submit_operation_id:submitOp,operation_id:operationId,fence_sha256:fenceHash};
    if(!/^[a-f0-9-]{36}$/.test(nonce)||!/^[A-Za-z0-9._:-]{8,200}$/.test(submitOp)||(phase==='fenced'&&!/^[a-f0-9]{64}$/.test(fenceHash??'')))throw new MetadataError('permission_denied','native reservation binding required');
    try{verifyInitialPublicationProof(proof,expected,this.initialPublicationKeys);}catch{throw new MetadataError('permission_denied','native staging proof required');}
    return JSON.stringify(expected);
  }

  /** Explicit private first publication: draft only; never review or generic update. */
  private privateWikiInitialAuthority(db: DatabaseSync, assetId: string, ctx: V3AuthContext): AssetEntity {
    const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(assetId) as unknown as AssetEntity | undefined;
    const actor = this.requireCallerId(ctx);
    if (!asset || asset.asset_type !== "llm_wiki" || asset.visibility !== "private" ||
      !["draft", "active"].includes(asset.status) || actor !== asset.owner_user_id) {
      throw new MetadataError("permission_denied", "private initial Wiki owner required");
    }
    // Unlike trusted native callers, this operation requires the original user key.
    if (!ctx.token || !Number.isSafeInteger(ctx.authEpoch)) throw new MetadataError("permission_denied", "original key and current epoch required");
    const member = this.syncMember(db, actor, asset.team_id, ctx.authEpoch);
    this.syncCallerKey(db, ctx);
    if (this.syncAssetDeny(db, assetId, actor, member, "read") || this.syncAssetDeny(db, assetId, actor, member, "write")) {
      throw new MetadataError("permission_denied", "private Wiki owner read/write denied");
    }
    return asset;
  }

  private privateWikiInitialBinding(input: { asset_id: string; expected_version: number; expected_wiki_version: number; expected_parent_ref: string | null; stage_id: string; head_sha256: string; content_ref: string; initial_owner_publish: true }): string {
    if (input.initial_owner_publish !== true || !Number.isSafeInteger(input.expected_version) || input.expected_version < 1 ||
      !Number.isSafeInteger(input.expected_wiki_version) || input.expected_wiki_version < 0 ||
      !/^wpr-[a-f0-9]{64}$/.test(input.stage_id) || !/^[a-f0-9]{64}$/.test(input.head_sha256) ||
      input.content_ref !== `knowledge-approved-page-head:${input.asset_id}:${input.head_sha256}`) {
      throw new MetadataError("governance_field_forbidden", "exact private page head binding required");
    }
    return JSON.stringify({ asset_id: input.asset_id, expected_version: input.expected_version,
      expected_wiki_version: input.expected_wiki_version, expected_parent_ref: input.expected_parent_ref,
      stage_id: input.stage_id, head_sha256: input.head_sha256, content_ref: input.content_ref, initial_owner_publish: true });
  }

  async submitPrivateWikiInitialForCaller(input: { asset_id: string; expected_version: number; expected_wiki_version: number; expected_parent_ref: string | null; stage_id: string; head_sha256: string; content_ref: string; initial_owner_publish: true; reservation_nonce:string; submit_operation_id:string; native_proof:InitialPublicationProof }, ctx: V3AuthContext): Promise<Record<string, unknown>> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const asset = this.privateWikiInitialAuthority(db, input.asset_id, ctx), binding = this.privateWikiInitialBinding(input);
      if (asset.status !== "draft" || asset.version !== input.expected_version || (asset.content_ref ?? null) !== input.expected_parent_ref) throw new MetadataError("version_conflict", "private Wiki base changed");
      const stagedClaim=this.verifyInitialNative(input,asset,ctx,'staged',input.reservation_nonce,input.submit_operation_id,input.submit_operation_id,null,input.native_proof);
      const old = db.prepare("SELECT r.*,b.staged_claim FROM meta_asset_revisions r JOIN meta_private_wiki_initial_bindings b USING(revision_id) WHERE r.asset_id = ? AND b.binding_json = ?").get(asset.asset_id, binding);
      if (old) { if(old.staged_claim!==stagedClaim)throw new MetadataError("version_conflict","native reservation changed");return db.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id=?").get(old.revision_id)!; }
      const id = generateId("rev"), now = new Date().toISOString();
      const snapshot = { ...asset, status: "active", content_ref: input.content_ref, version: asset.version + 1 };
      db.prepare("INSERT INTO meta_asset_revisions(revision_id,asset_id,base_version,snapshot_json,status,submitter_id,created_at) VALUES(?,?,?,?, 'initial_intent',?,?)")
        .run(id, asset.asset_id, asset.version, JSON.stringify(snapshot), ctx.userId!, now);
      db.prepare("INSERT INTO meta_private_wiki_initial_bindings(revision_id,binding_json,reservation_nonce,submit_operation_id,staged_claim) VALUES(?,?,?,?,?)").run(id,binding,input.reservation_nonce,input.submit_operation_id,stagedClaim);
      db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES(?,?,?,?,?,?)")
        .run("asset.revision.initial-owner-submit", ctx.userId!, asset.team_id, asset.asset_id, JSON.stringify({revision_id:id,binding:JSON.parse(binding),decision_kind:"private_owner_initial_intent",independent_review:false}), now);
      return db.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id = ?").get(id)!;
    });
  }

  async publishPrivateWikiInitialForCaller(input: { asset_id: string; expected_version: number; expected_wiki_version: number; expected_parent_ref: string | null; stage_id: string; head_sha256: string; content_ref: string; revision_id: string; operation_id: string; initial_owner_publish: true; native_proof:InitialPublicationProof }, ctx: V3AuthContext): Promise<Record<string, unknown>> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const asset = this.privateWikiInitialAuthority(db, input.asset_id, ctx), binding = this.privateWikiInitialBinding(input);
      if (input.initial_owner_publish !== true || !/^[A-Za-z0-9._:-]{8,200}$/.test(input.operation_id)) throw new MetadataError("permission_denied", "explicit owner apply required");
      const revision = db.prepare("SELECT r.*,b.binding_json,b.reservation_nonce,b.submit_operation_id,b.staged_claim FROM meta_asset_revisions r JOIN meta_private_wiki_initial_bindings b USING(revision_id) WHERE revision_id = ?").get(input.revision_id);
      if (!revision || revision.asset_id !== asset.asset_id || revision.submitter_id !== ctx.userId || revision.binding_json !== binding) throw new MetadataError("permission_denied", "owner candidate binding mismatch");
      const snapshot = JSON.parse(String(revision.snapshot_json));
      let fenced:InitialPublicationClaim;try{fenced=JSON.parse(input.native_proof.payload);}catch{throw new MetadataError("permission_denied","native fence proof required");}
      const commitClaim=this.verifyInitialNative(input,asset,ctx,'fenced',String(revision.reservation_nonce),String(revision.submit_operation_id),input.operation_id,fenced.fence_sha256,input.native_proof);
      const committed = db.prepare("SELECT * FROM meta_private_wiki_initial_decisions WHERE revision_id = ?").get(input.revision_id);
      if (committed) {
        if (asset.status !== "active" || revision.status !== "owner_published" || committed.operation_id !== input.operation_id || committed.actor_id !== ctx.userId || asset.version !== Number(committed.asset_version) || asset.content_ref !== input.content_ref) throw new MetadataError("version_conflict", "owner decision no longer current");
        return { revision, asset, owner_decision: committed };
      }
      if (asset.status !== "draft" || revision.status !== "initial_intent" || asset.version !== input.expected_version || Number(revision.base_version) !== asset.version || (asset.content_ref ?? null) !== input.expected_parent_ref) throw new MetadataError("version_conflict", "private Wiki revision base changed");
      // Only draft -> active, content_ref and version may differ; no reviewer fields.
      if (JSON.stringify(snapshot) !== JSON.stringify({...asset,status:"active",content_ref:input.content_ref,version:asset.version+1})) throw new MetadataError("version_conflict", "private Wiki snapshot changed");
      const now = new Date().toISOString();
      if (!db.prepare("SELECT 1 FROM meta_asset_versions WHERE asset_id=? AND version=?").get(asset.asset_id,asset.version)) {
        db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(asset.asset_id,asset.version,JSON.stringify(asset),"baseline",ctx.userId!,now);
      }
      const changed = db.prepare("UPDATE meta_assets SET status='active',content_ref=?,version=version+1,updated_at=? WHERE asset_id=? AND version=? AND visibility='private' AND status=? AND owner_user_id=? AND content_ref IS ?")
        .run(input.content_ref,now,asset.asset_id,input.expected_version,asset.status,ctx.userId!,input.expected_parent_ref);
      if (Number(changed.changes) !== 1) throw new MetadataError("version_conflict", "private Wiki owner CAS failed");
      const updated = db.prepare("SELECT * FROM meta_assets WHERE asset_id=?").get(asset.asset_id)!;
      db.prepare("INSERT INTO meta_asset_versions(asset_id,version,snapshot_json,action,actor_id,created_at) VALUES(?,?,?,?,?,?)").run(asset.asset_id,updated.version,JSON.stringify(updated),"revision.initial-owner-publish",ctx.userId!,now);
      db.prepare("UPDATE meta_asset_revisions SET status='owner_published' WHERE revision_id=? AND status='initial_intent'").run(input.revision_id);
      db.prepare("INSERT INTO meta_private_wiki_initial_decisions(revision_id,operation_id,actor_id,asset_version,created_at,reservation_nonce,commit_claim) VALUES(?,?,?,?,?,?,?)").run(input.revision_id,input.operation_id,ctx.userId!,updated.version,now,revision.reservation_nonce,commitClaim);
      db.prepare("INSERT INTO meta_audit_events(event,actor_id,team_id,asset_id,detail_json,created_at) VALUES(?,?,?,?,?,?)")
        .run("asset.revision.initial-owner-publish",ctx.userId!,asset.team_id,asset.asset_id,JSON.stringify({revision_id:input.revision_id,operation_id:input.operation_id,binding:JSON.parse(binding),from_version:asset.version,version:updated.version,decision_kind:"private_owner_initial_publication",independent_review:false}),now);
      return { revision:db.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id=?").get(input.revision_id),asset:updated,
        owner_decision:db.prepare("SELECT * FROM meta_private_wiki_initial_decisions WHERE revision_id=?").get(input.revision_id) };
    });
  }

  async listPrivateWikiInitialForCaller(assetId: string, ctx: V3AuthContext): Promise<Record<string, unknown>[]> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      this.privateWikiInitialAuthority(db, assetId, ctx);
      return db.prepare("SELECT r.*,b.binding_json AS owner_binding_json,d.operation_id AS owner_operation_id,d.actor_id AS applied_by,d.asset_version AS applied_asset_version FROM meta_asset_revisions r JOIN meta_private_wiki_initial_bindings b USING(revision_id) LEFT JOIN meta_private_wiki_initial_decisions d USING(revision_id) WHERE r.asset_id=? ORDER BY r.created_at,r.revision_id").all(assetId);
    });
  }

  async listAssetRevisionsForCaller(assetId: string, ctx: V3AuthContext): Promise<Record<string, unknown>[]> {
    const asset = await this.getAssetForCaller(assetId, ctx);
    if (!asset) throw new MetadataError("asset_not_found", "asset not found");
    const member = await this.requireActiveTeamMember(ctx, asset.team_id);
    if (ctx.userId !== asset.owner_user_id && !["reviewer", "admin"].includes(member.role)) throw new MetadataError("permission_denied", "revision owner/reviewer required");
    if (asset.asset_type === "llm_wiki" && asset.visibility === "private" && ["approved", "active"].includes(asset.status)) {
      const db = this.governanceDb();
      return this.store.runGovernanceTransaction!(() => {
        this.privateWikiOwnerAuthority(db, assetId, ctx);
        return db.prepare("SELECT r.*,b.binding_json AS owner_binding_json,d.operation_id AS owner_operation_id,d.actor_id AS applied_by,d.asset_version AS applied_asset_version FROM meta_asset_revisions r LEFT JOIN meta_private_wiki_owner_bindings b USING(revision_id) LEFT JOIN meta_private_wiki_owner_decisions d USING(revision_id) WHERE r.asset_id=? ORDER BY r.created_at,r.revision_id").all(assetId);
      });
    }
    return this.governanceDb().prepare("SELECT * FROM meta_asset_revisions WHERE asset_id = ? ORDER BY created_at, revision_id").all(assetId);
  }

  async reviewAssetRevisionForCaller(revisionId: string, expectedVersion: number, action: "approve" | "reject", note: string | undefined, ctx: V3AuthContext): Promise<Record<string, unknown>> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const revision = db.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id = ?").get(revisionId);
      if (!revision) throw new MetadataError("revision_not_found", "revision not found");
      const asset = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(String(revision.asset_id)) as unknown as AssetEntity | undefined;
      if (!asset) throw new MetadataError("asset_not_found", "asset not found");
      const actor = this.requireCallerId(ctx);
      const member = this.syncMember(db, actor, asset.team_id, ctx.authEpoch);
      this.syncCallerKey(db, ctx);
      if (!["reviewer", "admin"].includes(member.role) || actor === revision.submitter_id || this.syncAssetDeny(db, asset.asset_id, actor, member, "write")) throw new MetadataError("permission_denied", "independent reviewer write required");
      // A stale revision of an offline team asset is a CAS conflict only for a
      // currently entitled independent reviewer. This branch never authorizes a
      // read/export or a write and returns before any revision mutation.
      if (asset.status === "deprecated" && asset.visibility === "team" &&
        revision.status === "candidate" && ["approve", "reject"].includes(action) &&
        (expectedVersion !== asset.version || Number(revision.base_version) !== asset.version) &&
        !this.syncAssetDeny(db, asset.asset_id, actor, member, "read")) {
        const baseVersion = Number(revision.base_version);
        const baseRow = db.prepare("SELECT snapshot_json FROM meta_asset_versions WHERE asset_id = ? AND version = ?")
          .get(asset.asset_id, baseVersion);
        let publishedSnapshot: AssetEntity | undefined;
        let pendingSnapshot: AssetEntity | undefined;
        try {
          publishedSnapshot = baseRow ? JSON.parse(String(baseRow.snapshot_json)) as AssetEntity : undefined;
          pendingSnapshot = JSON.parse(String(revision.snapshot_json)) as AssetEntity;
        } catch {
          // Malformed history cannot confer conflict-response authority. Keep the
          // original current-state read denial below, without exposing history.
        }
        const sameIdentity = (snapshot: AssetEntity | undefined): snapshot is AssetEntity => !!snapshot &&
          snapshot.asset_id === asset.asset_id && snapshot.team_id === asset.team_id &&
          snapshot.owner_user_id === asset.owner_user_id && snapshot.asset_type === asset.asset_type &&
          snapshot.visibility === "team";
        if (Number.isSafeInteger(expectedVersion) && expectedVersion > 0 &&
          Number.isSafeInteger(baseVersion) && baseVersion > 0 &&
          sameIdentity(publishedSnapshot) && ["approved", "active"].includes(publishedSnapshot.status) &&
          publishedSnapshot.version === baseVersion &&
          sameIdentity(pendingSnapshot) && pendingSnapshot.status === "candidate" &&
          pendingSnapshot.version === baseVersion + 1 &&
          this.syncCanReadAssetMetadata(db, publishedSnapshot, ctx) &&
          this.syncCanReadAssetMetadata(db, pendingSnapshot, ctx) &&
          this.syncCanReadAssetMetadata(db, { ...asset, status: publishedSnapshot.status }, ctx)) {
          // Do not include current/base versions, asset data or revision contents.
          throw new MetadataError("version_conflict", "revision base changed");
        }
      }
      if (!this.syncCanReadAssetMetadata(db, asset, ctx)) throw new MetadataError("permission_denied", "reviewer metadata read required");
      if (asset.asset_type === "llm_wiki" && asset.visibility === "private") throw new MetadataError("permission_denied", "private Wiki owner apply is not review");
      const snapshot = JSON.parse(String(revision.snapshot_json)) as AssetEntity;
      if (!snapshot || snapshot.asset_id !== asset.asset_id || snapshot.team_id !== asset.team_id ||
        snapshot.owner_user_id !== asset.owner_user_id || !this.syncCanReadAssetMetadata(db, snapshot, ctx)) {
        throw new MetadataError("permission_denied", "revision snapshot read required");
      }
      if (revision.status !== "candidate" || !["approve", "reject"].includes(action)) throw new MetadataError("invalid_asset_state", "revision is not pending");
      if (expectedVersion !== asset.version || Number(revision.base_version) !== asset.version) throw new MetadataError("version_conflict", "revision base changed", { asset_id: asset.asset_id, expected_version: expectedVersion, current_version: asset.version, base_version: revision.base_version });
      if (!["approved", "active"].includes(asset.status)) throw new MetadataError("invalid_asset_state", "published asset required");
      const now = new Date().toISOString();
      let version = asset.version;
      if (action === "approve") {
        const meta = this.parseMetadata(snapshot.metadata_json);
        meta.review = { decision: "approve", reviewer: actor, note: note ?? null, reviewed_at: now, revision_id: revisionId, submitter_id: revision.submitter_id };
        if (!db.prepare("SELECT 1 FROM meta_asset_versions WHERE asset_id = ? AND version = ?").get(asset.asset_id, asset.version)) {
          db.prepare("INSERT INTO meta_asset_versions(asset_id, version, snapshot_json, action, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(asset.asset_id, asset.version, JSON.stringify(asset), "baseline", actor, now);
        }
        const result = db.prepare("UPDATE meta_assets SET name = ?, description = ?, content_ref = ?, source_ref = ?, metadata_json = ?, status = 'approved', version = version + 1, updated_at = ? WHERE asset_id = ? AND version = ?")
          .run(snapshot.name, snapshot.description ?? null, snapshot.content_ref ?? null, snapshot.source_ref ?? null, JSON.stringify(meta), now, asset.asset_id, expectedVersion);
        if (Number(result.changes) !== 1) throw new MetadataError("version_conflict", "revision CAS failed");
        const updated = db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(asset.asset_id)!;
        version = Number(updated.version);
        db.prepare("INSERT INTO meta_asset_versions(asset_id, version, snapshot_json, action, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(asset.asset_id, version, JSON.stringify(updated), "revision.approve", actor, now);
      }
      db.prepare("UPDATE meta_asset_revisions SET status = ?, reviewed_by = ?, note = ?, reviewed_at = ? WHERE revision_id = ? AND status = 'candidate'")
        .run(action === "approve" ? "approved" : "rejected", actor, note ?? null, now, revisionId);
      db.prepare("INSERT INTO meta_audit_events(event, actor_id, team_id, asset_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(`asset.revision.${action}`, actor, asset.team_id, asset.asset_id, JSON.stringify({ revision_id: revisionId, from_version: asset.version, version, note: note ?? null, submitter_id: revision.submitter_id }), now);
      return { revision: db.prepare("SELECT * FROM meta_asset_revisions WHERE revision_id = ?").get(revisionId), asset: db.prepare("SELECT * FROM meta_assets WHERE asset_id = ?").get(asset.asset_id) };
    });
  }

  private assertCapturePolicyUnchanged(current: string | undefined, incoming: string | undefined): void {
    if (incoming === undefined) return;
    const before = this.parseMetadata(current).team_interaction_capture;
    const after = this.parseMetadata(incoming).team_interaction_capture;
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new MetadataError("permission_denied", "capture policy may only be changed via capture-policy/set");
    }
  }

  async setCapturePolicyForCaller(kind: "team" | "agent", id: string, enabled: boolean, ctx: V3AuthContext): Promise<TeamEntity | AgentEntity> {
    const db = this.governanceDb();
    return this.store.runGovernanceTransaction!(() => {
      const table = kind === "team" ? "meta_teams" : "meta_agents";
      const key = kind === "team" ? "team_id" : "agent_id";
      const entity = db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).get(id);
      if (!entity || entity.status !== "active") throw new MetadataError(`${kind}_not_found`, `${kind} unavailable`);
      const member = this.syncMember(db, this.requireCallerId(ctx), String(entity.team_id), ctx.authEpoch);
      if (member.role !== "admin") throw new MetadataError("permission_denied", "active team admin required");
      const metadata = this.parseMetadata(String(entity.metadata_json));
      const before = metadata.team_interaction_capture ?? null;
      metadata.team_interaction_capture = { enabled, scope: "team_interactions", review_required: true };
      const now = new Date().toISOString();
      db.prepare(`UPDATE ${table} SET metadata_json = ?, updated_at = ? WHERE ${key} = ?`).run(JSON.stringify(metadata), now, id);
      db.prepare("INSERT INTO meta_audit_events(event, actor_id, team_id, asset_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(`${kind}.capture-policy.set`, ctx.userId!, String(entity.team_id), null,
          JSON.stringify({ target_id: id, before, after: metadata.team_interaction_capture, personal_migration_authorized: false }), now);
      return db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).get(id) as unknown as TeamEntity | AgentEntity;
    });
  }

  private parseMetadata(raw: string | undefined): Record<string, unknown> {
    try {
      const value = raw ? JSON.parse(raw) : {};
      return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }

  async updateAssetForCaller(
    assetId: string,
    patch: Partial<AssetEntity> & { expected_version?: number },
    ctx: V3AuthContext,
  ): Promise<AssetEntity> {
    const { expected_version, ...changes } = patch;
    return this.mutateGovernedAsset(assetId, expected_version, ctx, "update", changes);
  }

  async deleteAssetsForCaller(assetIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const assetId of assetIds) {
      const asset = await this.getAssetById(assetId);
      if (asset) await this.assertAssetManagementAction(ctx, asset, "write");
    }
    throw new MetadataError("permission_denied", "physical asset deletion is forbidden; team admin must use asset/offline with expected_version");
  }

  async touchAssetUsageForCaller(assetId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerIsAssetOwner(ctx, assetId, "read");
    return this.touchAssetUsage(assetId);
  }

  /**
   * 为 `/v3/chat-memory/clear` 做整批前置解析：把 asset_id 映射到 (team, agent)。
   *
   * 语义（与需求「任一 memory_id 不合法时，整批拒绝」对齐）：
   *   - 每个 id 必须存在且 asset_type === "chat_memory"；
   *   - 必须能在该资产的 team 下定位到对应 agent；
   *   - 任一条不满足直接抛 MetadataError，整批不执行。
   *
   * **不做用户级 Owner 校验**：内核数据面的信任模型是 Bearer +
   * x-tdai-service-id 即管理员级凭据（与 L0–L3 删除接口一致）。
   * "仅资产 Owner 可操作"由面板后端在转发前完成。
   *
   * 只做校验与读取，**不修改任何资产字段** —— 清空只删内容不动资产。
   */
  async resolveChatMemoryTargets(
    assetIds: string[],
  ): Promise<Array<{ asset_id: string; team_id: string; agent_id: string }>> {
    const targets: Array<{ asset_id: string; team_id: string; agent_id: string }> = [];
    // 同一 team 的 agent 列表在批量场景里会被反复用到，按 team 缓存一次。
    const agentIdsByTeam = new Map<string, string[]>();

    for (const assetId of assetIds) {
      const asset = await this.getAssetById(assetId);
      if (!asset) {
        throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
      }
      if (asset.asset_type !== "chat_memory") {
        throw new MetadataError(
          "asset_type_mismatch",
          `asset ${assetId} is not a chat_memory asset (got ${asset.asset_type})`,
        );
      }

      let agentIds = agentIdsByTeam.get(asset.team_id);
      if (!agentIds) {
        agentIds = await this.listAllAgentIdsByTeam(asset.team_id);
        agentIdsByTeam.set(asset.team_id, agentIds);
      }

      const agentId = resolveChatMemoryAgentId(assetId, asset.team_id, agentIds);
      if (!agentId) {
        throw new MetadataError(
          "agent_not_found",
          `cannot resolve owning agent for chat_memory asset ${assetId} in team ${asset.team_id}`,
        );
      }
      targets.push({ asset_id: assetId, team_id: asset.team_id, agent_id: agentId });
    }
    return targets;
  }

  /**
   * 拉取一个 team 下全部 agent_id（分页遍历，单页上限 100）。
   * 加硬上限防御异常大team 把内存打满。
   */
  private async listAllAgentIdsByTeam(teamId: string): Promise<string[]> {
    const PAGE = 100;
    const MAX_AGENTS = 10_000;
    const ids: string[] = [];
    for (let offset = 0; offset < MAX_AGENTS; offset += PAGE) {
      const page = await this.store.listAgentsByTeam(teamId, { limit: PAGE, offset });
      for (const agent of page.items) ids.push(agent.agent_id);
      if (page.items.length < PAGE) break;
    }
    return ids;
  }

  async setAgentFixedAssetsForCaller(
    agentId: string,
    bindings: FixedAssetBindingInput[],
    ctx: V3AuthContext,
  ): Promise<void> {
    await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, agentId);
    return this.setAgentFixedAssets(agentId, bindings);
  }

  async grantAclForCaller(input: GrantAclInput, ctx: V3AuthContext): Promise<AclEntity> {
    const asset = await this.assertCallerIsAssetOwnerOrTeamAdmin(ctx, input.asset_id, "share");
    await this.assertCallerIsTeamAdmin(ctx, asset.team_id);
    const callerId = this.requireCallerId(ctx);
    if (input.granted_by !== callerId) {
      throw new MetadataError("permission_denied", "granted_by must match caller");
    }
    return this.grantAcl(input);
  }

  async revokeAclForCaller(id: string, ctx: V3AuthContext): Promise<void> {
    const acl = await this.store.getAclById(id);
    if (!acl) throw new MetadataError("acl_not_found", `acl not found: ${id}`);
    const asset = await this.assertCallerIsAssetOwnerOrTeamAdmin(ctx, acl.asset_id, "share");
    await this.assertCallerIsTeamAdmin(ctx, asset.team_id);
    return this.revokeAcl(id);
  }

  async listAclByAssetForCaller(
    assetId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<AclEntity>> {
    await this.assertCallerIsAssetOwnerOrTeamAdmin(ctx, assetId);
    return this.listAclByAsset(assetId, pagination);
  }

  // ── InstanceUpstreamConfig (v2 模型组) ─────────────────────────────────
  //
  // 对应设计文档 §6.B(groups/*) + §6.C(extraction/*) + §6.D(internal/list)。
  // Service 层职责:
  //   1. 应用层字段级校验(name 长度 / mode 合法性 / default 组不可改字段等)
  //   2. store 抛的 InstanceUpstreamWriteConflictError 翻译为 MetadataError
  //   3. Public/Internal 两条 list 路径:public 脱敏(api_key_masked),
  //      Internal 明文(供 Proxy 转发)
  //   4. 依赖调用方 (router 层) 提供 supported-agents 数组用于 seed 和 agents 校验;
  //      service 本身不知道 yaml/config 存在
  //
  // 校验矩阵(§5.3):
  //   default: name 固定 / mode='official' / base_url/api_key/model_id/description 必空;
  //            agents 可 0~N,允许 update
  //   custom:  name 非空 ≤64;agents ≥1;mode ∈ {custom_unified,custom_passthrough};
  //            base_url 非空;custom_unified 时 api_key 非空
  //   extraction: agents=[];mode='custom_unified';base_url + api_key 都必填

  private static readonly NAME_MAX_LEN = 64;
  // 与 §5.3 "允许中英文数字空格及 _-.()" 对齐;禁 换行/引号/尖括号/斜杠
  private static readonly NAME_INVALID_RE = /[\n\r"'<>\/\\]/;

  /**
   * 幂等确保 default 已 seed。Router 层给纯只读接口(supported-agents / extraction/get)
   * 用,不想让它们绕过 store 直接暴露 store 引用,就在 service 加一层薄转发。
   */
  async ensureDefaultSeeded(supportedAgents: SupportedAgent[]): Promise<void> {
    await this.store.ensureDefaultSeeded(supportedAgents);
  }

  /**
   * 列出所有组(default + custom),供 Panel B1 用。
   * seed 语义: supportedAgents 非空时,若表内无 default 自动 seed 一行。
   */
  async listInstanceUpstreamGroups(
    supportedAgents: SupportedAgent[],
  ): Promise<{ items: Record<string, unknown>[] }> {
    const rows = await this.store.listInstanceUpstreamGroups(undefined, supportedAgents);
    // 只返 default + custom(extraction 走 C 类接口)
    const filtered = rows.filter((r) => r.group_type !== "extraction");
    return { items: filtered.map((r) => this.toPublicGroup(r)) };
  }

  /**
   * 内部 D 接口:Proxy 拉数据,api_key 明文,全部行(含 extraction)。
   * 与 Panel 侧共用 seed 逻辑(店店层保证)。
   */
  async listInstanceUpstreamGroupsInternal(
    supportedAgents: SupportedAgent[],
  ): Promise<{ items: InstanceUpstreamConfigEntity[] }> {
    const rows = await this.store.listInstanceUpstreamGroups(undefined, supportedAgents);
    return { items: rows };
  }

  /** Panel B2: 新建 custom 组。 */
  async createInstanceUpstreamCustomGroup(
    input: {
      name: string;
      agents: string[];
      enabled?: boolean;
      mode: UpstreamMode;
      base_url: string;
      api_key?: string;
      model_id?: string;
      description?: string;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    this.assertGroupName(input.name);
    this.assertAgents(input.agents, supportedAgents, "custom");
    this.assertModeForGroupType("custom", input.mode);
    if (!input.base_url?.trim()) {
      throw new MetadataError("MISSING_BASE_URL", "base_url is required for custom group");
    }
    if (input.mode === "custom_unified" && !input.api_key?.trim()) {
      throw new MetadataError("MISSING_API_KEY", "api_key is required for custom_unified mode");
    }
    // 存量实例首个请求可能不是 list 而是直接 create,兜底 seed default
    // 防止 assertAgentsNotOverlap 见空表 → INSERT custom → 只有 1 行 custom
    // 无 default → 后续 hermes 请求 AGENT_NOT_CONFIGURED (design §5.5 存量兜底)
    await this.store.ensureDefaultSeeded(supportedAgents);
    try {
      const row = await this.store.createInstanceUpstreamGroup({
        group_type: "custom",
        name: input.name.trim(),
        agents: input.agents,
        enabled: input.enabled !== false,
        mode: input.mode,
        base_url: input.base_url.trim(),
        api_key: input.api_key ?? "",
        model_id: input.model_id ?? "",
        description: input.description ?? "",
      });
      return this.toPublicGroup(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /** Panel B3: PATCH 更新组(default 或 custom)。 */
  async updateInstanceUpstreamGroup(
    input: {
      group_id: string;
      group_type: GroupType;
      name?: string;
      agents?: string[];
      enabled?: boolean;
      mode?: UpstreamMode;
      base_url?: string;
      api_key?: string;
      model_id?: string;
      description?: string;
      expected_version?: number;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    if (input.group_type === "extraction") {
      throw new MetadataError("USE_EXTRACTION_ENDPOINT", "use /extraction/update for extraction row");
    }

    // default 组的 immutable 字段守卫
    if (input.group_type === "default") {
      const rejected: string[] = [];
      if (input.name !== undefined) rejected.push("name");
      if (input.mode !== undefined) rejected.push("mode");
      if (input.base_url !== undefined) rejected.push("base_url");
      if (input.api_key !== undefined) rejected.push("api_key");
      if (input.model_id !== undefined) rejected.push("model_id");
      if (input.description !== undefined) rejected.push("description");
      if (rejected.length > 0) {
        throw new MetadataError(
          "DEFAULT_GROUP_IMMUTABLE_FIELDS",
          `default group only allows updating agents / enabled; rejected: ${rejected.join(",")}`,
          { rejected_fields: rejected },
        );
      }
    }

    // custom 组字段校验(仅在传入时才校验)
    if (input.group_type === "custom") {
      if (input.name !== undefined) this.assertGroupName(input.name);
      if (input.agents !== undefined) this.assertAgents(input.agents, supportedAgents, "custom");
      if (input.mode !== undefined) this.assertModeForGroupType("custom", input.mode);
      if (input.base_url !== undefined && !input.base_url.trim()) {
        throw new MetadataError("MISSING_BASE_URL", "base_url must be non-empty");
      }
    }

    // 存量兜底 seed (同 create 分支说明)
    await this.store.ensureDefaultSeeded(supportedAgents);
    try {
      const row = await this.store.updateInstanceUpstreamGroup({
        group_id: input.group_id,
        expected_group_type: input.group_type,
        expected_version: input.expected_version,
        name: input.name?.trim(),
        agents: input.agents,
        enabled: input.enabled,
        mode: input.mode,
        base_url: input.base_url?.trim(),
        api_key: input.api_key,
        model_id: input.model_id,
        description: input.description,
      });
      return this.toPublicGroup(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /** Panel B4: 切换 enabled 字段。 */
  async toggleInstanceUpstreamGroup(
    input: {
      group_id: string;
      enabled: boolean;
      expected_version?: number;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    // 存量兜底 seed (同 create 分支说明)
    await this.store.ensureDefaultSeeded(supportedAgents);
    try {
      const row = await this.store.toggleInstanceUpstreamGroup(input);
      return { group_id: row.group_id, enabled: row.enabled, updated_at: row.updated_at };
    } catch (e) {
      const err = this.translateUpstreamConflict(e);
      // extraction 用 C4 toggle,B4 拿到 extraction 的 group_id 是走错通道
      if (err.code === "group_not_found") throw err;
      throw err;
    }
  }

  /** Panel B5: 物理删除 custom 组。 */
  async deleteInstanceUpstreamGroup(
    input: { group_id: string },
    supportedAgents: SupportedAgent[],
  ): Promise<{ deleted: boolean; released_agents: string[] }> {
    // 存量兜底 seed (同 create 分支说明)
    await this.store.ensureDefaultSeeded(supportedAgents);
    const existing = await this.store.getInstanceUpstreamGroup(input.group_id);
    if (!existing) {
      throw new MetadataError("GROUP_NOT_FOUND", `group not found: ${input.group_id}`);
    }
    if (existing.group_type === "default") {
      throw new MetadataError(
        "CANNOT_DELETE_DEFAULT",
        "default group cannot be deleted; set agents:[] + enabled:false instead",
      );
    }
    if (existing.group_type === "extraction") {
      throw new MetadataError(
        "USE_EXTRACTION_ENDPOINT",
        "use /extraction/delete for extraction row",
      );
    }
    const ok = await this.store.deleteInstanceUpstreamGroup(input);
    return { deleted: ok, released_agents: existing.agents };
  }

  // ── C 类:extraction 行 ─────────────────────────────────────────────

  async getInstanceUpstreamExtraction(
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    // 只读也 seed:用户如果直接调 extraction/get 看到 default 未配置会误以为
    // 实例真的没 default,去手动"配 default"就绕了 official 默认模型的语义。
    // 每个实例都是自带 default 的,只是懒配置。查 = 保证有 default 存在。
    await this.store.ensureDefaultSeeded(supportedAgents);
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "extraction" });
    const ext = rows[0];
    if (!ext) return { configured: false, enabled: false };
    return {
      configured: true,
      enabled: ext.enabled,
      base_url: ext.base_url,
      api_key_masked: ext.api_key ? maskKeyValue(ext.api_key) : "",
      model_id: ext.model_id,
      description: ext.description,
      updated_at: ext.updated_at,
    };
  }

  async createInstanceUpstreamExtraction(
    input: {
      base_url: string;
      api_key: string;
      model_id?: string;
      enabled?: boolean;
      description?: string;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    if (!input.base_url?.trim()) {
      throw new MetadataError("MISSING_BASE_URL", "base_url is required for extraction");
    }
    if (!input.api_key?.trim()) {
      throw new MetadataError("MISSING_API_KEY", "api_key is required for extraction");
    }
    // 存量兜底 seed:Panel 首个请求可能直接 extraction/create,不走 list/groups
    await this.store.ensureDefaultSeeded(supportedAgents);
    try {
      const row = await this.store.createInstanceUpstreamGroup({
        group_type: "extraction",
        name: EXTRACTION_GROUP_NAME,
        agents: [],
        enabled: input.enabled !== false,
        mode: "custom_unified",
        base_url: input.base_url.trim(),
        api_key: input.api_key.trim(),
        model_id: input.model_id ?? "",
        description: input.description ?? "",
      });
      return this.toPublicExtraction(row);
    } catch (e) {
      const err = this.translateUpstreamConflict(e);
      if (err.code === "extraction_already_exists") {
        throw new MetadataError(
          "EXTRACTION_ALREADY_CONFIGURED",
          "extraction row already exists; use /extraction/update to modify",
        );
      }
      throw err;
    }
  }

  async updateInstanceUpstreamExtraction(
    input: {
      base_url?: string;
      api_key?: string;
      model_id?: string;
      enabled?: boolean;
      description?: string;
      expected_version?: number;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    if (input.api_key !== undefined && input.api_key.trim() === "") {
      // extraction 必须有 key,清空要走 delete
      throw new MetadataError(
        "MISSING_API_KEY",
        "api_key cannot be cleared via update; use /extraction/delete instead",
      );
    }
    if (input.base_url !== undefined && !input.base_url.trim()) {
      throw new MetadataError("MISSING_BASE_URL", "base_url must be non-empty");
    }

    // 存量兜底 seed
    await this.store.ensureDefaultSeeded(supportedAgents);
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "extraction" });
    const ext = rows[0];
    if (!ext) {
      throw new MetadataError(
        "EXTRACTION_NOT_CONFIGURED",
        "extraction row does not exist; use /extraction/create first",
      );
    }
    try {
      const row = await this.store.updateInstanceUpstreamGroup({
        group_id: ext.group_id,
        expected_group_type: "extraction",
        expected_version: input.expected_version,
        base_url: input.base_url?.trim(),
        api_key: input.api_key?.trim(),
        model_id: input.model_id,
        enabled: input.enabled,
        description: input.description,
      });
      return this.toPublicExtraction(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async toggleInstanceUpstreamExtraction(
    input: {
      enabled: boolean;
      expected_version?: number;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    // 存量兜底 seed
    await this.store.ensureDefaultSeeded(supportedAgents);
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "extraction" });
    const ext = rows[0];
    if (!ext) {
      throw new MetadataError(
        "EXTRACTION_NOT_CONFIGURED",
        "extraction row does not exist",
      );
    }
    try {
      const row = await this.store.toggleInstanceUpstreamGroup({
        group_id: ext.group_id,
        enabled: input.enabled,
        expected_version: input.expected_version,
      });
      return { enabled: row.enabled, updated_at: row.updated_at };
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async deleteInstanceUpstreamExtraction(
    supportedAgents: SupportedAgent[],
  ): Promise<{ deleted: boolean }> {
    // 存量兜底 seed
    await this.store.ensureDefaultSeeded(supportedAgents);
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "extraction" });
    const ext = rows[0];
    if (!ext) return { deleted: true }; // 幂等:不存在也返 true
    const ok = await this.store.deleteInstanceUpstreamGroup({ group_id: ext.group_id });
    return { deleted: ok };
  }

  // ── 内部工具 ─────────────────────────────────────────────

  private assertGroupName(name: string): void {
    const trimmed = (name ?? "").trim();
    if (!trimmed) {
      throw new MetadataError("MISSING_GROUP_NAME", "group name is required");
    }
    if (trimmed.length > MetadataService.NAME_MAX_LEN) {
      throw new MetadataError(
        "MISSING_GROUP_NAME",
        `group name exceeds ${MetadataService.NAME_MAX_LEN} chars`,
      );
    }
    if (MetadataService.NAME_INVALID_RE.test(trimmed)) {
      throw new MetadataError(
        "MISSING_GROUP_NAME",
        "group name contains invalid characters (newline / quotes / angle brackets / slashes)",
      );
    }
  }

  private assertAgents(agents: string[], supported: SupportedAgent[], groupType: GroupType): void {
    if (groupType === "custom" && agents.length === 0) {
      throw new MetadataError("INVALID_AGENTS", "custom group must have at least 1 agent");
    }
    if (supported.length === 0) return; // 无 supported 列表时跳过枚举校验(仅 boot-time 极端情况)
    const supportedSet = new Set(supported.map((a) => a.agent_source));
    const unknown = agents.filter((a) => !supportedSet.has(a));
    if (unknown.length > 0) {
      throw new MetadataError(
        "INVALID_AGENTS",
        `unknown agents: ${unknown.join(",")}`,
        { unknown_agents: unknown },
      );
    }
  }

  private assertModeForGroupType(gt: GroupType, mode: UpstreamMode): void {
    if (gt === "custom" && mode === "official") {
      throw new MetadataError(
        "INVALID_MODE_FOR_GROUP_TYPE",
        "custom group cannot use official mode",
      );
    }
    if (gt === "default" && mode !== "official") {
      throw new MetadataError(
        "INVALID_MODE_FOR_GROUP_TYPE",
        "default group must use official mode",
      );
    }
    if (gt === "extraction" && mode !== "custom_unified") {
      throw new MetadataError(
        "INVALID_MODE_FOR_GROUP_TYPE",
        "extraction row must use custom_unified mode",
      );
    }
  }

  private toPublicGroup(row: InstanceUpstreamConfigEntity): Record<string, unknown> {
    return {
      group_id: row.group_id,
      group_type: row.group_type,
      name: row.name,
      agents: row.agents,
      enabled: row.enabled,
      mode: row.mode,
      base_url: row.base_url,
      api_key_masked: row.api_key ? maskKeyValue(row.api_key) : "",
      model_id: row.model_id,
      description: row.description,
      version: row.version,
      updated_at: row.updated_at,
    };
  }

  private toPublicExtraction(row: InstanceUpstreamConfigEntity): Record<string, unknown> {
    return {
      configured: true,
      enabled: row.enabled,
      base_url: row.base_url,
      api_key_masked: row.api_key ? maskKeyValue(row.api_key) : "",
      model_id: row.model_id,
      description: row.description,
      version: row.version,
      updated_at: row.updated_at,
    };
  }

  private translateUpstreamConflict(e: unknown): MetadataError {
    if (e instanceof InstanceUpstreamWriteConflictError) {
      const codeMap: Record<string, string> = {
        agents_overlap: "AGENTS_OVERLAP",
        name_duplicate: "DUPLICATE_GROUP_NAME",
        group_not_found: "GROUP_NOT_FOUND",
        group_type_mismatch: "GROUP_TYPE_MISMATCH",
        version_mismatch: "WRITE_CONFLICT",
        default_already_exists: "CANNOT_CREATE_DEFAULT",
        extraction_already_exists: "EXTRACTION_ALREADY_CONFIGURED",
      };
      const mapped = codeMap[e.reason] ?? e.reason;
      return new MetadataError(mapped, e.message, e.detail);
    }
    if (e instanceof MetadataError) return e;
    // 未知错误:包装抛出
    return new MetadataError("internal_error", e instanceof Error ? e.message : String(e));
  }
}
