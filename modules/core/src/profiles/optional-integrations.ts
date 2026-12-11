import type { IConfigSource, IQuotaReporter } from "../core/abstractions/index.js";
import type { ICredentialProvider, IStorageBackend, StorageLogger } from "../core/storage/types.js";
import { LocalConfigSource } from "../core/instance-config-provider.js";
import { NoopQuotaReporter } from "../core/quota/noop-quota-reporter.js";

/** Candidate build capabilities, not a reduction of the full-platform release matrix. */
export const candidateProfile = Object.freeze({
  name: "f2-sqlite-local",
  localState: true,
  localFiles: true,
  missingProviders: Object.freeze({
    redis: "src/integrations/redis/index.ts",
    cos: "src/integrations/cos/cos-backend.ts",
    service: "src/integrations/factory.ts",
    internalObservability: "src/integrations/observability/index.ts",
  }),
});

export class UnsupportedProfileError extends Error {
  readonly code = "UNSUPPORTED_PROFILE";
  constructor(readonly capability: string, readonly requiredSource: string) {
    super(`[${candidateProfile.name}] ${capability} is unsupported: supply ${requiredSource} with its version, license and locked dependencies; no fallback was performed`);
    this.name = "UnsupportedProfileError";
  }
}

export function unsupportedProvider(capability: keyof typeof candidateProfile.missingProviders): never {
  throw new UnsupportedProfileError(capability, candidateProfile.missingProviders[capability]);
}

/** Consumer-side contract only; no COS implementation or package schema is fabricated. */
export interface SharedCosClient {
  getClient(): Promise<unknown>;
  ensureGenerationLogRetention(days: number): Promise<void>;
}
export interface CosIntegration {
  SharedCosClient: new (options: {
    credentialProvider: ICredentialProvider;
    logger: StorageLogger;
    cosEndpointDomain?: string;
  }) => SharedCosClient;
  CosStorageBackend: new (options: {
    sharedClient: SharedCosClient;
    prefix: string;
    logger: StorageLogger;
  }) => IStorageBackend;
}

/** This artifact does not contain a COS supplier. It never attempts network or implicit fallback. */
export async function loadCosIntegration(): Promise<CosIntegration> {
  return unsupportedProvider("cos");
}

export function assertDeploymentProfile(config: {
  deployMode: string;
  stateBackend?: string;
  data?: { fileStore?: string; fileStoreOthers?: string };
  observability?: { kafka?: { enabled?: boolean } };
}): void {
  if (config.observability?.kafka?.enabled) unsupportedProvider("internalObservability");
  if (config.deployMode !== "standalone") unsupportedProvider("service");
  if (config.stateBackend && config.stateBackend !== "local") unsupportedProvider("redis");
  if (config.data?.fileStore === "cos" ||
      (config.data?.fileStore === "rowfs" && config.data.fileStoreOthers === "cos")) unsupportedProvider("cos");
}

export async function createDeploymentAdapters(options: {
  deployMode: string;
  sharkBaseUrl?: string;
  logger: StorageLogger;
}): Promise<{ configSource: IConfigSource; quotaReporter: IQuotaReporter }> {
  if (options.deployMode !== "standalone") unsupportedProvider("service");
  return {
    configSource: new LocalConfigSource(options.logger),
    quotaReporter: new NoopQuotaReporter(),
  };
}
