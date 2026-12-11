/**
 * stages/session-reset-pre-hook.ts — mem:session-reset 前置拦截 stage。
 *
 * 提取自 4 处近乎相同的 pre-hook 块 (blueprint §2.4 复制粘贴, ~40 行 × 4):
 *   - openai-chat runner: header-only 拒绝分支 + 主 reset 流程
 *   - anthropic runner:   同 openai-chat
 *   - codex runner:       只有主 reset 流程 (codex 无 header-only 支持)
 *   - workbuddy runner:   同 codex
 *
 * 语义:
 *   1. header-only agent (pi/hermes/openclaw) 或 dsh headless: 收到 mem:session-reset
 *      → 返回"不支持"文案 (客户端不认 fake tool_call, 弹 form 会挂)
 *   2. 其他 agent: 恢复旧 tuple → Core revoke CAS 确认 → 删除 binding、持久 reset
 *      → 原 pipeline 继续选择；不归档或重放旧 buffer
 *
 * caller 只需调用一次, 命中返 Response 直接返回, 未命中返 null 继续 pipeline。
 */

import type { Context } from "hono";
import type { ProxyConfig } from "../../types.js";
import { suppressCaptureForRequest, holdPriorBindingForRequest, setSessionStatus, type VerifiedSessionReset } from "../../capture-consent.js";

/** 支持的 protocol tag, 决定 mem 响应封装格式 */
export type SessionResetProtocol = "openai" | "anthropic" | "responses";

export interface SessionResetPreHookInput {
  c: Context;
  config: ProxyConfig;
  body: Record<string, unknown>;
  agentSource: string;
  sessionKey: string;
  spaceId: string;
  userId: string;
  isAuxiliary: boolean;
  dshHeadless: boolean;
  /** true = 允许 pre-hook 触发; anthropic 用 memoryTurn (requestKind=main && !legacyProxy),
   *  其他 protocol 用 !isAuxiliary && !dshHeadless。
   *  未提供时 stage 自己按 !isAuxiliary && !dshHeadless 计算。 */
  enabled?: boolean;
  isStream: boolean;
  protocol: SessionResetProtocol;
  /**
   * codex/wb 用: 从 body.input[] 里预抽出的 userText;
   * openai-chat / anthropic 传空字符串, stage 内走 parseMemCommand(body) 路径。
   */
  userText?: string;
  /** anthropic 传 body.thinking (buildMemResponse 需要) */
  thinking?: unknown;
  /**
   * workbuddy 老代码用 `codex:${sessionKey}` 作 compositeKey (agent-alias 兼容),
   * 其他 protocol 用 `${agentSource}:${sessionKey}`。默认后者, 传本参数覆盖。
   */
  compositeKeyOverride?: string;
  /** RAM closure made from this runner's verified original key, never config/persisted key. */
  resetConsent?: VerifiedSessionReset;
}

/**
 * 返回 Response = 拦截并直接下发 (不 continue pipeline);
 * 返回 null = 未命中或已确认撤销并持久 reset，caller 继续原 pipeline。
 */
export async function stageSessionResetPreHook(
  input: SessionResetPreHookInput,
): Promise<Response | null> {
  const { c, config, body, agentSource, sessionKey, spaceId, userId,
    isAuxiliary, dshHeadless, isStream, protocol, userText, thinking } = input;
  const gate = input.enabled ?? (!isAuxiliary && !dshHeadless);
  if (!gate) return null;

  // header-only agent + dsh headless: 走"不支持"分支 (openai-chat/anthropic only,
  // codex/wb 不会用 header-only 客户端故这一段无害地不触发)
  const { isHeaderOnlyAgent } = await import("../../session/preset.js");
  const noFormAgent = isHeaderOnlyAgent(agentSource) || dshHeadless;
  if (!isAuxiliary && isHeaderOnlyAgent(agentSource) && input.resetConsent) {
    const { parsePresetIdentity } = await import("../../session/preset.js");
    const headers = Object.fromEntries(c.req.raw.headers.entries());
    const preset = parsePresetIdentity(config.sessionInit, headers);
    if (preset?.teamId && preset.agentId) {
      const { getSessionStore } = await import("../../session/store.js");
      const store = getSessionStore();
      const compositeKey = `${agentSource}:${sessionKey}`;
      try {
        const prior = await input.resetConsent.recover(store, compositeKey, agentSource, sessionKey);
        const old = prior?.sessionInfo;
        if (old && (old.team_id !== preset.teamId || old.agent_id !== preset.agentId)) {
          // Headers request a new binding; they cannot authorize it. Revoke the
          // old tuple first, then let the normal session-init validate selectors.
          const result = await input.resetConsent.revoke(old);
          suppressCaptureForRequest();
          if (result.status === "revoked") {
            try {
              await store.getBindingRepo()?.deleteBinding(spaceId, sessionKey);
              await store.set(compositeKey, { status: "uninitialized", keyId: compositeKey,
                startedAt: Date.now(), attemptCount: 0, userId });
              setSessionStatus("x-tdai-session-rebind", "revoked");
            } catch { setSessionStatus("x-tdai-session-rebind", "local-persistence-unconfirmed"); }
          } else {
            holdPriorBindingForRequest();
            setSessionStatus("x-tdai-session-rebind", "revocation-unconfirmed-prior-binding-only");
          }
        }
      } catch {
        holdPriorBindingForRequest();
        setSessionStatus("x-tdai-session-rebind", "binding-unknown");
      }
    }
  }
  if (!isAuxiliary && noFormAgent) {
    const { isSessionResetCommand } = await import("../../mem-command/pre-intercept.js");
    if (isSessionResetCommand(body, agentSource)) {
      const { buildMemResponse } = await import("../../mem-command/response-builder.js");
      console.log(`[mem-command:pre] session-reset unsupported for agent=${agentSource} dshHeadless=${dshHeadless}`);
      const msg = isHeaderOnlyAgent(agentSource)
        ? `⚠️ mem:session-reset 不支持 ${agentSource} 客户端。\n\n`
          + `${agentSource} 通过 x-team-id / x-agent-id / x-task-id 请求头预选身份，没有交互式表单入口。\n`
          + `请在客户端配置中直接更改这些请求头来切换 Team / Agent / Task。`
        : "⚠️ mem:session-reset 不支持 dsh headless 模式。\n\n"
          + "dsh 客户端在 headless / no-preset 场景下不挂 ask_user_question tool，无法弹出资产选择表单。\n"
          + "请在带 ask_user_question preset 的 dsh 环境下使用。";
      return buildMemResponse(msg, {
        protocol,
        stream: isStream,
        requestId: `mem-reset-unsupported-${Date.now()}`,
        thinking: thinking as boolean | undefined,
      });
    }
  }

  // 主 reset 流程 (所有 4 protocol 共用)
  if (isAuxiliary || dshHeadless || isHeaderOnlyAgent(agentSource)) return null;

  const { isSessionResetCommand } = await import("../../mem-command/pre-intercept.js");
  if (!isSessionResetCommand(body, agentSource)) return null;

  // 识别命令 — codex/wb 用 parseCommandFromText(userText), 其他用 parseMemCommand(body)
  const { parseMemCommand, parseCommandFromText } = await import("../../mem-command/index.js");
  const memCmd = (protocol === "responses" && userText !== undefined)
    ? parseCommandFromText(userText)
    : parseMemCommand(body, agentSource);
  if (!memCmd) return null;

  const { getSessionStore } = await import("../../session/store.js");
  const store = getSessionStore();
  const compositeKey = input.compositeKeyOverride ?? `${agentSource}:${sessionKey}`;
  const blocked = async (reason: string): Promise<Response> => {
    const { buildMemResponse } = await import("../../mem-command/response-builder.js");
    const response = buildMemResponse("Session reset was not applied: revocation or local reset persistence is unconfirmed. No old buffer was archived. Inspect current consent status before retrying the explicit reset.", {
      protocol, stream: isStream, requestId: `mem-reset-blocked-${Date.now()}`,
      thinking: thinking as boolean | undefined,
    });
    response.headers.set("x-tdai-session-reset", "blocked");
    response.headers.set("x-tdai-session-reset-reason", reason);
    return response;
  };
  if (!input.resetConsent || !userId) return blocked("RESET_VERIFIED_ORIGINAL_KEY_REQUIRED");
  // Workbuddy deliberately shares the codex persistence namespace. No body
  // history recovery: the old tuple must come from the real scoped store/repo.
  const stateSource = input.compositeKeyOverride?.startsWith("codex:") ? "codex" : agentSource;
  let oldState;
  try { oldState = await input.resetConsent.recover(store, compositeKey, stateSource, sessionKey); }
  catch { return blocked("RESET_BINDING_RECOVERY_UNKNOWN"); }
  if (!oldState?.sessionInfo) return blocked("RESET_PRIOR_BINDING_UNKNOWN");
  const result = await input.resetConsent.revoke(oldState.sessionInfo);
  if (result.status !== "revoked") return blocked(result.reason);
  // Revocation is awaited and verified before any local mutation. Never start
  // the historical forceArchive hook: old unleased buffer bytes cannot replay.

  const resetEpoch = Date.now();
  const bindingRepo = store.getBindingRepo();
  try {
    if (bindingRepo) await bindingRepo.deleteBinding(spaceId, sessionKey);
    await store.set(compositeKey, {
      status: "uninitialized", keyId: sessionKey, startedAt: resetEpoch,
      attemptCount: 0, userId, resetEpoch, resetFlow: true,
    });
    const current = await input.resetConsent.recover(store, compositeKey, stateSource, sessionKey);
    if (current?.status !== "uninitialized" || current.resetEpoch !== resetEpoch)
      return blocked("RESET_LOCAL_PERSISTENCE_UNCONFIRMED");
  } catch { return blocked("RESET_LOCAL_PERSISTENCE_UNCONFIRMED"); }
  console.log(`[mem-command:pre] session-reset session=${sessionKey} → falling through to pop form`);

  setSessionStatus("x-tdai-session-reset", "revoked");
  setSessionStatus("x-tdai-session-reset-consent-version", String(result.version));

  return null; // 让 caller 继续 pipeline (走弹 form 逻辑)
}
