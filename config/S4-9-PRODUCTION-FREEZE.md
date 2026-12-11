# S4-9 生产冻结

## 状态

```text
S4_9_0_COMPLETE
S4_9_1 = PRODUCTION_TEAM_CORE_READY_NON_PUBLIC
REAL_43_51_ENROLLMENT = PENDING_S4_9_2
FORMAL_MEMORY_ROUTE = NOT_ENABLED
```

本文件冻结 S4-9 的生产范围、入口方案、身份流程、模型费用边界和上线顺序。它不授权立即切换 `/memory/v1`，也不授权真实个人资产迁移。

---

## 1. 已确认的产品决策

| 决策 | 冻结结果 |
|---|---|
| 生产团队页面 | 接入现有 `/memory-hub`：采用 `/memory-hub/team` 独立团队页 + shim 链接；官方 MemoryPanel 源码作为参考，原生标签后续评估 |
| 43 成员管理 | 开放真实邀请/添加/移除；新成员必须先完成身份登记 |
| 真实模型召回 | 批准费用后使用真实模型，优先 `deepseek-flash`；不设硬性费用上限，保留用量统计和手动熔断 |
| `/memory-trial/v1` | 保留到用户明确说可以下线；S4-9 不自动删除 |
| 单资产迁移试点 | 暂缓；只有明确要迁移某个真实个人资产时才做，一次一例 |

---

## 2. 前端可行性结论

现有 `/memory-hub` 是 **编译后的只读前端**：

- 活动 bundle：`hub/hub-web-unified/assets/main-C2Qqa954.js`
- 部署 bundle 没有 source map
- 硬编码能力档：`single-owner-readonly-memory-v1`
- 团队管理按钮被禁用：`团队管理 · 本次未开放`
- 允许的 API 只有 9 个只读接口，`Members` 在 unsupported 列表
- 本机存在官方上游源码：

```text
/opt/tencentdb-integration/upstream
commit 8b86874 (2026-09-29)
MIT
MemoryPanel/web
```

官方源码包含：

```text
src/components/team/TeamManagementPanel.tsx
src/components/team/MemberSection.tsx
src/components/team/TeamHeaderCard.tsx
src/layouts/GlobalHeader/TeamSwitcher.tsx
src/pages/MembersPage/index.tsx
src/lib/api/teams.ts
src/lib/api/users.ts
```

但官方完整面板还包含 Wiki、CodeGraph、Skills、Tasks、Agents、API Keys、Analytics，并依赖官方 MemoryCore API。

因此：

```text
直接改 deployed minified bundle = 不采用
重建完整官方 MemoryPanel = 可行但范围过大，需要裁剪和 API 适配，不作为 S4-9 v1
独立团队页 + shim 入口 = 采用
官方源码作为团队页样式/API 结构参考
原生标签 = 有条件可做（裁剪版 MemoryPanel），后续再评估
```

### 采用的接入方式

```text
/memory-hub/team              独立团队页
/memory-hub/api/v1/team/*     团队只读/管理 API
session-shim.js               只对已登记团队成员注入“团队记忆”链接
```

- 个人 `/memory-hub` 页面保持只读，不改能力档；
- 团队页使用同一个 opaque session，不在浏览器暴露 shared credential；
- 团队记忆视图只读；
- 43 在团队页看到成员管理；
- 51 不看到成员管理；
- 内存写入仍走 `/memory/v1`，不在团队页写。

前端证据：

```text
s4-production-v1/evidence/S4-9-0-FRONTEND-FEASIBILITY.json
```

7 个个人实例盘点：

```text
s4-production-v1/evidence/S4-9-0-INSTANCE-INVENTORY.json
```

---

## 3. 生产架构

```text
/memory/v1
  → nginx
  → Memory API (172.18.0.1:20233)
  → Identity Broker (127.0.0.1:20232)
  → Production Team Core (127.0.0.1:20231)

/memory-hub/team
  → existing page ingress / unified router
  → Team Page API
  → Identity Broker + Team Core

/memory-hub (personal)
  → unchanged S3 unified readonly path
```

### 端口规划

| 服务 | 端口 | 绑定 | 暴露 |
|---|---|---|---|
| Production Team Core | 20231 | 127.0.0.1 | 仅本机服务 |
| Identity Broker | 20232 | 127.0.0.1 | 仅本机服务 |
| Memory API `/memory/v1` | 20233 | 172.18.0.1 | 仅 nginx |
| 团队页 | `/memory-hub/team` | 现有 20220/page ingress | 经现有 `/memory-hub` |
| 模型 | `/v1` | 现有 New-API/CPA | 不变 |

### 生产路径

```text
s4-production-v1/
  config/
  team-root/metadata/metadata.sqlite
  team-root/memory/memory.sqlite
  broker/credential-registry.sqlite
  broker/identity-links.sqlite
  broker/team-session-revocations.sqlite
  broker/team-delegation-jti.sqlite
  broker/delegation-signing.key       0600
  services/
  team-page/
  evidence/
```

不读取、不复制、不修改任何个人 memory root。

---

## 4. 生产身份与成员

### 初始成员

```text
Team:        team-s4-43-51-prod
43:          shared-user-43-prod, admin
51:          shared-user-51-prod, member
Asset:       team-asset-s4-prod-chat-memory
```

### 43/51 生产登记

- 使用真实 Core User Key；
- 对个人面板 verify；
- 建立 production identity link；
- 43/51 必须映射到不同 shared user；
- 键值不落库、不进日志、不进 URL；
- 验收环境的临时 link 不复用。

### 新成员邀请与登记

新成员不能直接按 shared user ID 加入团队。流程固定为：

```text
43 生成一次性邀请
→ 新成员输入自己的 Core User Key
→ 个人面板 verify
→ Broker 创建 ENROLLED_PENDING_TEAM 身份
→ 43 将已登记成员加入团队
→ 角色 member
```

邀请要求：

- 一次性 token，只存 SHA-256 哈希；
- TTL 24 小时；
- 单次使用；
- 绑定被邀请人 label / instance；
- 审计生成、使用、过期、撤销；
- 43 不能邀请未登记的人直接成为成员。

### 成员移除

```text
membership removed
→ identity link revoked
→ auth_epoch + 1
→ sessions / delegation revoked
→ agent bindings cleared
→ team assets / memory retained
→ audit retained
```

43 和 51 受保护，不能被移除。

---

## 5. `/memory/v1` 合同

### 认证

```text
Authorization: Bearer <Core User Key>
或
x-tdai-user-key: <Core User Key>
```

不接收 URL query 中的 Key。

### 接口

```text
GET  /memory/v1/scopes
POST /memory/v1/ingest
POST /memory/v1/recall
POST /memory/v1/search
GET  /memory/v1/assets
```

### 范围

```text
团队 L0 / L1
chat_memory
PUBLISHED only
```

不包含：

```text
L2 / L3
wiki / skill / code_graph
批量迁移
物理删除
跨团队
```

### 权限

- 43 admin：读、写、成员管理、团队资产管理；
- 51 member：读、写团队 `chat_memory`，不能管理成员/资产/ACL/可见性；
- 非成员：全部拒绝；
- 个人私有资产不出现在团队 scope。

### 内部身份

```text
Core Key
→ personal panel verify
→ personal user_id
→ Identity Broker
→ shared_user_id / team_id / role
→ short-lived HMAC delegation
→ Team Core
```

浏览器永远拿不到 shared internal key。

---

## 6. 模型召回

### 模型

```text
provider route: https://api.zhongjx.xyz/v1
model:          deepseek-flash
```

模型路由不变，不新增模型通道。

### 费用范围

第一版建议：

- 模型只用于 `recall` 的答案合成；
- `ingest` 的 L1 提取保持确定性/异步，不默认调用模型；
- 如后续要模型提取 L1，需要单独确认费用。

### 预算闸门

用户确认：**不设置硬性费用上限**。

仍保留以下安全措施：

```text
每次请求有 max tokens 上限
记录每次模型调用的 token 用量
提供手动模型调用熔断开关
模型失败时降级为检索结果
不静默重试
```

模型 Key：

- 只在服务端 0600 文件；
- 不进浏览器、不进日志；
- 每次调用记录 token 用量和结果状态。

---

## 7. 单资产迁移试点

“单资产试点”是指：把 **一个已有的真实个人 `chat_memory` 资产** 搬进团队，验证迁移链路，而不是复制全部个人记忆。

它验证：

```text
源资产冻结
L0/L1 快照与 digest
refs 重映射
owner/team 转换
迁移证书
源资产 quarantine
团队页面可见性
失败回滚
```

它不是 S4-9 的必选项。如果团队从新的团队记忆开始使用，不需要做试点。

当前决策：

```text
S4-9 v1：暂缓
触发条件：当你明确想把某个个人记忆资产搬进团队时
范围：一次只迁移一个最小、非敏感、已发布 chat_memory
Owner：51
Approver：43
L1：不重新提取
Source：quarantine，不物理删除
```

S4-9-0 不读取或挑选真实个人内容。

---

## 8. 上线顺序

```text
S4-9-0 生产冻结
  ↓
S4-9-1 Production Team Core + Broker + Memory API（非公开）
  ↓
S4-9-2 43/51 生产身份登记
  ↓
S4-9-2.5 单资产迁移试点（可选，需单独批准）
  ↓
S4-9-3 /memory/v1 受控测试 + 模型召回（费用闸门）
  ↓
S4-9-4 /memory-hub/team 团队页 + shim 入口
  ↓
S4-9-5 43/51 正式验收
  ↓
S4-9-6 切换 /memory/v1 + 观察
  ↓
S4-9-7 用户确认后下线 /memory-trial/v1
```

---

## 9. 正式验收矩阵

### 身份

- 43/51 真实 Key 登录；
- 映射到不同 shared user；
- 43 admin、51 member；
- 无 Key 明文；
- session 可撤销。

### 团队页

- `/memory-hub` 个人页不变；
- 团队成员看到“团队记忆”链接；
- 非成员看不到/拒绝；
- 团队页只读 PUBLISHED L0/L1；
- 51 无成员管理；
- 43 有成员管理；
- 43 可生成邀请；
- 新成员完成登记后才能加入；
- 43/51 不能被移除。

### `/memory/v1`

- 43/51 可读写团队 `chat_memory`；
- 51 不能管理；
- 非成员拒绝；
- 个人资产不串线；
- PUBLISHED only；
- 幂等、分页、搜索；
- 模型召回在预算内；
- 超限降级检索。

### 回归

- `/memory-hub/` 200；
- `/memory-admin` 401；
- `/memory-trial` 503；
- `/memory-trial/v1` 未删除；
- `/v1` 模型路由不变；
- 未迁移个人资产（除非单资产试点单独批准）。

---

## 10. 回退

- `/memory/v1` 路由关闭；
- 团队页 feature flag 关闭，shim 链接移除；
- 个人 `/memory-hub` 不变；
- `/memory-trial/v1` 保留；
- 撤销生产 session/delegation（如需要）；
- 保留 Team Core 数据和审计，不物理删除。

---

## 11. 停止门

出现任一情况停止：

- 需要 patch minified bundle 才能继续；
- 个人 `/memory-hub` 出现回归；
- 团队页暴露个人私有记忆；
- 未登记成员可以被直接加入；
- Key 明文进入 DB/日志/浏览器存储；
- 模型费用超过上限；
- 正式验收未通过就切换 `/memory/v1`；
- `/memory-trial/v1` 被提前删除；
- 未批准就迁移真实个人资产。

---

## 12. 当前状态与仍需确认

已完成：

- S4-9-0 生产冻结与前端可行性；
- S4-9-1 非公开生产 Team Core/Broker 初始化；
- 无服务监听、无 identity link、无真实 Key、无模型调用。

仍需确认：

1. 团队页 `/memory-hub/team` + shim 实施；
2. 43/51 生产身份登记（S4-9-2）；
3. 单资产试点暂缓；有明确资产时再单独批准；
4. 正式 `/memory/v1` 切换和 `/memory-trial/v1` 下线仍需单独确认。

模型费用已确认：不设硬性上限；保留用量统计和手动熔断。
