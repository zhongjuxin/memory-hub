/**
 * Observability Backend Factory — 工厂函数 + 全局单例管理。
 *
 * 通过配置驱动创建可观测性后端实例：
 * - "noop"     → NoopObservabilityBackend（默认，零开销）
 * - "console"  → ConsoleObservabilityBackend（开发调试，输出到 stdout）
 * - "otlp"     → OtlpObservabilityBackend（开源用户推荐，标准 OTLP 协议）
 * - "internal" → 动态加载私有模块（内部环境：智研 + Kafka + Langfuse）
 *
 * 开源用户推荐使用 "otlp" 类型，只需配置一个 endpoint 即可将
 * Trace/Log/Metric 全部上报到任何支持 OTLP 协议的后端。
 *
 * 参考 src/core/storage/factory.ts 的设计模式。
 */

import type { IObservabilityBackend, ObservabilityConfig } from "./types.js";
import { NoopObservabilityBackend } from "./noop-backend.js";
import { ConsoleObservabilityBackend } from "./console-backend.js";
import { OtlpObservabilityBackend } from "./otlp-backend.js";
import { unsupportedProvider } from "../../profiles/optional-integrations.js";

const TAG = "[observability][factory]";

// ============================
// 动态加载私有模块
// ============================

/** No internal supplier is shipped in this candidate; selecting it is an error. */
async function loadInternalBackend(): Promise<never> {
  return unsupportedProvider("internalObservability");
}

// ============================
// 工厂函数
// ============================

/**
 * 创建可观测性后端实例。
 *
 * @param config 可观测性配置
 * @returns IObservabilityBackend 实例
 */
export async function createObservabilityBackend(
  config: ObservabilityConfig,
  options: { sdkManagedExternally?: boolean } = {},
): Promise<IObservabilityBackend> {
  const type = config.type ?? "noop";

  switch (type) {
    case "internal": {
      return loadInternalBackend();
    }

    case "otlp": {
      const backend = new OtlpObservabilityBackend();
      await backend.initialize(config, options);
      return backend;
    }

    case "console": {
      const backend = new ConsoleObservabilityBackend();
      await backend.initialize(config);
      return backend;
    }

    case "noop":
    default: {
      const backend = new NoopObservabilityBackend();
      await backend.initialize(config);
      return backend;
    }
  }
}

// ============================
// 全局单例管理
// ============================

/** 全局可观测性后端实例 */
let _globalBackend: IObservabilityBackend = new NoopObservabilityBackend();

/** 是否已初始化 */
let _initialized = false;

/**
 * 获取全局可观测性后端实例。
 * 如果尚未初始化，返回 Noop 实例（安全降级）。
 */
export function getObservabilityBackend(): IObservabilityBackend {
  return _globalBackend;
}

/**
 * 初始化全局可观测性后端。
 * 幂等：多次调用只有第一次生效。
 *
 * @param config 可观测性配置
 */
export async function initObservabilityBackend(config: ObservabilityConfig, options: { sdkManagedExternally?: boolean } = {}): Promise<void> {
  if (_initialized) return;

  try {
    _globalBackend = await createObservabilityBackend(config, options);
    _initialized = true;
    console.log(`${TAG} Observability backend initialized: type=${_globalBackend.type}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`${TAG} Failed to initialize requested observability backend: ${msg}`);
    // An explicitly selected provider must not become successful noop/console.
    throw err;
  }
}

/**
 * 重置全局可观测性后端（用于插件热重载和测试）。
 * 会先调用当前后端的 shutdown()。
 */
export async function resetObservabilityBackend(): Promise<void> {
  try {
    await _globalBackend.shutdown();
  } catch {
    // 静默
  }
  _globalBackend = new NoopObservabilityBackend();
  _initialized = false;
}
