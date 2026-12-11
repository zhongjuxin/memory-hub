# Memory Hub · 团队记忆中枢

> **本地优先的团队记忆中枢。** AI 客户端的日常协作对话自动沉淀为分层、可治理、团队共享的记忆：Proxy 以 OpenAI 兼容协议接入 ZCode / Codex / KimiCode / CodeBuddy 等客户端，对话成对落 L0、蒸馏为 L1 候选，治理发布后全团队可检索、可注入；身份走标准 OIDC，数据与密钥全部留在自己的服务器上。

![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.16-339933)
![Python](https://img.shields.io/badge/Python-%E2%89%A5%203.9-3776AB)
![Storage](https://img.shields.io/badge/storage-SQLite-003B57)
![License](https://img.shields.io/badge/license-MIT-green)
![Platform](https://img.shields.io/badge/platform-Linux%20%2F%20Docker-lightgrey)

---

## 1. 它解决什么问题

团队用 AI 客户端协作开发时，知识天然流失：会话结束记忆就散了，决策依据埋在聊天记录里，新成员反复问同样的问题，每个人的上下文各自为政。手动整理文档跟不上对话产生的速度，也没有"哪条知识可信、谁批准的、出自哪次对话"的台账。

本系统把三类工作分开，让人只留在必要的判断上：

| 角色 | 职责 |
| --- | --- |
| **人（成员）** | 选择对话归属（团队 / 助手）、检索团队记忆、守住隐私边界 |
| **人（管理员 / 审核人）** | 团队与成员治理、ACL 授权、发布审核、密钥与备份管理 |
| **memory-hub** | 对话捕获、L0/L1 记忆管道、检索与注入、身份与会话、审计与用量台账 |
| **外部依赖** | OIDC IdP（认证）、LLM 网关（蒸馏与合成的推理） |

一条对话在系统里的完整血缘：**对话（user + assistant 成对）→ L0 原始记录 → L1 蒸馏候选 → 治理发布（PUBLISHED）→ 团队检索 / 会话注入**，每一步归属 (team, agent, session) 并落在 SQLite 台账。

## 2. 核心设计

1. **单容器多进程，公网唯一入口是 nginx**。Core / Knowledge / Panel / Proxy / 注入 / mailbridge 全部在一个容器内相互走 `127.0.0.1`，容器端口只映射宿主机回环（21357 / 28096）；对外仅暴露 Panel（HTTPS 反代）与 Proxy 两条链路。
2. **记忆分层，状态即权限**。L0 原始对话成对落库即 PUBLISHED；L1 原子记忆先成候选，由治理开关决定人工审核或自动批准；检索与 recall 只读 PUBLISHED——未发布内容不进共享检索，私有 Agent 的内容不出本人边界。
3. **对话自动捕获，归属一次选定**。成员经 Proxy 正常对话即自动落 L0，按 (team, agent, session) 三元组建 consent；新会话首条消息通过客户端原生弹窗（AskUserQuestion）选择团队与助手，之后全程沿用，也可用 `x-team-id` / `x-agent-id` 头显式固定。
4. **密钥自举且永不落库**。服务密钥首启自动生成（0600 文件）；OIDC client secret 只存在于 env 文件（`.gitignore` 排除）；网页凭据走 HttpOnly 会话；user_key 仅经 Bearer 头用于 CLI / Proxy；明文不进日志与命令行参数。
5. **隔离靠服务端谓词，不靠请求自报**。请求中的 team / user / agent 只是"待授权目标"：服务端按 metadata 归属、成员状态与 ACL 校验，跨团队、私有资产、篡改字段一律拒绝（见 config 契约的 prohibited 列表）。
6. **治理与用量诚实可核**。模型调用逐次入账（Proxy requests.jsonl + attempts 台账）；用量未知不冒充 0；kill switch 一键停模型；`GOVERNANCE_AUTO_APPROVE` 可整体切回人工审核。

## 3. 架构

```mermaid
flowchart TB
    subgraph USERS["成员入口"]
        WEB["浏览器（Panel Web）"]
        AGENT["AI 客户端（ZCode / Codex / KimiCode / CodeBuddy …）"]
    end
    NGX["nginx（公网唯一入口：TLS 终结、限流、维护页兜底）"]
    subgraph HUB["memory-hub 容器（单容器多进程）"]
        PANEL["Panel · 21257 · HTTPS（控制台 + BFF + OIDC 回调）"]
        PROXY["Proxy · 8096（OpenAI 兼容网关：捕获 + 注入 + 转发）"]
        INJ["inj · 21252（会话注入编排）"]
        CORE["Core · 21251（记忆引擎：metadata / L0-L1 / 治理 / 审计）"]
        KNOW["Knowledge · 21253（Wiki / CodeGraph / Skill）"]
        MAIL["mailbridge · 9800（告警本地收件箱）"]
    end
    subgraph REF["宿主机参考实现（历史，当前未运行）"]
        MEM["memory-api · 20233"]
        ENR["enroll · 20234"]
        BFF["team-bff · 20237"]
    end
    subgraph EXT["外部依赖"]
        IDP["OIDC IdP"]
        LLM["LLM 网关（OpenAI 兼容）"]
    end
    DATA[("state/<env>/（SQLite 台账 · 密钥 · 代理数据 · 日志）")]
    WEB -->|"HTTPS /"| NGX
    AGENT -->|"/proxy/<client>/main/v1"| NGX
    NGX -->|"经宿主机回环 21357"| PANEL
    NGX -->|"经宿主机回环 28096"| PROXY
    PANEL --> CORE
    PANEL --> KNOW
    PROXY -->|"对话捕获 / 检索注入"| CORE
    PROXY -->|"模型调用"| LLM
    CORE --> DATA
    KNOW --> DATA
    MAIL --> DATA
    PANEL -. SSO .- IDP
    MEM -. 历史参考 .- CORE
    ENR -. 历史参考 .- CORE
    BFF -. 历史参考 .- CORE
```

部署形态：**一个容器 + 一个 nginx**。容器内六进程由镜像内编排脚本拉起（见 §9 诚实口径）；宿主机回环端口 21357（Panel）/ 28096（Proxy）供 nginx 反代与本机调试。容器内端口默认值：Core 21251、Knowledge 21253、Panel 21257（HTTPS）、注入 21252、Proxy 8096、mailbridge 9800；其中 Core / Knowledge / Panel 可经 `S4_CORE_PORT` 等环境变量覆盖，其余为镜像内编排固定值。`services/` 下的 Python 服务是早期直连方案的历史参考实现，当前部署不运行（图中虚线）。

## 4. 快速开始

环境要求：Linux + Docker；Node.js ≥ 22.16（构建 core；knowledge / panel 需 ≥ 22）；Python ≥ 3.9（工具脚本，纯标准库）；nginx（公网入口与 TLS）；OIDC IdP（推荐 Authentik / Keycloak）；OpenAI 兼容 LLM 网关。

```bash
git clone https://github.com/zhongjuxin/memory-hub.git
cd memory-hub

# 1) 配置（两份文件均 0600，不入库）
cp config/platform.oidc.env.example services/production/platform.oidc.env   # 填 IdP 九项
cp config/memory-model.env.example config/memory-model.env                  # 填模型网关密钥

# 2) 构建各模块（自带 package.json 脚本；core 需另产 gateway 产物）
cd modules/core  && npm install && npm run build:release && npm run build:gateway && npm test
cd ../knowledge  && npm install && npm run build
cd ../panel      && npm install && npm run build
cd web           && npm install && npm run build
```

3）**运行时布局**（`services/production/start-platform.sh` 头部注释定义的约定，均可用环境变量覆盖）：

| 容器挂载点 | 布局来源 | 内容 |
| --- | --- | --- |
| `/app/artifacts` | `releases/<rel>/RC/<rc>/artifacts` | core 产物（gateway.mjs） |
| `/app/knowledge`、`/app/panel` | `RC/runtime/{knowledge,panel}` | 模块产物（含 `dist/`） |
| `/app/web`、`/app/web/dist` | `RC/runtime/web` + 单独 web-dist | 前端资源与构建产物 |
| `/app/*/node_modules` | `releases/<rel>/work/modules/*` | 各模块依赖树（`npm install` 产物） |
| `/data` | `state/<env>` | SQLite、密钥、代理数据、日志 |
| `/proxy`、`/secrets/*` | `state/<env>/proxy` | Proxy 数据与三个密钥文件 |
| `/server/server.mjs` | `services/production/server.mjs` | 容器组装入口（只读挂载） |

4）**首启必需的预置文件**（其余服务密钥由首启自举生成）：

```text
state/<env>/secrets/model.key           # 模型网关密钥
state/<env>/tls/panel.key / panel.crt   # Panel HTTPS 证书
state/<env>/proxy/core-svc.key / upstream.key / access-keys.txt
```

5）**启动与验证**：

```bash
bash services/production/start-platform.sh
curl -sk https://127.0.0.1:21357/api/v1/auth/methods   # 期望返回 user_key + oidc
```

> 完整公网链路还需 nginx 配置（`/` → 21357，`/proxy/` → 28096）与域名 TLS 证书；容器镜像说明见 §9 诚实口径。

## 5. 命令速查

| 命令 | 作用 |
| --- | --- |
| `bash services/production/start-platform.sh` | 平台容器唯一重建入口（**禁止手写 docker run**） |
| `curl -sk https://127.0.0.1:21357/api/v1/auth/methods` | 重建后验证登录方式完整 |
| `docker cp services/production/prebind-oidc.mjs memory-hub:/tmp/` + `docker exec memory-hub node /tmp/prebind-oidc.mjs` | OIDC 账号预绑定（先改 MAPPING；执行后必须重建容器） |
| `python3 -I tools/cold_backup.py <state-dir> <backup-dir>` | 冷备份（恢复先在隔离目录 `--verify` 演练） |
| `python3 tools/load_runner.py` | 负载压测 |
| `node tools/b4-ts-sdk-test.mjs` / `python3 tools/b4-python-sdk-test.py` | 双语言 SDK 冒烟 |
| `cd modules/core && npm run build:gateway` | 重新生成 gateway 产物 |
| `scripts/start-enroll.sh` 等 | 历史参考服务启停（当前部署不运行） |

## 6. 使用：网页与客户端接入

**网页（成员）**：浏览器打开平台入口，OpenID Connect 登录（推荐）或 user_key；「团队」查看 / 切换团队，「Agents」区分共享与私有助手，「记忆」页关键词检索。对话自动蒸馏 L1 候选，发布后全团队可检索。隐私边界：私有 Agent 仅本人可见，共享 Agent / Wiki / 已发布 Skill 团队可见，跨团队不可见。

**客户端（成员，经 Proxy）**：只需配置两项，零自定义 header：

```text
baseURL: https://<host>/proxy/<client>/main/v1
API key: sky-mem-<你的标识>（Authorization: Bearer 头）
```

| 客户端段 | 协议 | 说明 |
| --- | --- | --- |
| `zcode` / `kimicode` / `codebuddy` | OpenAI chat | 已实测（对话 + L0 落库） |
| `codex` / `workbuddy` | OpenAI Responses | Codex 系走 `/responses`，会话标识用 `session-id` 头 |
| `claude-code` / `hermes` / `openclaw` | Anthropic | 原生 messages 协议暂不落 L0（见 §9） |
| `dsh` / `opencode` / `pi` | OpenAI chat | 通用兼容段 |

```bash
curl -s https://<host>/proxy/zcode/main/v1/chat/completions \
  -H 'content-type: application/json' \
  -H 'Authorization: Bearer <你的 user_key>' \
  -d '{"model":"<model>","messages":[{"role":"user","content":"..."}]}'
```

新会话首条消息返回一次 AskUserQuestion 工具调用（客户端原生弹窗）：属于多团队先选团队再选助手，绑定后本会话不再询问；分支 = 新会话，重新弹一次属预期。需要固定归属时可加 `x-team-id` / `x-agent-id` / `x-session-id` 头显式指定。

## 7. 管理员运维

| 事项 | 做法 |
| --- | --- |
| 重建 / 切 RC | 只改 `start-platform.sh` 再执行；重建会短暂中断服务（nginx 维护页 503 兜底），完成后必须 curl 验证 |
| 新成员 OIDC 预绑定 | 编辑 `services/production/prebind-oidc.mjs` 的 MAPPING（`[IdP用户名, sub(uid), user_key]`）→ docker cp + docker exec → 重建容器 |
| 客户端白名单 | `state/<env>/proxy/access-keys.txt`（每行一个 key）；**inode 陷阱**：单文件只读挂载，替换式修改容器不可见，须原地追加或重建 |
| 共享 Agent 写授权 | `POST /v3/meta/acl/grant`（asset 为 `chat_memory-<team>-<agent>`，subject 为成员） |
| 备份 / 恢复 | `tools/cold_backup.py`；恢复先在隔离目录 `--verify`，再核对 L0/L1、成员与授权一致性 |
| 用量对账 | `state/<env>/proxy-data/requests.jsonl/<date>.jsonl` + `metadata/attempts.sqlite` 台账，同 operation_id 不重复计费 |

**故障排查**：

| 现象 | 处理 |
| --- | --- |
| `/api/v1/auth/methods` 缺 oidc | `start-platform.sh` 的 `--env-file platform.oidc.env` 丢失 |
| Proxy 401 | key 不在 `access-keys.txt` 白名单；改后需重建容器 |
| 403 `missing service_id` | URL 段名错误，确认 `/<client>/main/v1/...` |
| 首条消息未弹归属选择 | 确认段名已注册；附会话日志反馈管理员 |
| nginx 改配置不生效 | 单文件 bind mount 的 inode 陷阱，需重启 nginx 容器 |

## 8. 安全与授权边界

系统的安全属性不依赖口头约定，而是写在代码与配置的门禁里：

- **公网唯一入口是 nginx**：容器端口只绑宿主机回环，Panel 对外仅经反代可见。
- **网页会话 HttpOnly + CSRF + SameSite**：user_key 不进 localStorage / JS；网页可整体关闭 user_key 登录（`PANEL_AUTH_USER_KEY_ENABLED=false`，CLI / Proxy 不受影响）。
- **密钥自举 0600、永不入库**：`secrets/`、`proxy/`、env 文件被 `.gitignore` 根锚定拦截；明文不进日志、不进命令行参数。
- **服务间认证独立**：Core / Knowledge / Panel 各持服务密钥；admin key 仅服务端持有。
- **委托短时效**：HMAC 委托 TTL 300 秒、jti 防重放、成员撤销即失效；浏览器不接收共享凭据。
- **数据面谓词隔离**：检索 published-only；跨团队访问、私有资产、物理删除在契约中列为 prohibited。
- **限流与用量诚实**：认证失败 5 次 / 10 分钟、ingest 60 / 分、recall 30 / 分、search 120 / 分（契约值）；用量逐次台账，unknown 不充 0；kill switch 一键停模型。

## 9. 部署状态与诚实口径

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 单容器平台（Core / Panel / Proxy / Knowledge） | ✅ 生产运行 | RC-20261117-04，已在小团队生产环境试运行 |
| OIDC SSO + 账号预绑定 | ✅ | Authentik 实测 |
| 多客户端对话自动捕获 | ✅ | zcode / kimicode / codebuddy 段实测（对话 + L0 落库） |
| L1 蒸馏 + 治理 | ✅ | 当前 `GOVERNANCE_AUTO_APPROVE=true`（日常候选自动批准）；人工审核为引擎能力，开关可切回 |
| 词法检索（BM25 / FTS） | ✅ | 向量嵌入为引擎配置项，**默认关闭**（`embedding.enabled=false`） |
| Wiki / CodeGraph / Skill | 🔶 | 模块在库；生产 Skill 派发暂停、提取关闭（日志洪水根因修复） |
| L2 / L3 记忆层 | 🔶 | 引擎为四层管道设计；本部署仅启用 L0 / L1 |
| 容器镜像 | ⚠️ | 运行镜像 `f2-sandbox-runtime` 及其内 `/proxy/run.sh` 编排为内部构建，不在库内；自建镜像需自行编排（`server.mjs` 为 Core / Panel / Knowledge 组装入口，Proxy 见其 package.json） |
| `services/` Python 边车 | 📦 历史参考 | `/memory/v1` 契约参考实现 + 验收测试；当前部署不运行 |
| anthropic 原生 `/v1/messages` 捕获 | ⛔ | 未接；经 chat/completions 不受影响 |
| mailbridge 真实发信 | ⛔ | local_sink 本地收件（SQLite outbox），SMTP 未接 |

**诚实口径**：小团队试运行 ≠ 全面验收；引擎能力与本部署默认配置在上表分列，本文不把能力当现状描述；发布物为源码与配置，完整一键部署依赖内部运行时镜像。

## 10. 项目结构与命名约定

```text
modules/core/            记忆引擎：四层管道设计、网关、metadata、调度与治理
modules/knowledge/       知识服务：Wiki / CodeGraph / Skill / 来源凭据
modules/panel/           管控面板（src 后端 + web 前端源码）
modules/proxy/           OpenAI 兼容网关：自动捕获、注入、JSONL 审计
modules/typescript-sdk/  TS SDK（v3 严格隔离 API + Skill）
modules/python-sdk/      Python SDK（含独立 README）
modules/legacy-adapter/  旧协议适配参考
services/production/     容器组装入口 server.mjs + start-platform.sh + OIDC 预绑定
services/s4-9-*.py       团队记忆 API / 注册 / BFF（历史参考实现 + 验收测试）
web-enroll/              注册页静态资源（历史配套）
config/                  生产契约 + 配置模板
scripts/                 历史参考服务启停脚本
tools/                   冷备份、负载压测、SDK 冒烟、合成仓库工具
ops/                     mailbridge（告警本地收件箱）
```

**命名约定**：脚本与契约沿用的 `s4-9-*` 编号、`S4_*` 环境变量前缀是项目内部阶段代号的历史延续，语义见各文件；对外名称（仓库、容器、文档）统一为 **memory-hub**。

## 11. 配置与契约地图

| 文件 | 内容 |
| --- | --- |
| [S4-9-PRODUCTION-CONTRACT.json](config/S4-9-PRODUCTION-CONTRACT.json) | 团队 / 资产 / 端口 / 模型路由契约 |
| [S4-9-3-MEMORY-API-CONTRACT.json](config/S4-9-3-MEMORY-API-CONTRACT.json) | `/memory/v1` 端点、权限、委托、限流契约 |
| [S4-9-6A-CHAT-ADAPTER-CONTRACT.json](config/S4-9-6A-CHAT-ADAPTER-CONTRACT.json) | chat 适配契约 |
| [S4-9-PRODUCTION-FREEZE.md](config/S4-9-PRODUCTION-FREEZE.md) | 契约冻结说明 |
| [platform.oidc.env.example](config/platform.oidc.env.example) / [memory-model.env.example](config/memory-model.env.example) | 配置模板 |
| [modules/python-sdk/README.md](modules/python-sdk/README.md) | Python SDK 用法 |
| 上游 | [TencentCloud/TencentDB-Agent-Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory)（MIT） |

## 12. License

[MIT](LICENSE) © 2026 zhongjuxin —— 上游衍生与各模块许可说明见 [NOTICE](NOTICE)。
