/** OpenClaw supports the bounded Anthropic 2023-06-01 wire profile only. */
import { defaultAdapter } from "./default.js";
import { validateAgentWire, resolveAgentWireProfile } from "./wire.js";
import type { AgentAdapter } from "./types.js";
export const openclawAdapter: AgentAdapter = {
  agentKind: "openclaw",
  wireProfile: resolveAgentWireProfile("openclaw"),
  validateWire(body, path, headers) { return validateAgentWire("openclaw", body, path, headers); },
  classifyRequest(body, path, headers) {
    validateAgentWire("openclaw", body, path, headers);
    return "main";
  },
  extractUserText(content) { return defaultAdapter.extractUserText(content); },
};
