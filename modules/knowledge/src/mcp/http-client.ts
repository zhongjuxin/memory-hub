/**
 * HTTP client — forwards MCP tool calls to the Hono knowledge API.
 *
 * Each MCP tool maps to a POST endpoint on the knowledge service.
 * One client instance is bound to exactly one (service, end-user) principal:
 * the knowledge API requires both selectors and verifies the end-user key
 * against Core; a service token alone is not a user identity.
 */

import { createLogger } from "../logger.js";

const log = createLogger("mcp-http", "stderr");

export interface HttpClientOptions {
  baseUrl: string;
  /** Service credential used only for the transport/service boundary. */
  token?: string;
  /** x-tdai-service-id selector. Required: ACL rejects requests without it. */
  serviceId: string;
  /** End-user key for Core auth/verify and asset ACL. Required. */
  userKey: string;
}

export interface ApiResponse {
  code: number;
  message: string;
  data: unknown;
}

/**
 * Call a knowledge API endpoint.
 * @param endpoint Path without /v3 prefix (e.g. "/wiki/search", "/code-graph/search")
 * @param body Request body
 * @returns The ApiResponseEnvelope data field on success, or throws on error.
 */
export async function callApi(
  opts: HttpClientOptions,
  endpoint: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  if (!opts.serviceId || !/^[A-Za-z0-9_-]+$/.test(opts.serviceId)) {
    throw new Error("MCP_SERVICE_ID_REQUIRED");
  }
  if (!opts.userKey || opts.userKey.length < 8) {
    throw new Error("MCP_END_USER_KEY_REQUIRED");
  }
  const url = `${opts.baseUrl.replace(/\/$/, "")}/v3${endpoint}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-tdai-service-id": opts.serviceId,
    "x-tdai-user-key": opts.userKey,
  };
  if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;

  // Never log the URL with query/credentials or the raw body.
  log.debug(`POST ${endpoint}`);

  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      // Never follow a redirect with the bound identity headers.
      redirect: "error",
    });
  } catch (err) {
    log.error(`fetch failed for ${endpoint}`);
    throw err;
  }

  let json: ApiResponse;
  try {
    json = (await resp.json()) as ApiResponse;
  } catch {
    log.error(`JSON parse failed for ${endpoint} (status=${resp.status})`);
    throw new Error(`API error: ${resp.status} (invalid JSON)`);
  }

  if (resp.status >= 400 || json.code !== 0) {
    // Stable code only: the upstream message may echo caller input.
    log.warn(`API error on ${endpoint}: status=${resp.status} code=${json.code}`);
    throw new Error(`API_ERROR_${resp.status}`);
  }

  return json.data;
}
