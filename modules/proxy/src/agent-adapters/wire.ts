/** Bounded wire profiles, not a claim about every release of an external CLI.
 * Authorization/consent are supplied by the authenticated gateway, never inferred
 * from a prompt, agent name, request header, model output or tool result.
 */
import { createHash } from "node:crypto";
import type { AgentKind } from "./types.js";
export type AgentWireProtocol = "anthropic" | "openai-chat" | "openai-responses";
export interface AgentWireProfile {
  readonly agentKind: AgentKind;
  readonly protocol: AgentWireProtocol;
  readonly version: string;
  readonly path: string;
  readonly sessionMode: "header-only" | "interactive";
  readonly supports: readonly string[];
}
const protocols: Record<string, AgentWireProtocol> = {
  "claude-code": "anthropic", hermes: "anthropic", openclaw: "anthropic",
  codebuddy: "openai-chat", dsh: "openai-chat", opencode: "openai-chat", pi: "openai-chat",
  codex: "openai-responses", workbuddy: "openai-responses",
};
export function resolveAgentWireProfile(agent: string, version?: string): AgentWireProfile {
  if (!Object.hasOwn(protocols, agent)) throw new Error("unsupported_agent_wire");
  const protocol = protocols[agent];
  const supported = protocol === "anthropic" ? "2023-06-01" : "v1";
  if (version !== undefined && version !== supported) throw new Error("unsupported_agent_wire_version");
  return Object.freeze({ agentKind: agent as AgentKind, protocol, version: supported,
    path: protocol === "anthropic" ? "/v1/messages" : protocol === "openai-chat" ? "/v1/chat/completions" : "/v1/responses",
    sessionMode: ["hermes", "openclaw", "pi"].includes(agent) ? "header-only" : "interactive",
    supports: Object.freeze(["text", "stream", "tools", "upstream-errors", "abort"]),
  });
}
function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid_wire_object");
  return v as Record<string, unknown>;
}
export function validateAgentWire(agent: string, body: Record<string, unknown>, path?: string, headers: Record<string, string> = {}): AgentWireProfile {
  const h = new Headers(headers);
  if (h.has("anthropic-version") && h.has("x-agent-wire-version") && h.get("anthropic-version") !== h.get("x-agent-wire-version")) throw new Error("conflicting_wire_version");
  const version = h.get("anthropic-version") ?? h.get("x-agent-wire-version") ?? undefined;
  const profile = resolveAgentWireProfile(agent, version);
  if (path && path !== profile.path && !path.endsWith(profile.path)) throw new Error("unsupported_agent_wire_path");
  if (h.has("anthropic-beta")) throw new Error("unsupported_agent_wire_beta");
  if (typeof body.model !== "string" || !body.model.trim()) throw new Error("wire_model_required");
  if (body.stream !== undefined && typeof body.stream !== "boolean") throw new Error("invalid_wire_stream");
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw new Error("invalid_wire_tools");
  const input = body[profile.protocol === "openai-responses" ? "input" : "messages"];
  if (profile.protocol === "openai-responses" && typeof input === "string") return profile;
  if (!Array.isArray(input) || !input.length) throw new Error("wire_input_required");
  for (const item of input) {
    const m = object(item);
    if (profile.protocol === "openai-responses" && ["function_call", "function_call_output"].includes(String(m.type))) {
      if (typeof m.call_id !== "string") throw new Error("invalid_wire_tool_call");
      continue;
    }
    const roles = profile.protocol === "anthropic" ? ["user", "assistant"] : ["system", "developer", "user", "assistant", "tool"];
    if (!roles.includes(String(m.role))) throw new Error("invalid_wire_role");
    if (m.content !== null && m.content !== undefined && typeof m.content !== "string" && !Array.isArray(m.content)) throw new Error("invalid_wire_content");
    if (Array.isArray(m.content)) for (const block of m.content) {
      const b = object(block);
      const types = profile.protocol === "anthropic" ? ["text", "image", "tool_use", "tool_result", "thinking", "redacted_thinking"]
        : ["text", "image_url", "input_text", "input_image", "output_text", "refusal"];
      if (!types.includes(String(b.type))) throw new Error("unsupported_wire_content_block");
      if (["text", "input_text", "output_text"].includes(String(b.type)) && typeof b.text !== "string") throw new Error("invalid_wire_text");
    }
  }
  if (profile.protocol === "anthropic" && (!Number.isSafeInteger(body.max_tokens) || Number(body.max_tokens) <= 0)) throw new Error("wire_max_tokens_required");
  return profile;
}
export interface WireSecurityContext {
  /** Authenticated principal resolved by gateway, NOT client assertions. */
  principalId: string;
  workspaceId: string;
  sessionId: string;
  authenticated: boolean;
  /** Resolved ACL memberships from trusted identity service. */
  authorizedTeamIds: readonly string[];
  readScope: { kind: "personal" } | { kind: "team"; teamId: string };
  writeScope: { kind: "personal" } | { kind: "team"; teamId: string };
  /** Explicit resolved consent; deny/unknown always disables memory effects. */
  consent: "granted" | "denied" | "unknown";
}
export interface WireTarget {
  baseUrl: string;
  /** Credential explicit from caller; never read process.env. */
  apiKey: string;
  /** Test-only cleartext loopback allowance, not arbitrary remote HTTP. */
  allowLoopbackHttp?: boolean;
}
export interface PreparedAgentWire {
  profile: AgentWireProfile;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  memory: { enabled: boolean; readScope: WireSecurityContext["readScope"]; writeScope: WireSecurityContext["writeScope"] };
}
/** Instance is scoped to gateway lifecycle. Session reset is explicit and cannot
 * change identity/ACL scope without a fresh authorized session. */
export class AgentWireAdapter {
  readonly profile: AgentWireProfile;
  private readonly sessions = new Map<string, string>();
  private readonly generations = new Map<string, number>();
  private readonly preparedRequests = new WeakMap<PreparedAgentWire, { request: PreparedAgentWire; context: WireSecurityContext; generation: number }>();
  constructor(agent: string, version?: string) { this.profile = resolveAgentWireProfile(agent, version); }
  closeSession(sessionId: string, principalId: string, workspaceId: string): void {
    const key = JSON.stringify([workspaceId, principalId, sessionId]);
    this.sessions.delete(key);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
  }
  prepare(body: Record<string, unknown>, context: WireSecurityContext, target: WireTarget, clientHeaders: Record<string, string> = {}): PreparedAgentWire {
    const profile = validateAgentWire(this.profile.agentKind, body, this.profile.path, clientHeaders);
    if (profile.version !== this.profile.version) throw new Error("unsupported_agent_wire_version");
    for (const value of [context.principalId, context.workspaceId, context.sessionId]) if (!value || /[\r\n\0]/.test(value)) throw new Error("wire_identity_required");
    if (!context.authenticated) throw new Error("wire_authentication_required");
    for (const scope of [context.readScope, context.writeScope]) {
      if (scope.kind !== "personal" && (scope.kind !== "team" || !context.authorizedTeamIds.includes(scope.teamId))) throw new Error("wire_scope_forbidden");
    }
    const key = JSON.stringify([context.workspaceId, context.principalId, context.sessionId]);
    const binding = createHash("sha256").update(JSON.stringify([context.readScope, context.writeScope, context.consent])).digest("hex");
    if (this.sessions.has(key) && this.sessions.get(key) !== binding) throw new Error("wire_session_scope_changed");
    if (!["granted", "denied", "unknown"].includes(context.consent)) throw new Error("invalid_wire_consent");
    const url = new URL(target.baseUrl);
    if (url.username || url.password || url.search || url.hash) throw new Error("unsafe_wire_target");
    if (url.protocol !== "https:" && !(target.allowLoopbackHttp && url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) throw new Error("unsafe_wire_target");
    if (!target.apiKey || /[\r\n\0]/.test(target.apiKey)) throw new Error("wire_key_required");
    const base = url.pathname.replace(/\/$/, "").replace(/\/v1$/, "");
    url.pathname = base + profile.path;
    // Allowlist outgoing headers. Client auth, identity, consent and sessions are
    // NEVER leaked to arbitrary upstreams or used as authorization evidence.
    const headers: Record<string, string> = { "content-type": "application/json", accept: body.stream ? "text/event-stream" : "application/json" };
    if (profile.protocol === "anthropic") { headers["x-api-key"] = target.apiKey; headers["anthropic-version"] = profile.version; }
    else headers.authorization = `Bearer ${target.apiKey}`;
    this.sessions.set(key, binding);
    const prepared = { profile, url: url.toString(), headers, body: structuredClone(body), memory: {
      enabled: context.consent === "granted", readScope: structuredClone(context.readScope), writeScope: structuredClone(context.writeScope),
    } };
    this.preparedRequests.set(prepared, { request: structuredClone(prepared), context: structuredClone(context), generation: this.generations.get(key) ?? 0 });
    return prepared;
  }
  /** Raw response is intentional: preserve SSE/tool deltas/status/errors and
   * cancellation. Never retry, translate errors into success, or invent usage. */
  async forward(prepared: PreparedAgentWire, signal?: AbortSignal): Promise<Response> {
    const owned = this.preparedRequests.get(prepared);
    if (!owned) throw new Error("wire_unowned_request");
    const { context, request } = owned;
    const key = JSON.stringify([context.workspaceId, context.principalId, context.sessionId]);
    const binding = createHash("sha256").update(JSON.stringify([context.readScope, context.writeScope, context.consent])).digest("hex");
    if (this.sessions.get(key) !== binding || (this.generations.get(key) ?? 0) !== owned.generation) throw new Error("wire_session_closed");
    this.preparedRequests.delete(prepared);
    return fetch(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(request.body), signal, redirect: "error" });
  }
}
export function createAgentWireAdapter(agent: string, version?: string): AgentWireAdapter { return new AgentWireAdapter(agent, version); }
