/**
 * 外部知识源认证 —— 通用类型契约（资源级绑定）。
 *
 * wiki 与 codegraph 共用一套：凭据挂在被访问的资源上（`code_graph_id` / `wiki_id`），
 * 不属人。设计文档：MemoryPanel/docs/design/2026-09-08-external-source-import.md §1.1 / §4.1。
 *
 * 完整凭据使用 AES-256-GCM envelope 存入 cred_secret，绑定 service/team/resource/provider；
 * 仅 KS 使用时在内存解密（路由层只回吐元数据）。旧 base64 只能显式离线迁移。
 */

/**
 * 凭据形态：
 *   - `bearer`：单一 token（PAT）—— 由平台协议提供占位用户名做 basic-auth 注入
 *   - `basic`：用户名 + 密码（用户自填 username）
 *
 * 新增方式先在 `code-source/auth-methods/` 加实现，再回来加联合成员。
 * 不预留未实现的成员（避免"看起来支持但实际走不通"的误导）。
 */
export type CredentialKind = "bearer" | "basic";

/**
 * 资源引用 —— 凭据的绑定单位。
 * 主键 (service_id, resource_type, resource_id)，与凭据表 PK 同构。
 */
export type ResourceRef =
  | { type: "code-graph"; serviceId: string; resourceId: string; teamId?: string }
  | { type: "wiki"; serviceId: string; resourceId: string; teamId?: string };
// teamId is an optional caller assertion, always checked against the persisted resource owner.

export type ResourceType = ResourceRef["type"];

export interface SourceCredential {
  kind: CredentialKind;
  /** 长期令牌；basic 时为 password。 */
  secret: string;
  /** basic 认证的用户名（用户自填）；PAT 类由来源固定（见 CLONE_USERNAME）。 */
  username?: string;
  /** 协议特有字段（mcp_url / corpid / header 名）。 */
  extra?: Record<string, unknown>;
}

/** 凭据元数据（永不包含明文）。 */
export interface CredentialStatus {
  resource_type: ResourceType;
  resource_id: string;
  provider_id: string;
  cred_kind: CredentialKind;
  last_verified_at: string | null;
  updated_at: string;
}

/** 资源级凭据存储。 */
export interface ICredentialStore {
  /** 仅 KS 内使用。无行 → null；旧格式/损坏/错密钥/跨scope → 明确错误，绝不当作丢失或写回。 */
  get(ref: ResourceRef): SourceCredential | null;
  /** provider_id 记录协议来源，同时参与认证 AAD，改 provider 必须重新加密。 */
  put(ref: ResourceRef, cred: SourceCredential, providerId: string, updatedBy?: string): void;
  delete(ref: ResourceRef): boolean;
  /** 仅元数据，不回吐 secret。 */
  status(ref: ResourceRef): CredentialStatus | null;
  /**
   * 列出**全服务**下某类资源的全部凭据行（仅 id + service，供后台调度器扫描）。
   * KS 内部方法，不对外暴露 HTTP 端点（跨资源枚举增加越权面）。
   */
  listAllByType(type: ResourceType): Array<{ serviceId: string; resourceId: string }>;
  /** 记录一次校验结果（仅更新时间戳）。 */
  recordVerify(ref: ResourceRef): void;
}

/** 密文行（落库形态）。 */
export interface CredentialRow {
  service_id: string;
  resource_type: ResourceType;
  resource_id: string;
  provider_id: string;
  cred_kind: CredentialKind;
  cred_secret: string;                // authenticated, versioned AES-GCM envelope
  cred_username: string | null;       // null on new writes; username is inside envelope
  cred_extra_json: string | null;     // null on new writes; extra is inside envelope
  last_verified_at: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}
