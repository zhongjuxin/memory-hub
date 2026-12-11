/** Public, deterministic budget enforcement. Estimates are not provider usage or cost.
 * No model substitution without explicit per-call policy; no network or env reads.
 */
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export interface BudgetGuardConfig {
  enabled: boolean;
  maxInputTokens: number;
  /** Total context cap, including reserved reply tokens. */
  hardCapTokens: number;
  reservedReplyTokens: number;
  routing: { allowedModels: string[]; defaultModel: string };
  /** Explicit deployment config; absent is NOT replaced with cwd/env defaults. */
  audit?: { dataRoot: string; relativePath: string };
}
export const DEFAULT_BUDGET_GUARD: BudgetGuardConfig = {
  enabled: true, maxInputTokens: 120000, hardCapTokens: 190000,
  reservedReplyTokens: 4096, routing: { allowedModels: [], defaultModel: "" },
};
export type BudgetGuardAction = "passthrough" | "trimmed" | "compressed" | "rerouted" | "rejected";
export interface BudgetGuardAttempt {
  action: BudgetGuardAction;
  inputTokensBefore: number;
  inputTokensAfter: number;
  limitTokens: number;
  originalModel?: string;
  routedModel?: string;
  reason: string;
}
export interface BudgetGuardResult {
  messages: unknown[];
  model: string;
  attempts: BudgetGuardAttempt[];
  rejected: boolean;
  rejectReason?: string;
}
export interface BudgetGuardOptions {
  /** Must be an explicit candidate-owned directory, never derived from host env. */
  dataRoot?: string;
  /** Relative to dataRoot; defaults to budget/attempts.jsonl. No symlinks. */
  auditRelativePath?: string;
  auditRequired?: boolean;
  /** Explicit request policy, not implied by defaultModel being configured. */
  allowModelReroute?: boolean;
  protocol?: "anthropic" | "openai-chat" | "openai-responses";
  /** Opaque correlation ID; persisted only as a SHA-256 digest. */
  requestId?: string;
  /** Internal additional wire envelope estimate (system/tools/instructions). */
  fixedTokens?: number;
}
import { createHash } from "node:crypto";
import { applyCostGuardEquivalence } from "./costguard-equivalence.js";
import { getCostGuardContext } from "./costguard-context.js";
const MARKER = "[f2-budget-truncated]";
const attemptAudit: BudgetGuardAttempt[] = [];
export function getBudgetGuardAttempts(): readonly BudgetGuardAttempt[] { return attemptAudit.map(a => ({ ...a })); }
export function resetBudgetGuardAuditForTests(): void { attemptAudit.length = 0; }
export function estimateTokens(text: string): number {
  let cjk = 0, word = 0, other = 0;
  for (const char of text) {
    if (char.codePointAt(0)! >= 0x2e80) cjk++;
    else if (/[0-9A-Za-z]/.test(char)) word++;
    else other++;
  }
  return cjk + Math.ceil(word / 4) + Math.ceil(other / 8);
}
/** Count ALL wire fields, including tool arguments, images and structured results. */
export function estimateWireTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value) ?? "");
}
function obj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function parseBudgetGuard(raw: Record<string, unknown> | undefined): BudgetGuardConfig {
  const r = raw ?? {}, routing = obj(r.routing), audit = obj(r.audit);
  const positive = (v: unknown, fallback: number) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : fallback;
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : true,
    maxInputTokens: positive(r.maxInputTokens, DEFAULT_BUDGET_GUARD.maxInputTokens),
    hardCapTokens: positive(r.hardCapTokens, DEFAULT_BUDGET_GUARD.hardCapTokens),
    reservedReplyTokens: typeof r.reservedReplyTokens === "number" && Number.isSafeInteger(r.reservedReplyTokens) && r.reservedReplyTokens >= 0 ? r.reservedReplyTokens : 4096,
    routing: {
      allowedModels: Array.isArray(routing.allowedModels) ? routing.allowedModels.filter((v): v is string => typeof v === "string" && !!v.trim()) : [],
      defaultModel: typeof routing.defaultModel === "string" ? routing.defaultModel : "",
    },
    ...(r.audit !== undefined ? { audit: {
      dataRoot: typeof audit.dataRoot === "string" ? audit.dataRoot : "",
      relativePath: typeof audit.relativePath === "string" ? audit.relativePath : "",
    } } : {}),
  };
}
function appendAudit(options: BudgetGuardOptions, attempts: BudgetGuardAttempt[]): void {
  if (!options.dataRoot || !isAbsolute(options.dataRoot)) throw new Error("audit_scope_required");
  const root = resolve(options.dataRoot);
  if (root === sep || realpathSync(root) !== root || !lstatSync(root).isDirectory()) throw new Error("audit_scope_invalid");
  const rel = options.auditRelativePath ?? "budget/attempts.jsonl";
  if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).some(v => !v || v === "." || v === "..")) throw new Error("audit_path_invalid");
  const target = resolve(root, rel);
  if (relative(root, target).startsWith("..") || target === root) throw new Error("audit_path_escape");
  const pieces = rel.split("/");
  let parent = root;
  for (const part of pieces.slice(0, -1)) {
    parent = join(parent, part);
    try { mkdirSync(parent, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(parent) !== parent) throw new Error("audit_symlink");
  }
  const fd = openSync(target, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) throw new Error("audit_file_unsafe");
    // Numeric/enum projection only: neither model names nor arbitrary request IDs,
    // prompts, keys, identity/session fields, upstream errors or tool data persist.
    const payload = attempts.map(a => JSON.stringify({
      schema: "f2-budget-attempt/v1", at: new Date().toISOString(),
      protocol: options.protocol ?? "openai-chat",
      requestDigest: options.requestId ? createHash("sha256").update(options.requestId).digest("hex") : undefined,
      action: a.action, inputTokensBefore: a.inputTokensBefore,
      inputTokensAfter: a.inputTokensAfter, limitTokens: a.limitTokens, reason: a.reason,
      estimateOnly: true,
    })).join("\n") + "\n";
    const bytes = Buffer.from(payload);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
/** Text-only lossy compression, explicitly marked; never alter tool JSON/signatures. */
function compressText(message: unknown, keep: number): unknown {
  const m = obj(message);
  const truncate = (text: string) => {
    const chars = Array.from(text);
    return chars.length <= keep ? text : chars.slice(0, keep).join("") + "\n" + MARKER;
  };
  if (typeof m.content === "string") return { ...m, content: truncate(m.content) };
  if (Array.isArray(m.content)) return { ...m, content: m.content.map(p => {
    const part = obj(p);
    return ["text", "input_text", "output_text"].includes(String(part.type)) && typeof part.text === "string"
      ? { ...part, text: truncate(part.text) } : p;
  }) };
  return message;
}
function hasTools(message: unknown): boolean {
  const m = obj(message);
  if (m.role === "tool" || m.tool_calls || m.function_call || ["function_call", "function_call_output", "tool_use", "tool_result"].includes(String(m.type))) return true;
  return Array.isArray(m.content) && m.content.some(p => ["tool_use", "tool_result", "server_tool_use"].includes(String(obj(p).type)));
}
export function applyBudgetGuard(config: BudgetGuardConfig, messages: unknown[], requestedModel: string, options: BudgetGuardOptions = {}): BudgetGuardResult {
  const attempts: BudgetGuardAttempt[] = [];
  let model = requestedModel, working = [...messages];
  const fixed = options.fixedTokens ?? 0;
  const count = (ms: unknown[]) => fixed + estimateWireTokens(ms);
  const before = count(messages);
  const limit = Math.min(config.maxInputTokens, config.hardCapTokens - config.reservedReplyTokens);
  const add = (action: BudgetGuardAction, reason: string) => attempts.push({ action, inputTokensBefore: before, inputTokensAfter: count(working), limitTokens: Math.max(0, limit), reason,
    ...(model !== requestedModel ? { originalModel: requestedModel, routedModel: model } : {}) });
  const finish = (reason?: string): BudgetGuardResult => {
    if (reason) add("rejected", reason);
    let rejected = !!reason;
    if (options.dataRoot || options.auditRequired) {
      try { appendAudit(options, attempts); }
      catch { add("rejected", "audit_persistence_failed"); reason = "audit_persistence_failed"; rejected = true; }
    }
    attemptAudit.push(...attempts);
    if (attemptAudit.length > 500) attemptAudit.splice(0, attemptAudit.length - 500);
    return { messages: working, model, attempts, rejected, ...(reason ? { rejectReason: reason } : {}) };
  };
  if (!config.enabled) return { messages, model, attempts: [], rejected: false };
  if (![config.maxInputTokens, config.hardCapTokens, config.reservedReplyTokens, fixed].every(Number.isSafeInteger)
    || config.maxInputTokens <= 0 || config.hardCapTokens <= 0 || config.reservedReplyTokens < 0 || fixed < 0 || limit <= 0) return finish("invalid_budget_configuration");
  if (config.routing.allowedModels.length && !config.routing.allowedModels.includes(model)) {
    if (!options.allowModelReroute || !config.routing.defaultModel || !config.routing.allowedModels.includes(config.routing.defaultModel)) return finish("model_not_in_allowlist");
    model = config.routing.defaultModel;
    add("rerouted", "explicit_policy_model_reroute");
  }
  if (before <= limit) { add("passthrough", "within_budget"); return finish(); }
  // Remove old complete turns only. Tool-bearing histories are deliberately kept
  // intact: split call/result pairs are worse than rejecting an oversized request.
  const lastUser = messages.map(m => obj(m).role).lastIndexOf("user");
  if (lastUser > 0 && !messages.some(hasTools)) {
    const candidates = messages.map((m, i) => i < lastUser && !["system", "developer"].includes(String(obj(m).role)));
    const drop = new Set<number>();
    const starts = messages.map((m, i) => obj(m).role === "user" && i < lastUser ? i : -1).filter(i => i >= 0);
    for (let n = 0; n < starts.length && count(working) > limit; n++) {
      for (let i = starts[n]; i < (starts[n + 1] ?? lastUser); i++) if (candidates[i]) drop.add(i);
      working = messages.filter((_, i) => !drop.has(i));
    }
    if (drop.size) add("trimmed", "old_complete_turns_removed");
  }
  if (count(working) > limit) {
    // Bound search by actual recalculation, including the marker and all blocks.
    const index = working.map(m => obj(m).role).lastIndexOf("user");
    if (index >= 0) {
      const original = working[index];
      let low = 0, high = JSON.stringify(original).length, best = compressText(original, 0);
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = compressText(original, mid);
        const next = [...working]; next[index] = candidate;
        if (count(next) <= limit) { best = candidate; low = mid + 1; } else high = mid - 1;
      }
      if (estimateWireTokens(best) < estimateWireTokens(original)) { working[index] = best; add("compressed", "marked_text_truncation"); }
    }
  }
  if (count(working) > limit) return finish("hard_cap_exceeded_after_compression");
  if (!attempts.length) add("passthrough", "within_budget");
  return finish();
}
export type BudgetWireProtocol = "anthropic" | "openai-chat" | "openai-responses";
export interface ProtocolBudgetGuardResult extends Omit<BudgetGuardResult, "messages"> { body: Record<string, unknown> }
/** Call AFTER injection, BEFORE turn claim/forward. Persist once for every actual
 * forwarding attempt (including retries). Never reconstruct tools/system/metadata.
 * Caller MUST check rejected and never forward on audit failure or budget denial.
 */
export function applyProtocolBudgetGuard(config: BudgetGuardConfig, body: Record<string, unknown>, protocol: BudgetWireProtocol, options: BudgetGuardOptions): ProtocolBudgetGuardResult {
  if (!["anthropic", "openai-chat", "openai-responses"].includes(protocol)) throw new Error("unsupported_budget_protocol");
  // F2 equivalence v3, marker-scoped only. Full mode fails closed when the
  // private package is present but lacks router+compressor capability.
  const costGuardContext = getCostGuardContext();
  if (costGuardContext?.marker && costGuardContext.markerOptIn) {
    if (costGuardContext.privateUnavailableCode) {
      const reason = costGuardContext.privateUnavailableCode;
      return {
        body,
        model: typeof body.model === "string" ? body.model : "",
        attempts: [{
          action: "rejected",
          inputTokensBefore: 0,
          inputTokensAfter: 0,
          limitTokens: 0,
          reason,
        }],
        rejected: true,
        rejectReason: reason,
      };
    }
    if (!costGuardContext.privateAvailable) {
      const equivalence = applyCostGuardEquivalence({
        allowedModels: config.enabled ? config.routing.allowedModels : [],
        allowModelReroute: options.allowModelReroute,
        modelSelection: costGuardContext.modelSelection,
        config: costGuardContext.equivalence,
        configError: costGuardContext.equivalenceConfigError,
        mode: costGuardContext.mode === "off" ? "full" : costGuardContext.mode,
        protocol,
        body,
        requestId: costGuardContext.requestId,
        tenantId: costGuardContext.tenantId,
        keyId: costGuardContext.keyId,
        sessionKey: costGuardContext.sessionKey,
        auditRequired: options.auditRequired ?? true,
      });
      if (!equivalence.rejected && equivalence.attemptRecord && costGuardContext.equivalence) {
        costGuardContext.pendingAttempt = equivalence.attemptRecord;
        // Body/debug serialization is pure. The actual fetch caller persists
        // this draft only after all local gates and serialization succeed.
        return {
          body: equivalence.body,
          model: equivalence.model,
          attempts: equivalence.attempts,
          rejected: false,
        };
      }
      return {
        body: equivalence.body,
        model: equivalence.model,
        attempts: equivalence.attempts,
        rejected: equivalence.rejected,
        ...(equivalence.rejectReason ? { rejectReason: equivalence.rejectReason } : {}),
      };
    }
  }
  const field = protocol === "openai-responses" ? "input" : "messages";
  const input = body[field];
  const stringInput = protocol === "openai-responses" && typeof input === "string";
  const messages = stringInput ? [{ role: "user", content: input }] : Array.isArray(input) ? input : [];
  const envelope = { ...body }; delete envelope[field];
  const reply = protocol === "anthropic" ? body.max_tokens : protocol === "openai-responses" ? body.max_output_tokens : body.max_completion_tokens ?? body.max_tokens;
  const reserve = typeof reply === "number" && Number.isSafeInteger(reply) && reply > 0 ? Math.max(config.reservedReplyTokens, reply) : config.reservedReplyTokens;
  const result = applyBudgetGuard({ ...config, reservedReplyTokens: reserve }, messages, typeof body.model === "string" ? body.model : "", {
    ...options, protocol, fixedTokens: estimateWireTokens(envelope), auditRequired: options.auditRequired ?? true,
  });
  const { messages: guarded, ...rest } = result;
  return { ...rest, body: { ...body, model: result.model, [field]: stringInput ? obj(guarded[0]).content : guarded } };
}
