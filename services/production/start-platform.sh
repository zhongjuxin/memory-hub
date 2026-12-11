#!/bin/bash
# memory-hub 标准启动脚本（B9 + A4 Proxy，2026-11-17）
# 用途：唯一权威的容器重建入口。平台后续任何 RC 切换/重建都走本脚本，
# 避免"手动 docker run 参数漂移"导致 OIDC env 或挂载丢失。
#
# 变更记录：
# - 2026-11-17 早：F4 记录 unless-stopped/3GiB/2CPU 与实际容器 restart=no/无限制不一致，脚本按 F4 恢复；
# - 2026-11-17 晚：平台会话切 RC-20261117-04 重建容器，实际为 unless-stopped/16GiB/4CPU，
#   挂载全部切到 RC-20261117-04 + dist 覆盖 RC-20261117-03/web-dist，S4_* 环境变量被移除（用内置默认）。
#   本脚本按当前生产实际修订挂载与资源；S4_MODEL_BASE_URL 等 4 个变量予以保留
#   （此前生产长期显式设置，指向 new-api 网关，去掉有模型调用失败风险）。
# - 2026-11-17 晚+A4：集成 Proxy（A4 自动捕获）——通过 /proxy/run.sh 同时启动
#   Core(server.mjs) + inj(21252) + Proxy(8096) + mailbridge；映射 28096:8096；
#   挂载 /proxy 数据目录与 /secrets/*（upstream/access-keys/core-svc key）；
#   proxy.mjs 为 RC-20261117-04 含 A4 修复版。OIDC env 仍由 --env-file 注入，不得移除。
#
# 用法：bash start-platform.sh
# 布局约定（生产目录，可被环境变量覆盖）：
#   $BASE/releases/<REL_RC>/RC/<RC_NAME>   当前 RC 运行时与产物（容器挂载源）
#   $BASE/releases/<REL_F2>/work/…          node_modules 依赖树（只读挂载）
#   $BASE/state/<STATE_DIR>                 持久数据根（容器内 /data，含 secrets/proxy/logs）
#   $BASE/services/production/platform.oidc.env   OIDC 环境变量（不入库）
set -euo pipefail

BASE="$(cd "$(dirname "$0")/../.." && pwd)"
WS=$BASE/releases/"${S4_REL_RC:-f3-validation-20261107T071600Z}"
RC=$WS/RC/"${S4_RC_NAME:-RC-20261117-04}"
F2=$BASE/releases/"${S4_REL_F2:-f2-development-20261026T093500Z}"
IMAGE="${S4_IMAGE:-f2-sandbox-runtime:r38-v2}"
CONTAINER="${S4_CONTAINER_NAME:-memory-hub}"
ENV_FILE="${S4_ENV_FILE:-$BASE/services/production/platform.oidc.env}"
STATE_DIR=$BASE/state/"${S4_STATE_DIR:-production-20261112}"
PROXY_DATA=$STATE_DIR/proxy

docker rm -f "$CONTAINER" 2>/dev/null || true

docker run -d \
  --name "$CONTAINER" \
  --network api-transfer-station_api-network \
  --restart unless-stopped \
  --log-opt max-size=100m --log-opt max-file=3 \
  -m 16g --cpus 2 \
  -p 127.0.0.1:21357:21257 \
  -p 127.0.0.1:28096:8096 \
  -e S4_MODEL_BASE_URL=https://api.zhongjx.xyz/v1 \
  -e S4_MODEL_ID=deepseek-flash \
  -e S4_TEAM_NAME=团队记忆 \
  -e S4_DATA_ROOT=/data \
  --env-file "$ENV_FILE" \
  -v "$F2/work/modules/core/node_modules":/app/node_modules:ro \
  -v "$F2/work/modules/knowledge/node_modules":/app/knowledge/node_modules:ro \
  -v "$F2/work/modules/panel/node_modules":/app/panel/node_modules:ro \
  -v "$F2/work/modules/proxy/node_modules":/proxy/node_modules:ro \
  -v "$RC/runtime/knowledge":/app/knowledge:ro \
  -v "$RC/runtime/web":/app/web:ro \
  -v "$RC/runtime/panel":/app/panel:ro \
  -v "$RC/artifacts":/app/artifacts:ro \
  -v "$WS/RC/RC-20261117-03/web-dist":/app/web/dist:ro \
  -v "$STATE_DIR":/data \
  -v "$BASE/services/production/server.mjs":/server/server.mjs:ro \
  -v "$PROXY_DATA":/proxy \
  -v "$PROXY_DATA/core-svc.key":/secrets/core-svc.key:ro \
  -v "$PROXY_DATA/upstream.key":/secrets/upstream.key:ro \
  -v "$PROXY_DATA/access-keys.txt":/secrets/access-keys.txt:ro \
  --entrypoint /bin/sh \
  "$IMAGE" /proxy/run.sh

echo "$CONTAINER started (RC-20261117-04 + OIDC env + A4 Proxy via run.sh)"
