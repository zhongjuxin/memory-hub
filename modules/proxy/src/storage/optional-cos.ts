import type { CosLikeBackend, KernelStsCosOptions } from "./cos-types.js";

const COST_GUARD_MODULE = "@context-proxy/cost-guard";
const CAPABILITY = "cost-guard.kernel-sts-cos";
type KernelStsFactory = (opts: KernelStsCosOptions) => CosLikeBackend;

/** An explicitly requested optional capability is not ready; never a fallback. */
export class MissingCapabilityError extends Error {
  readonly code = "OPTIONAL_CAPABILITY_NOT_READY";
  readonly capability = CAPABILITY;

  constructor(detail: string, options?: ErrorOptions) {
    super(`${CAPABILITY} not ready: ${detail}`, options);
    this.name = "MissingCapabilityError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** Validate only the host-owned contract, not private routing/compression internals. */
export function kernelStsFactoryFrom(module: unknown): KernelStsFactory {
  if (!isRecord(module) || typeof module.openKernelStsCosBackend !== "function") {
    throw new MissingCapabilityError("openKernelStsCosBackend export missing or not callable");
  }
  const openBackend = module.openKernelStsCosBackend as (opts: KernelStsCosOptions) => unknown;
  return (opts) => {
    const backend = openBackend(opts);
    for (const method of ["putObject", "getObject", "headObject", "deleteObject", "listKeys"] as const) {
      if (!isRecord(backend) || typeof backend[method] !== "function") {
        throw new MissingCapabilityError(`backend.${method} missing or not callable`);
      }
    }
    if (isRecord(backend) && backend.evictSpace !== undefined && typeof backend.evictSpace !== "function") {
      throw new MissingCapabilityError("backend.evictSpace must be callable when present");
    }
    // Shape only: remote authorization, CAS semantics and returned values need supplier/runtime tests.
    return backend as unknown as CosLikeBackend;
  };
}

export async function loadKernelStsCosFactory(): Promise<KernelStsFactory> {
  let module: unknown;
  try {
    // Runtime resolution matches the other optional adapters; no compile-time submodule requirement.
    module = await import(/* @vite-ignore */ COST_GUARD_MODULE);
  } catch (cause) {
    throw new MissingCapabilityError("optional module could not be loaded", { cause });
  }
  return kernelStsFactoryFrom(module);
}
