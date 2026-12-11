# Memory Hub

**团队记忆中枢** —— 让 AI 客户端在协作开发中自动沉淀、蒸馏并共享团队记忆。

Memory Hub 是一个可私有化部署的团队记忆平台：成员用 ZCode / Codex / KimiCode / CodeBuddy 等 AI 客户端正常协作，平台经 OpenAI 兼容网关接入，将对话自动沉淀为分层记忆（L0 → L1），经审核发布后在团队内可检索、可注入，实现"团队越协作，记忆越丰富"。

```
成员浏览器 ──HTTPS──▶ nginx ──▶ Panel（管理控制台 + Web 入口）
AI 客户端 ──OpenAI 兼容协议──▶ Proxy 网关 ──▶ LLM 网关
                                    │
                              自动捕获对话 ▼
                    Core 记忆引擎（L0/L1 分层 + SQLite/向量检索）
                                    │
                    Knowledge 服务（Wiki / CodeGraph / Skill）
```

## 核心特性

- **自动沉淀**：对话经 Proxy 自动成对落库（L0 原始对话），无需手动整理
- **分层记忆**：L0 原始对话 → L1 原子记忆（LLM 蒸馏候选）→ 审核发布 → 团队检索
- **团队共享与隐私边界**：共享 Agent 团队可见、私有 Agent 仅本人可见、跨团队隔离
- **多客户端接入**：ZCode / Codex / KimiCode / CodeBuddy / Claude Code 等 OpenAI 兼容客户端，零自定义 header
- **企业 SSO**：OIDC 登录（Authentik 等 IdP），HttpOnly 会话 + CSRF，支持账号预绑定
- **会话归属自动绑定**：新会话首条消息经客户端原生弹窗选择团队/助手，绑定后全程沿用
- **完整治理**：L1 发布审核队列、ACL 授权、操作审计、用量计费台账
- **私有化部署**：单容器运行，SQLite 存储，密钥文件自举生成，数据完全自主

## 仓库结构

```
memory-hub/
├── modules/                  # 平台核心模块（TypeScript / Python）
│   ├── core/                 # 记忆引擎：四层记忆 L0→L1→L2→L3、网关、metadata、调度
│   ├── knowledge/            # 知识服务：LLM-Wiki、CodeGraph、Skill、来源凭据管理
│   ├── panel/                # 管控面板：团队/用户/Agent/资产治理（web/ 为前端源码）
│   ├── proxy/                # Context Proxy：OpenAI 兼容网关、自动捕获、JSONL 审计
│   ├── typescript-sdk/       # TS SDK（v3 严格隔离 API + Skill）
│   ├── python-sdk/           # Python SDK
│   └── legacy-adapter/      # 旧协议适配参考
├── services/                 # 周边服务与运维脚本
│   ├── production/           #   server.mjs（单容器组装入口）+ start-platform.sh + OIDC 预绑定
│   ├── s4-9-*-*.py/.ps1      #   记忆 API / 团队 BFF / 注册 / 验收测试
├── web-enroll/               # 成员注册页（静态）
├── config/                   # 生产契约（团队/记忆 API）+ 配置模板
├── scripts/                  # 各服务启停脚本
├── tools/                    # 冷备份、负载测试、SDK 测试、合成仓库工具
└── ops/                      # mailbridge（告警本地收件箱）
```

## 架构说明

### 部署形态：单容器多进程

平台以**一个容器**承载全部服务（由 `services/production/server.mjs` 组装启动），nginx 做公网反向代理与 TLS 终结：

| 进程 | 端口（容器内） | 职责 |
|---|---|---|
| Core Gateway | 21251 | 记忆引擎主服务：metadata、L0/L1 管道、检索、治理 |
| Knowledge | 21253 | Wiki / CodeGraph / Skill / 来源凭据 |
| Panel | 21257 (TLS) | 管理控制台与 BFF（对外唯一 Web 入口） |
| Proxy | 8096 | OpenAI 兼容网关：模型转发 + 对话自动捕获 |
| injection | 21252 | 上下文注入服务 |
| mailbridge | 9800 | 告警本地收件箱（SQLite outbox） |

容器内进程相互走 `127.0.0.1`，对外仅 Panel（经 nginx）与 Proxy 两个入口。

### 记忆管道

```
对话（user+assistant 成对）
  └─▶ L0 原始对话记录（PUBLISHED）
        └─▶ L1 原子记忆（LLM 蒸馏候选 → 审核队列）
              └─▶ 审核发布 → 团队检索（search / recall，PUBLISHED-only）
```

- 团队维度隔离：数据面按 `team_id / asset_id` 谓词过滤，跨团队不可见
- 资产模型：`chat_memory`（共享 Agent 需显式 ACL 授权写）、Wiki、Skill
- 检索：SQLite 向量 / FTS；召回支持引用记录 ID

### 身份与安全边界

- **Web 端**：OIDC 授权码流程（Authentik 等），Panel 签发 HttpOnly 会话 + CSRF；`user_key` 仅用于 CLI/Proxy
- **Proxy 端**：`Authorization: Bearer sky-mem-xxx`（成员个人 key，白名单文件管控）
- **服务间**：Core / Knowledge / Panel 各自服务密钥（首启自举生成，0600 落盘），不进浏览器、不进命令行参数
- **委托**：短期 HMAC 委托凭据（TTL 300s、jti 防重放、成员撤销即失效）
- 会话归属按 `(team, agent, session)` 三元组建 consent 并落 L0

## 环境要求

| 依赖 | 说明 |
|---|---|
| Docker | 运行平台容器（镜像内含 Node 运行时） |
| nginx | 公网反向代理 + TLS 终结（`/` → Panel 21257，`/proxy/` → 8096） |
| LLM 网关 | OpenAI 兼容 API（base URL + key + 模型名），用于 L1 蒸馏与 recall 合成 |
| OIDC IdP | Authentik / Keycloak 等标准 OIDC Provider（可选，但生产推荐） |
| 磁盘 | SQLite 存储；`state/` 数据根建议独立数据盘 |

## 快速开始

> 以下命令假设按生产布局摆放（见 `start-platform.sh` 头部注释）；布局可由环境变量覆盖。

### 1. 准备配置

```bash
cp config/platform.oidc.env.example services/production/platform.oidc.env
chmod 600 services/production/platform.oidc.env
# 填入 IdP 的 issuer / client_id / client_secret / redirect_uri

cp config/memory-model.env.example config/memory-model.env
chmod 600 config/memory-model.env   # 填入模型网关 key
```

### 2. 组装运行时（构建产物）

平台容器内挂载运行时产物（`runtime/` + `artifacts/` + `web/dist`）与依赖树（`node_modules`）。首次部署需从 `modules/` 构建各模块产物，并按如下布局摆放：

```
<BASE>/releases/<release>/RC/<rc>/runtime/{knowledge,web,panel}
<BASE>/releases/<release>/RC/<rc>/artifacts/gateway.mjs
<BASE>/releases/<release>/work/modules/{core,knowledge,panel,proxy}/node_modules
```

### 3. 启动

```bash
bash services/production/start-platform.sh
```

首启时 `server.mjs` 自动完成：密钥自举（`state/<env>/secrets/*.key`，0600）、admin 与团队初始化（幂等，凭据快照落 `credentials.json`）、就绪标记 `READY.json`。

### 4. 验证

```bash
curl -sk https://127.0.0.1:21357/api/v1/auth/methods   # 期望返回 user_key + oidc
curl -sk https://<host>/proxy/<client>/main/v1/models    # 经 nginx 的 proxy 链路
```

### 5. 周边服务（可选）

```bash
bash scripts/start-enroll.sh      # 成员注册服务（20234）
bash scripts/start-team-bff.sh    # 团队 BFF（20237）
bash scripts/status-memory-api.sh # 记忆 API 状态（20233）
```

## 配置参考

### 平台环境变量（容器）

| 变量 | 默认 | 说明 |
|---|---|---|
| `S4_DATA_ROOT` | `/data` | 容器内数据根 |
| `S4_MODEL_BASE_URL` | — | 模型网关 base URL（OpenAI 兼容） |
| `S4_MODEL_ID` | — | 默认模型名 |
| `S4_TEAM_NAME` | `团队记忆` | 首次自举创建的团队名 |
| `S4_ADMIN_USERNAME` | `admin` | 自举管理员用户名 |

### OIDC 环境变量（`platform.oidc.env`）

见 `config/platform.oidc.env.example`。该文件通过 `--env-file` 注入，**不得移除**，否则登录方式将缺失 OIDC。

### 密钥文件（首启自举生成，位于 `state/<env>/secrets/`）

| 文件 | 用途 |
|---|---|
| `core-service.key` | Core 服务间认证 |
| `admin-user.key` | 管理员 user_key（治理操作） |
| `knowledge-service.key` | Knowledge 服务认证 |
| `model.key` | 模型网关调用凭据 |
| `wiki-initial-signer.key` | Wiki 初始发布签名（ed25519） |

Proxy 侧另需 `state/<env>/proxy/`：`core-svc.key`、`upstream.key`、`access-keys.txt`（客户端 key 白名单，每行一个）。

## 使用指南

### 成员：网页端

1. 打开平台首页，选择 **OpenID Connect 登录**（推荐）或 user_key 登录
2. 「团队」查看/切换团队；「Agents」查看共享 Agent 与私有 Agent
3. 「记忆」页关键词检索团队记忆；对话自动蒸馏 L1 候选，审核发布后全团队可检索

隐私边界：私有 Agent 的记忆仅本人可见；共享 Agent / 团队 Wiki / 已发布 Skill 对团队成员可见；跨团队不可见。

### 成员：AI 客户端接入（经 Proxy）

只需配置两项，无需任何自定义 header：

- **baseURL**：`https://<host>/proxy/<client>/main/v1`
- **API key**：本人 user_key（如 `sky-mem-<姓名拼音>`）

支持的客户端适配段：`zcode` / `kimicode` / `codebuddy` / `codex` / `claude-code`（通用 OpenAI 兼容）。

```bash
curl -s https://<host>/proxy/zcode/main/v1/chat/completions \
  -H 'content-type: application/json' \
  -H 'Authorization: Bearer sky-mem-zhangsan' \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"..."}]}'
```

新会话首条消息会触发一次**归属选择弹窗**（客户端原生 AskUserQuestion）：选团队 → 选助手；绑定后本会话不再询问。也可用 `x-team-id` / `x-agent-id` / `x-session-id` header 显式固定归属。

Codex 走 Responses API（`/proxy/codex/main/v1/responses`），会话标识用 `session-id` header。

### 管理员

- **重建/切 RC**：只能改 `services/production/start-platform.sh` 再执行，禁止手写 `docker run`
- **新成员入职（OIDC 预绑定）**：编辑 `services/production/prebind-oidc.mjs` 的 `MAPPING`（`[IdP用户名, sub(uid), user_key]`），`docker cp` 进容器执行后重建平台
- **客户端白名单**：维护 `state/<env>/proxy/access-keys.txt`（注意单文件 bind mount 的 inode 陷阱：原地追加或重建容器，替换文件容器不可见）
- **共享 Agent 写授权**：`POST /v3/meta/acl/grant`（asset `chat_memory-<team>-<agent>`，subject 为成员 user_id）
- **备份**：`python3 -I tools/cold_backup.py <state-dir> <backups/<dir>>`；恢复先在隔离目录 `--verify` 演练
- **用量对账**：Proxy 通道 `proxy-data/requests.jsonl/<date>.jsonl`；L1 抽取台账 `metadata/attempts.sqlite`（model_attempt_ledger）

## API 一览

**团队记忆 API**（`/memory/v1`，契约见 `config/S4-9-3-MEMORY-API-CONTRACT.json`）：

| 端点 | 说明 |
|---|---|
| `GET /memory/v1/scopes` | 团队作用域、角色、资产、成员数 |
| `POST /memory/v1/ingest` | 追加 L0 + 确定性/排队 L1（幂等） |
| `POST /memory/v1/recall` | 仅 PUBLISHED 检索 + 可选模型合成 |
| `POST /memory/v1/search` | 仅 PUBLISHED L0/L1 检索（分页） |
| `GET /memory/v1/assets` | 已批准的团队 chat_memory 资产 |

**Proxy（OpenAI 兼容）**：`/proxy/<client>/<space>/v1/{chat/completions,responses,models}`。

**SDK**：`modules/typescript-sdk`、`modules/python-sdk`（v3 严格隔离 API + Skill）。

## 故障排查

| 现象 | 处理 |
|---|---|
| `/api/v1/auth/methods` 缺 oidc | `start-platform.sh` 的 `--env-file platform.oidc.env` 丢失 |
| Proxy 401 | key 不在 `access-keys.txt` 白名单；改后需重建容器生效 |
| 403 `missing service_id` | URL 段名错误，确认 `/<client>/main/v1/...` |
| 首条消息未弹归属选择 | 确认客户端段名已注册；查会话日志 |
| OIDC 登录后未绑定 | 管理员执行预绑定流程 |
| nginx 改配置不生效 | 单文件 bind mount inode 陷阱，需重启 nginx 容器 |

## 安全与隐私设计要点

- Web 会话：Secure + HttpOnly + SameSite，无 localStorage 凭据；模型密钥仅服务端持有
- 密钥自举即生成、0600 权限、明文不入库不入日志；委托凭据短 TTL + 防重放
- 数据面：team/asset 谓词过滤贯穿检索；L1 发布前不进共享检索；个人记忆资产不暴露
- 审计：登录/写入/召回/拒绝全量记录；模型用量逐次台账，unknown 不冒充 0

## 上游与许可

平台核心模块基于 [TencentCloud/TencentDB-Agent-Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory)（MIT License）改造扩展，各模块 `LICENSE` 保留原始许可。感谢上游开源贡献。
