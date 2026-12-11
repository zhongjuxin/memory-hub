/** Passive Skill collection. Only the current original user input and current
 * assistant answer are eligible; never recover old client-store history. */
import type { ProxyConfig } from "../types.js";
import type { AssetCapabilityFlags } from "../injection/types.js";
import { captureLeaseForRequest } from "../capture-consent.js";
import { countToolCalls, isFinalAnswer, normalizeConversation } from "./normalize-conversation.js";

export interface TriggerInput {
  config: ProxyConfig;
  sessionKey: string;
  agentSource: string;
  sessionInfo: Record<string, unknown> | null | undefined;
  inputMessages: unknown[] | undefined;
  assistantMessage: Record<string, unknown> | null | undefined;
  protocol: "anthropic" | "openai" | "responses";
  assetCapabilities?: AssetCapabilityFlags;
  toolCallCountOverride?: number;
}

export async function triggerSkillExtractIfReady(input: TriggerInput): Promise<void> {
  try {
    if (input.assetCapabilities?.skill === false || !input.sessionInfo || !input.sessionKey) return;
    const lease = captureLeaseForRequest();
    if (!lease || !isFinalAnswer(input.assistantMessage, input.toolCallCountOverride)) return;
    const session = input.sessionInfo;
    if (session.team_id !== lease.tuple.team_id || session.agent_id !== lease.tuple.agent_id || session.session_id !== lease.tuple.session_id) return;
    const cfg = input.config.coreSkill;
    if (!cfg?.endpoint || !cfg.serviceToken) return;
    const currentUser = lease.currentUser();
    if (!currentUser) return;
    // Normalize ONLY the actual current reply, then project text roles. Do not
    // normalize inputMessages: it may contain injected/personal past history.
    const assistant = normalizeConversation([], input.protocol, input.assistantMessage ?? null, input.agentSource)
      .filter(m => m.role === "assistant").map(m => ({ role: "assistant" as const, content: m.content }));
    if (!assistant.length) return;
    await lease.dispatch("skill", () => ({
      session_id: lease.tuple.session_id, space_id: session.space_id,
      user_id: session.user_id, team_id: lease.tuple.team_id, agent_id: lease.tuple.agent_id,
      task_id: session.task_id,
      messages: [{ role: "user", content: currentUser }, ...assistant],
    }), async body => {
      const headers = await lease.headers("skill");
      if (!headers) throw new Error("CAPTURE_REVOKED");
      const response = await fetch(cfg.endpoint.replace(/\/$/, "") + "/v3/skill/conversation/add", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.serviceToken}`,
          "x-tdai-service-id": String(session.space_id), "x-tdai-user-id": String(session.user_id),
          "x-tdai-team-id": lease.tuple.team_id, "x-tdai-session-id": lease.tuple.session_id,
          "x-tdai-capture-mode": "passive-team-capture", ...headers },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("SKILL_CAPTURE_UNCONFIRMED");
      const envelope = await response.json() as { code?: number };
      if (envelope.code !== 0) throw new Error("SKILL_CAPTURE_UNCONFIRMED");
    });
  } catch { /* Capture failure never affects ordinary model chat or retries it. */ }
}
export { countToolCalls };
