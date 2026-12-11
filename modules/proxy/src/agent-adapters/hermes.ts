/** Hermes supports the bounded Anthropic 2023-06-01 wire profile only.
 * This is not an assertion of compatibility with every external Hermes release.
 */
import { defaultAdapter } from "./default.js";
import { validateAgentWire, resolveAgentWireProfile } from "./wire.js";
import type { AgentAdapter } from "./types.js";
export const hermesAdapter: AgentAdapter = {
  agentKind: "hermes",
  wireProfile: resolveAgentWireProfile("hermes"),
  validateWire(body, path, headers) { return validateAgentWire("hermes", body, path, headers); },
  classifyRequest(body, path, headers) {
    validateAgentWire("hermes", body, path, headers);
    return "main";
  },
  extractUserText(content) { return defaultAdapter.extractUserText(content); },
};
