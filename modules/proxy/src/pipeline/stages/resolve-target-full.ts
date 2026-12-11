/**
 * stages/resolve-target-full.ts — 完整 cost-guard target 解析 stage。
 *
 * 提取自 openai-chat + anthropic runner ~35 行 相同的 target 解析块:
 *   1. per-agent effectiveApiKey (agents map 优先, 缺失走 upstream.apiKey)
 *   2. defaultUpstreamUrl (per-agent → protocol-specific fallback → upstream.url)
 *   3. forwardEndpoint (匹配 whitelist / 兜底)
 *   4. costGuardMode (markerOptIn=false → "full"; true → resolveCostGuardMode)
 *   5. resolveForwardTarget → 拿最终 ForwardTarget
 *
 * 与 stages/resolve-target.ts 区别: 老那个是 raw resolveForwardTarget wrapper
 * (只做一件事); 本 stage 是"完整装配"流水线, 包含所有相关的 upstream URL /
 * apiKey / endpoint 计算 (与 runner 内 inline 完全对齐)。
 */

import type { Context } from "hono";
import type { ProxyConfig } from "../../types.js";
import {
  resolveForwardTarget,
  type ForwardTarget,
} from "../../guard-adapter.js";
import { matchWhitelistEndpoint, hasCostGuardMarker, resolveCostGuardMode } from "../../routes/whitelist.js";
import { getCostGuardContext } from "../../guard/costguard-context.js";
import { CostGuardEquivalenceError, selectCostGuardModel } from "../../guard/costguard-equivalence.js";
import type { Resolution } from "../../instance-upstream-cache.js";
import { stageInstanceUpstreamOverride, type InstanceUpstreamOverrideResult } from "./instance-upstream-override.js";
import type { AuthStageResult } from "./auth.js";

export interface ResolveTargetFullInput {
  c: Context;
  config: ProxyConfig;
  protocol: "openai" | "anthropic";
  agentFromPath?: string;
  keyId: string;
  sessionKey: string;
  messages: unknown[];
  hasTools: boolean;
  body: Record<string, unknown>;
  modelId: string;
  headers: Record<string, string>;
  traceId: string;
  startTime: string;
  spaceId: string;
  /** Client's model before applyMainModel pinned it; omitted when nothing was pinned. */
  requestedModel?: string;
  /** The client named the pool service (`applyPoolService(...).routed`). */
  modelPool?: boolean;
  /** Used only by marked public equivalence; legacy override stays at its caller. */
  earlyConvResolution?: Resolution;
  /** Credential selected and accepted by the caller's existing stageAuth mode. */
  authenticated?: Pick<AuthStageResult, "apiKey" | "rejected">;
  /** Responses has no private router path; never introduce one. */
  publicEquivalenceOnly?: boolean;
}

export interface ResolveTargetFullResult {
  target: ForwardTarget;
  effectiveApiKey: string;
  forwardEndpoint: string;
  costGuardMode: string;
  /** agentUpstreamEntry — 保留供 caller 判断 case (a)/(b)/(c) */
  hasAgentEntry: boolean;
  publicEquivalence?: boolean;
  instanceOverride?: InstanceUpstreamOverrideResult;
}

export async function stageResolveTargetFull(
  input: ResolveTargetFullInput,
): Promise<ResolveTargetFullResult> {
  const { c, config, protocol, agentFromPath } = input;

  const agentUpstreamEntry = agentFromPath ? config.upstream.agents?.[agentFromPath] : undefined;
  const effectiveApiKey = agentUpstreamEntry
    ? (agentUpstreamEntry.apiKey ?? "")
    : config.upstream.apiKey;

  // defaultUpstreamUrl: openai 走 upstream.url; anthropic 有额外 anthropicUpstream fallback
  const defaultUpstreamUrl = protocol === "anthropic"
    ? (agentUpstreamEntry?.url || config.costGuard.anthropicUpstream?.url || config.upstream.url)
    : (agentUpstreamEntry?.url ?? config.upstream.url);

  // Whitelist endpoint: openai=/chat/completions, anthropic=/messages
  const forwardEndpoint = matchWhitelistEndpoint(c.req.path)?.upstreamEndpoint
    ?? (protocol === "anthropic" ? "/messages" : "/chat/completions");

  const costGuardMode = config.costGuard.markerOptIn ? resolveCostGuardMode(c.req.path) : "full";
  const context = getCostGuardContext();
  const publicEquivalence = Boolean(context?.marker && context.markerOptIn && !context.privateAvailable);
  if (context?.marker && context.markerOptIn && context.privateUnavailableCode) {
    throw new CostGuardEquivalenceError(context.privateUnavailableCode);
  }
  let modelId = input.modelId;
  let instanceOverride: InstanceUpstreamOverrideResult | undefined;
  if (publicEquivalence && context) {
    context.modelSelection = undefined;
    context.sessionKey = input.sessionKey;
    const equivalence = context.equivalence;
    if (!equivalence) {
      throw new CostGuardEquivalenceError(context.equivalenceConfigError ?? "costguard_equivalence_config_missing");
    }
    // Resolve explicit instance transport/model policy before pure model selection.
    // A same-upstream cheap substitution must not bypass custom URL/auth/credit.
    if (input.earlyConvResolution) {
      instanceOverride = stageInstanceUpstreamOverride({
        earlyConvResolution: input.earlyConvResolution,
        target: { url: "", routedFrom: "" }, forwardEndpoint,
        apiKey: input.authenticated?.rejected === false ? input.authenticated.apiKey : "",
        body: input.body, modelId, requestPath: c.req.path,
      });
      if (instanceOverride.applied) modelId = instanceOverride.newModelId;
    }
    const selection = selectCostGuardModel(
      equivalence, modelId, costGuardMode === "off" ? "full" : costGuardMode,
      config.budgetGuard.enabled ? config.budgetGuard.routing.allowedModels : [],
    );
    if (!selection.ok) throw new CostGuardEquivalenceError(selection.code);
    context.modelSelection = { requestedModel: selection.requestedModel, model: selection.model };
    modelId = selection.model;
    input.body.model = modelId;
  }
  const target: ForwardTarget = await resolveForwardTarget(config, {
    keyId: `${input.keyId}:${input.sessionKey}`,
    messages: input.messages,
    protocol,
    hasTools: input.hasTools,
    body: input.body,
    modelId,
    defaultUpstreamUrl,
    requestPath: forwardEndpoint,
    headers: input.headers,
    traceId: input.traceId,
    startTime: input.startTime,
    spaceId: input.spaceId,
    ...(input.requestedModel !== undefined ? { requestedModel: input.requestedModel } : {}),
    ...(input.modelPool ? { modelPool: true } : {}),
    // markerOptIn=false (default/prod): 每个请求都走 router (`/cost-guard` 路径 404)
    // markerOptIn=true (test): 只有带 marker 才启用 router; 裸路径 passthrough
    useGuard: publicEquivalence || input.publicEquivalenceOnly ? false
      : config.costGuard.markerOptIn ? hasCostGuardMarker(c.req.path) : true,
    agentName: agentFromPath,
    costGuardMode,
  });

  if (publicEquivalence && context?.modelSelection) {
    if (instanceOverride?.applied) target.url = instanceOverride.newTargetUrl;
    target.model = modelId;
    target.routedFrom = context.modelSelection.requestedModel !== modelId
      ? context.modelSelection.requestedModel : "";
    target.skipPrepare = true;
    const explicitAgentPassthrough = !instanceOverride?.applied
      && !!agentUpstreamEntry && effectiveApiKey === "";
    const explicitInstancePassthrough = instanceOverride?.applied
      && input.earlyConvResolution?.kind === "override"
      && input.earlyConvResolution.row.mode === "custom_passthrough";
    if ((explicitAgentPassthrough || explicitInstancePassthrough)
      && input.authenticated?.rejected === false && input.authenticated.apiKey) {
      // Reconstruct only the credential accepted by stageAuth, not raw headers.
      // Anthropic xapi-first and OpenAI bearer-only precedence stay authoritative.
      target.authHeaders = protocol === "anthropic"
        ? { "x-api-key": input.authenticated.apiKey }
        : { authorization: `Bearer ${input.authenticated.apiKey}` };
    }
    if (target.routedFrom) target.logMeta.routedFrom = target.routedFrom;
  }

  return {
    target,
    effectiveApiKey: instanceOverride?.applied ? instanceOverride.newEffectiveApiKey : effectiveApiKey,
    ...(publicEquivalence ? { publicEquivalence: true } : {}),
    ...(instanceOverride ? { instanceOverride } : {}),
    forwardEndpoint,
    costGuardMode,
    hasAgentEntry: !!agentUpstreamEntry,
  };
}
