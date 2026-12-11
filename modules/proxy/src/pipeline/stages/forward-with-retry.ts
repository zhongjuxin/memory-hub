import { combineForwardSignal, isClientAbortError, throwIfClientAborted } from "../../client-abort.js";

/**
 * stages/forward-with-retry.ts — v3.
 *
 * v3 removes the retry path entirely. Current runners pass retryTarget:null, so
 * the old retry branch was unreachable; keeping it would be dead code and an
 * unexecutable guarantee. The retry-related input fields remain for call-site
 * type compatibility but are explicitly inert.
 *
 * Primary audit is explicit after local limits and serialization, immediately
 * before fetch. Debug/body serialization itself has no audit side effects.
 */

import type { ProxyConfig } from "../../types.js";
import type { ForwardTarget } from "../../guard-adapter.js";
import type { createPipeline } from "../../logger.js";
import { enforceRateLimit, isRateLimitExceededError } from "../../rate-limit/guard.js";
import { persistCostGuardPrimaryAttempt } from "../../guard/costguard-context.js";

export interface ForwardWithRetryInput {
  target: ForwardTarget;
  upstreamHeaders: Record<string, string>;
  upstreamBody: Record<string, unknown>;
  /** Compatibility-only in v3; no retry is performed. */
  originalBody: Record<string, unknown>;
  /** Compatibility-only in v3; no retry is performed. */
  originalHeaders: Record<string, string>;
  pipe: ReturnType<typeof createPipeline>;
  forwardTimeoutMs: number;
  /** Compatibility-only in v3; no retry is performed. */
  sessionKeyForDebug?: string;
  rateLimitContext?: { config: ProxyConfig; instanceId?: string };
  protocol: "openai" | "anthropic";
  /**
   * timeout gating semantics:
   *   - "gated": openai style, 只有 forwardTimeoutMs > 0 才设 AbortSignal
   *   - "always": anthropic style, 总是设 AbortSignal.timeout
   */
  timeoutBehavior: "gated" | "always";
  /** Compatibility-only in v3; no retry is performed. */
  buildRetryBody?: (originalBody: Record<string, unknown>, retryModel: string) => Record<string, unknown>;
}

export interface ForwardWithRetryResult {
  resp: Response;
  /** Always false in v3. */
  retried: boolean;
}

/**
 * Single primary fetch. No retry is attempted, so no retry audit record and no
 * retry budget decision can be fabricated.
 */
export async function stageForwardWithRetry(
  input: ForwardWithRetryInput,
): Promise<ForwardWithRetryResult> {
  // Combine the caller's disconnect signal with the forward timeout. A client
  // abort must cancel the upstream call, not merely abandon the response.
  const setTimeoutSignal = (init: RequestInit) => {
    const timeoutMs = input.timeoutBehavior === "always" || input.forwardTimeoutMs > 0 ? input.forwardTimeoutMs : 0;
    const signal = combineForwardSignal(timeoutMs);
    if (signal) init.signal = signal;
  };

  throwIfClientAborted();
  if (input.rateLimitContext) {
    await enforceRateLimit({
      config: input.rateLimitContext.config,
      instanceId: input.rateLimitContext.instanceId,
      modelId: input.target.model,
      protocol: input.protocol,
    });
    // Waiting for a rate-limit slot may outlive the client request; never
    // schedule the upstream call for a request that is already gone.
    throwIfClientAborted();
  }

  const primaryFetchOpts: RequestInit = {
    method: "POST",
    headers: input.upstreamHeaders,
    body: JSON.stringify(input.upstreamBody),
  };
  setTimeoutSignal(primaryFetchOpts);

  let upstreamResp: Response;
  // Last cancellation gate before starting the real upstream attempt. The
  // audit below must only record attempts that were actually started.
  throwIfClientAborted();
  persistCostGuardPrimaryAttempt();
  try {
    upstreamResp = await fetch(input.target.url, primaryFetchOpts);
  } catch (err: unknown) {
    if (isRateLimitExceededError(err)) throw err;
    if (isClientAbortError(err)) {
      input.pipe.error("FORWARD", "Client disconnected before the upstream response");
      throw err;
    }
    if (err instanceof DOMException && err.name === "TimeoutError") {
      input.pipe.error("FORWARD", `Timeout after ${input.forwardTimeoutMs / 1000}s`);
    } else {
      input.pipe.error("FORWARD", err);
    }
    throw new Error("Upstream request failed");
  }

  input.pipe.forwardDone(upstreamResp.status, upstreamResp.headers.get("x-request-id") ?? undefined);
  return { resp: upstreamResp, retried: false };
}
