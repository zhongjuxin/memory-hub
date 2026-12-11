import { ParamError } from "../errors.js";
import type { MemoryClientConfig, Transport } from "../client.js";
import { V3HttpTransport } from "./http.js";
import type {
  MemoryGenerationLog,
  MemoryGenerationLogGetRequest,
  MemoryGenerationLogListData,
  MemoryGenerationLogListRequest,
} from "./memory-generation-log-types.js";

const ROOT = "/v3/memory-generation-log";
function stripUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

export interface MemoryGenerationLogClientConfig extends MemoryClientConfig {
  teamId?: string;
  agentId?: string;
}

export class MemoryGenerationLogClient {
  private readonly http: Transport;
  private readonly defaults: { team_id?: string; agent_id?: string };

  constructor(config: MemoryGenerationLogClientConfig);
  constructor(transport: Transport);
  constructor(configOrTransport: MemoryGenerationLogClientConfig | Transport) {
    this.defaults = "post" in configOrTransport ? {} : {
      team_id: configOrTransport.teamId,
      agent_id: configOrTransport.agentId,
    };
    this.http = "post" in configOrTransport
      ? configOrTransport
      : new V3HttpTransport(Object.fromEntries([
        ["endpoint", configOrTransport.endpoint],
        ["apiKey", configOrTransport.apiKey],
        ["serviceId", configOrTransport.serviceId],
        ["userKey", configOrTransport.userKey],
        ["timeout", configOrTransport.timeout],
        ["rejectUnauthorized", configOrTransport.rejectUnauthorized],
      ]) as MemoryClientConfig);
  }

  private requestGet<T>(path: string, query: Record<string, unknown>): Promise<T> {
    return this.http.get ? this.http.get<T>(path, query) : this.http.post<T>(path, query);
  }

  list(params: MemoryGenerationLogListRequest = {}): Promise<MemoryGenerationLogListData> {
    return this.requestGet(`${ROOT}/list`, stripUndefined({ ...this.defaults, ...params }));
  }

  get(params: MemoryGenerationLogGetRequest): Promise<MemoryGenerationLog> {
    if ("log_id" in params) {
      if (!params.log_id?.trim()) throw new ParamError("log_id must be a non-empty string");
    } else if (!params.memory_id?.trim()) {
      throw new ParamError("memory_id must be a non-empty string");
    }
    return this.requestGet(`${ROOT}/get`, stripUndefined({ ...this.defaults, ...params }));
  }

  getByMemoryId(memoryId: string, layer: "l1" | "l2" | "l3"): Promise<MemoryGenerationLog> {
    return this.get({ memory_id: memoryId, layer });
  }
}
