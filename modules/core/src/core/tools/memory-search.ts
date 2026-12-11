/**
 * memory_search tool: Agent-callable tool for searching L1 memory records.
 *
 * Supports three search strategies with automatic degradation:
 *   1. **hybrid** (default) — FTS5 keyword + vector embedding in parallel,
 *      merged via Reciprocal Rank Fusion (RRF).
 *   2. **embedding** — pure vector similarity (when FTS5 is unavailable).
 *   3. **fts** — pure FTS5 keyword search (when embedding is unavailable).
 *
 * The tool is registered via `api.registerTool()` in index.ts.
 */

import type { IMemoryStore, IsolationFilter, L1SearchResult } from "../store/types.js";
import { hasClientEmbedding, type EmbeddingService } from "../store/embedding.js";
import type { Logger } from "../types.js";
import { recallL1Candidates } from "./l1-candidate-recall.js";

// ============================
// Types
// ============================

export interface MemorySearchResultItem {
  id: string;
  content: string;
  type: string;
  team_id?: string;
  user_id?: string;
  agent_id?: string;
  task_id?: string;
  priority: number;
  scene_name: string;
  score: number;
  version: number;
  created_at: string;
  updated_at: string;
  /** F2 citation lineage: original L0 message IDs for this L1 record. */
  source_message_ids: string[];
}

export interface MemorySearchResult {
  results: MemorySearchResultItem[];
  total: number;
  strategy: string;
  /** Optional message, e.g. when embedding is not configured. */
  message?: string;
  /** F2: budget applied to returned content; results may be truncated. */
  charBudget?: number;
  truncated?: boolean;
}

const TAG = "[memory-tdai][tdai_memory_search]";

/** F2: deterministic character budget; never split a record, skip over-budget ones. */
export function applyCharBudget<T extends { content: string }>(items: T[], budget?: number): { results: T[]; truncated: boolean } {
  if (!budget || !Number.isFinite(budget) || budget <= 0) return { results: items, truncated: false };
  const kept: T[] = [];
  let used = 0;
  let truncated = false;
  for (const item of items) {
    if (used + item.content.length <= budget) {
      kept.push(item);
      used += item.content.length;
    } else {
      truncated = true;
    }
  }
  return { results: kept, truncated };
}

function toSearchItem(r: L1SearchResult): MemorySearchResultItem {
  return {
    id: r.record_id,
    content: r.content,
    type: r.type,
    priority: r.priority,
    scene_name: r.scene_name,
    score: r.score,
    team_id: r.team_id,
    user_id: r.user_id,
    agent_id: r.agent_id,
    task_id: r.task_id,
    version: r.version ?? 0,
    created_at: r.timestamp_start,
    updated_at: r.timestamp_end,
    source_message_ids: (() => {
      try {
        const meta = JSON.parse(r.metadata_json || "{}") as { source_message_ids?: unknown };
        return Array.isArray(meta.source_message_ids) ? meta.source_message_ids.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    })(),
  };
}

function hasNativeL1Hybrid(store: IMemoryStore): boolean {
  return (
    typeof store.getCapabilities === "function" &&
    !!store.getCapabilities().nativeHybridSearch &&
    typeof store.searchL1Hybrid === "function"
  );
}

// ============================
// Search implementation
// ============================

export async function executeMemorySearch(params: {
  query: string;
  limit: number;
  type?: string;
  scene?: string;
  filter?: IsolationFilter;
  vectorStore?: IMemoryStore;
  embeddingService?: EmbeddingService;
  logger?: Logger;
  /** F2: maximum total characters of returned content. */
  charBudget?: number;
}): Promise<MemorySearchResult> {
  const {
    query,
    limit,
    type: typeFilter,
    scene: sceneFilter,
    filter: isolationFilter,
    vectorStore,
    embeddingService,
    logger,
    charBudget,
  } = params;

  logger?.debug?.(
    `${TAG} CALLED: query="${query.slice(0, 100)}", limit=${limit}, ` +
    `typeFilter=${typeFilter ?? "(none)"}, sceneFilter=${sceneFilter ?? "(none)"}, ` +
    `vectorStore=${vectorStore ? "available" : "UNAVAILABLE"}, ` +
    `embeddingService=${embeddingService ? "available" : "UNAVAILABLE"}`,
  );

  if (!query || query.trim().length === 0) {
    logger?.debug?.(`${TAG} Empty query, returning empty`);
    return { results: [], total: 0, strategy: "none" };
  }

  if (!vectorStore) {
    logger?.warn?.(`${TAG} VectorStore not available`);
    return { results: [], total: 0, strategy: "none" };
  }

  // Native hybrid (TCVDB) is a valid search path even with NoopEmbeddingService.
  const hasEmbedding = hasClientEmbedding(embeddingService);
  const hasFts = vectorStore.isFtsAvailable();
  const nativeHybrid = hasNativeL1Hybrid(vectorStore);

  if (!hasEmbedding && !hasFts && !nativeHybrid) {
    logger?.warn?.(`${TAG} Neither EmbeddingService nor FTS5 available — cannot search`);
    return {
      results: [],
      total: 0,
      strategy: "none",
      message:
        "Embedding service is not configured and FTS is not available. " +
        "Memory search requires an embedding provider or FTS5 support. " +
        "Please configure an embedding provider in the embedding.provider setting (e.g. openai_compatible).",
    };
  }

  const candidateK = limit * 3;
  const recalled = await recallL1Candidates({
    query,
    topK: candidateK,
    vectorStore,
    embeddingService,
    logger,
    filter: isolationFilter,
    logTag: TAG,
  });

  let results = recalled.hits.map(toSearchItem);

  const preFilterCount = results.length;
  if (typeFilter) {
    results = results.filter((r) => r.type === typeFilter);
    logger?.debug?.(`${TAG} After type filter "${typeFilter}": ${results.length}/${preFilterCount}`);
  }
  if (sceneFilter) {
    const normalizedScene = sceneFilter.toLowerCase();
    results = results.filter((r) =>
      r.scene_name.toLowerCase().includes(normalizedScene),
    );
    logger?.debug?.(`${TAG} After scene filter "${sceneFilter}": ${results.length}/${preFilterCount}`);
  }

  const trimmed = results.slice(0, limit);

  logger?.debug?.(
    `${TAG} RESULT (strategy=${recalled.strategy}): returning ${trimmed.length} memories ` +
    `(scores: [${trimmed.map((r) => r.score.toFixed(3)).join(", ")}])`,
  );

  const budgeted = applyCharBudget(trimmed, charBudget);
  return {
    results: budgeted.results,
    total: budgeted.results.length,
    strategy: recalled.strategy,
    ...(charBudget ? { charBudget, truncated: budgeted.truncated } : {}),
  };
}

// ============================
// Tool response formatter
// ============================

export function formatSearchResponse(result: MemorySearchResult): string {
  if (result.message) {
    return result.message;
  }
  if (result.results.length === 0) {
    return "No matching memories found.";
  }

  const lines: string[] = [
    `Found ${result.total} matching memories:`,
    "",
  ];

  for (const item of result.results) {
    const scoreStr = typeof item.score === "number" ? ` (score: ${item.score.toFixed(3)})` : "";
    const sceneStr = item.scene_name ? ` [scene: ${item.scene_name}]` : "";
    const priorityStr = item.priority >= 0 ? ` (priority: ${item.priority})` : " (global instruction)";
    lines.push(`- **[${item.type}]**${priorityStr}${sceneStr}${scoreStr}`);
    lines.push(`  ${item.content}`);
    lines.push("");
  }

  return lines.join("\n");
}
