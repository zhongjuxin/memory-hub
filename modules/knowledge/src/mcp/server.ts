/**
 * MCP stdio server — exposes knowledge query tools to LLM agents.
 *
 * Runs as a separate process with stdio transport. When an agent calls a tool,
 * the server forwards the request to the Hono HTTP API via callApi().
 *
 * Usage:
 *   KNOWLEDGE_API_URL=http://localhost:8421 node dist/mcp/server.js
 *
 * The agent connects via stdio; the server translates tool calls to HTTP
 * requests against the knowledge service.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { MCP_TOOLS, type McpToolDef } from "./tools.js";
import { callApi, type HttpClientOptions } from "./http-client.js";
import { createLogger } from "../logger.js";

const log = createLogger("mcp-server", "stderr");

export function createMcpServer(httpOpts: HttpClientOptions): Server {
  // Freeze scalar configuration at construction: a stdio process is bound to
  // exactly one immutable (service, end-user) principal.
  const opts: HttpClientOptions = Object.freeze({
    baseUrl: String(httpOpts.baseUrl),
    token: httpOpts.token ? String(httpOpts.token) : undefined,
    serviceId: String(httpOpts.serviceId),
    userKey: String(httpOpts.userKey),
  });
  if (!opts.serviceId || !opts.userKey) throw new Error("MCP_PRINCIPAL_REQUIRED");
  const toolMap = new Map<string, McpToolDef>();
  for (const tool of MCP_TOOLS) {
    toolMap.set(tool.name, tool);
  }

  const server = new Server(
    { name: "knowledge-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  // List tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    };
  });

  // Call tool
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const tool = toolMap.get(name);
    if (!tool) {
      log.warn(`Unknown tool requested: "${name}"`);
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    const body = (args ?? {}) as Record<string, unknown>;
    try {
      const data = await callApi(opts, tool.endpoint, body);

      // A not-ready graph/index is a distinct state, not an empty successful
      // result. Preserve readiness/step for the agent to observe.
      if (data && typeof data === "object" && (data as { not_ready?: unknown }).not_ready === true) {
        const notReady = data as Record<string, unknown>;
        return {
          content: [{ type: "text", text: JSON.stringify(notReady) }],
          isError: false,
          structuredContent: notReady,
        };
      }

      // The code-graph query endpoints return {text, isError} — pass through directly
      if (data && typeof data === "object" && "text" in data && "isError" in data) {
        const result = data as { text: string; isError: boolean };
        return {
          content: [{ type: "text", text: result.text || "(empty result)" }],
          isError: result.isError,
        };
      }

      // Other endpoints return structured data — serialize as JSON
      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        isError: false,
      };
    } catch (err) {
      // Do not echo upstream messages: they may contain caller input.
      log.error(`tool ${name} failed`);
      return {
        content: [{ type: "text", text: "Error: MCP_TOOL_FAILED" }],
        isError: true,
      };
    }
  });

  return server;
}

// Start server when run directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const baseUrl = process.env.KNOWLEDGE_API_URL || "http://localhost:8421";
  const token = process.env.KNOWLEDGE_API_TOKEN;
  // One stdio process = one immutable (service, end-user) principal. Never
  // share a process across principals or accept identity from tool arguments.
  const serviceId = process.env.KNOWLEDGE_MCP_SERVICE_ID?.trim();
  const userKey = process.env.KNOWLEDGE_MCP_USER_KEY?.trim();
  if (!serviceId || !/^[A-Za-z0-9_-]+$/.test(serviceId) || !userKey) {
    log.error("KNOWLEDGE_MCP_SERVICE_ID and KNOWLEDGE_MCP_USER_KEY are required");
    process.exit(2);
  }

  log.info("MCP server starting");

  const server = createMcpServer({ baseUrl, token, serviceId, userKey });
  const transport = new StdioServerTransport();

  server.connect(transport).then(() => {
    log.info("MCP server connected via stdio");
  }).catch((err) => {
    log.error(`Failed to connect: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
