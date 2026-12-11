/**
 * Service-to-service auth middleware (F2 contract).
 *
 *   - KNOWLEDGE_SERVICE_KEY empty -> 503 (never anonymous);
 *   - non-empty -> every /v3 endpoint requires `Authorization: Bearer <key>`,
 *     including read-only wiki/code-graph/tools queries.
 *
 * F2 closed the previous "anonymous read-only whitelist": a service_id header
 * alone is not authentication, and read endpoints can disclose team content.
 * Panel's HTTP client can carry its configured service token. Proxy's injected
 * Agent tools/list|call curl commands do NOT carry it and fail with 401; do not
 * repair that incompatibility by putting a service secret in model context.
 * This authenticates a service only, NOT an end user or their resource ACL.
 * /health, /docs and /openapi.json stay outside this /v3 middleware.
 */

import { timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { wrapError } from "../api-helpers.js";
import { createLogger } from "../logger.js";

const log = createLogger("auth");

export interface KnowledgeAuthConfig {
  serviceKey: string;
}

/**
 * Timing-safe 字符串比较。长度不同时也对自身做一次比较，
 * 避免通过响应时序泄露 key 长度。
 */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/** 纯函数：校验 Authorization header 是否为 `Bearer <serviceKey>`。 */
export function verifyBearer(authHeader: string | undefined, serviceKey: string): boolean {
  if (!authHeader) return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(authHeader);
  if (!m) return false;
  return safeEqual(m[1], serviceKey);
}

/**
 * Hono 中间件工厂。挂在 /v3 子 app 上（server.ts），不设路径白名单。
 * 保留 apiPrefix 参数以兼容现有调用签名。
 */
export function createServiceAuthMiddleware(
  cfg: KnowledgeAuthConfig,
  _apiPrefix: string,
): MiddlewareHandler {
  return async (c, next) => {
    // Missing service configuration is unavailable, never anonymous access.
    if (!cfg.serviceKey) return c.json(wrapError(503, "service authentication is not configured"), 503);

    const full = c.req.path;
    if (verifyBearer(c.req.header("authorization"), cfg.serviceKey)) return next();

    log.warn(`rejected unauthenticated request: ${c.req.method} ${full}`);
    return c.json(wrapError(401, "unauthorized: valid service key required"), 401);
  };
}
