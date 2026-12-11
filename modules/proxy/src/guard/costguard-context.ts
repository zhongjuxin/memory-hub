/**
 * Per-request cost-guard equivalence context, revision v3.
 *
 * v3 scope cut:
 *   - no shared/window ledger, no reservations, no cross-request accounting;
 *   - private availability is effective capability, and full mode requires both
 *     router and compressor, otherwise the request fails closed;
 *   - context is scoped with AsyncLocalStorage.run and contains no mutable
 *     cross-request state.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { ProxyConfig } from "../types.js";
import { hasCostGuardMarker, resolveCostGuardMode } from "../routes/whitelist.js";
import { extractBearerToken } from "../opik.js";
import { extractSpaceIdFromPath } from "../credit-reporter.js";
import {
  CostGuardAuditError,
  recordCostGuardAttempt,
  parseCostGuardEquivalence,
  type CostGuardAttemptDraft,
  type CostGuardEquivalenceConfig,
} from "./costguard-equivalence.js";

export type CostGuardContextMode = "full" | "pre" | "cheap" | "off";

export interface PrivateCostGuardCapability {
  imported: boolean;
  usable: boolean;
  prepareUsable: boolean;
}

export interface PrivateCapabilityDecision {
  available: boolean;
  /** Set only when the private package is present but cannot cover the mode. */
  failureCode?: string;
}

export interface CostGuardRequestContext {
  marker: boolean;
  markerOptIn: boolean;
  mode: CostGuardContextMode;
  path: string;
  tenantId: string;
  keyId: string;
  sessionKey: string;
  requestId: string;
  privateAvailable: boolean;
  privateUnavailableCode: string | undefined;
  equivalence: CostGuardEquivalenceConfig | undefined;
  equivalenceConfigError: string | undefined;
  pendingAttempt: CostGuardAttemptDraft | undefined;
  modelSelection?: { requestedModel: string; model: string };
}

export interface CostGuardContextMiddlewareOptions {
  /** Deterministic test seam; production probes the private package. */
  privateProbe?: PrivateCostGuardCapability;
}

const storage = new AsyncLocalStorage<CostGuardRequestContext>();
const PRIVATE_MODULE = "@context-proxy/cost-guard";

let privateProbePromise: Promise<PrivateCostGuardCapability> | undefined;

export function probePrivateCostGuardCapability(): Promise<PrivateCostGuardCapability> {
  if (!privateProbePromise) {
    privateProbePromise = (async () => {
      try {
        const mod = (await import(/* @vite-ignore */ PRIVATE_MODULE)) as Record<string, unknown>;
        return {
          imported: true,
          usable: typeof mod.CostGuard === "function",
          prepareUsable: typeof mod.prepareUpstreamRequest === "function",
        };
      } catch {
        return { imported: false, usable: false, prepareUsable: false };
      }
    })();
  }
  return privateProbePromise;
}

function requestPrepareConfigured(config: ProxyConfig): boolean {
  const options = config.costGuard.options as Record<string, unknown> | undefined;
  const requestPrepare = options?.requestPrepare;
  const controlPlane = options?.controlPlane;
  return (
    requestPrepare !== null &&
    typeof requestPrepare === "object" &&
    !Array.isArray(requestPrepare) &&
    ((requestPrepare as Record<string, unknown>).enabled !== false || controlPlane !== undefined)
  );
}

/**
 * Effective private capability.
 *
 * - private package absent: public equivalence is the explicit fallback;
 * - private package present but disabled: public equivalence fallback;
 * - private package present and enabled but missing a required export/config:
 *   fail closed with a stable code, never passthrough;
 * - full requires BOTH router and compressor; /pre requires compressor;
 *   /cheap requires router only.
 */
export function resolvePrivateCostGuardCapability(
  config: ProxyConfig,
  mode: CostGuardContextMode,
  probe: PrivateCostGuardCapability,
): PrivateCapabilityDecision {
  if (mode === "off" || !probe.imported) return { available: false };
  const controlPlane = (config.costGuard.options as Record<string, unknown> | undefined)?.controlPlane;
  const enabled = config.costGuard.enabled || controlPlane !== undefined;
  if (!enabled) return { available: false };
  if (!probe.usable) {
    return { available: false, failureCode: "COSTGUARD_PRIVATE_ROUTER_UNAVAILABLE" };
  }
  if (mode === "cheap") return { available: true };
  if (!probe.prepareUsable || !requestPrepareConfigured(config)) {
    return {
      available: false,
      failureCode:
        mode === "pre"
          ? "COSTGUARD_PRIVATE_PRE_UNAVAILABLE"
          : "COSTGUARD_PRIVATE_COMPRESSOR_UNAVAILABLE",
    };
  }
  return { available: true };
}

export function getCostGuardContext(): CostGuardRequestContext | undefined {
  return storage.getStore();
}

/** Invoke only after local claim/limit checks and serialization, immediately before fetch. */
export function persistCostGuardPrimaryAttempt(): void {
  const context = getCostGuardContext();
  if (!context?.pendingAttempt) return;
  if (!context.equivalence) throw new CostGuardAuditError("audit_config_missing");
  try {
    recordCostGuardAttempt(context.equivalence, { ...context.pendingAttempt, attempt: "primary" });
  } catch (err: unknown) {
    if (err instanceof CostGuardAuditError) throw err;
    throw new CostGuardAuditError("audit_persistence_failed");
  }
  context.pendingAttempt = undefined;
}

/** Run a callback inside one request-scoped context. */
export function runWithCostGuardContext<T>(
  context: CostGuardRequestContext,
  callback: () => T,
): T {
  return storage.run(context, callback);
}

function keyDigest(apiKey: string): string {
  return apiKey ? createHash("sha256").update(apiKey).digest("hex") : "";
}

export function createCostGuardContextMiddleware(
  config: ProxyConfig,
  options: CostGuardContextMiddlewareOptions = {},
): MiddlewareHandler {
  const parsed = parseCostGuardEquivalence(config.costGuard.options?.equivalence);
  return async (c, next) => {
    const mode = resolveCostGuardMode(c.req.path);
    const probe = options.privateProbe ?? (await probePrivateCostGuardCapability());
    const capability = resolvePrivateCostGuardCapability(config, mode, probe);
    const apiKey =
      extractBearerToken(c.req.header("authorization")) ||
      c.req.header("x-api-key") ||
      "";
    const context: CostGuardRequestContext = {
      marker: hasCostGuardMarker(c.req.path),
      markerOptIn: config.costGuard.markerOptIn === true,
      mode,
      path: c.req.path,
      tenantId: extractSpaceIdFromPath(c.req.path) ?? "",
      keyId: keyDigest(apiKey),
      sessionKey: "",
      requestId: c.req.header("x-request-id") ?? crypto.randomUUID(),
      privateAvailable: capability.available,
      privateUnavailableCode: capability.failureCode,
      equivalence: parsed.ok ? parsed.config : undefined,
      equivalenceConfigError: parsed.ok ? undefined : parsed.code,
      pendingAttempt: undefined,
    };
    return runWithCostGuardContext(context, () => next());
  };
}
