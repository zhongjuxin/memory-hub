/**
 * F2 public cost-guard equivalence, revision v2.
 *
 * Fixes the blocking findings in IMPLEMENTATION-INDEPENDENT-REVIEW.json:
 *   v3 scope: per-request token budget and reply reservation only. Shared/window
 *   budget is explicitly unsupported and fails closed.
 *   B6 strict OpenAI Responses top-level item inspection
 *   Primary audit is explicit in the shared forward stage and direct Codex
 *   caller, after local gates and serialization, immediately before fetch.
 *   Model policy is pure and precedes transport target assembly.
 *   R6 bounded audit records, model truncation, size rotation
 *
 * The module performs no network I/O and never reads environment or cwd
 * defaults. It is marker-scoped by the caller.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BudgetGuardAction, BudgetGuardAttempt } from "./budget-guard.js";

export type CostGuardEquivalenceMode = "full" | "pre" | "cheap";
export type CostGuardWireProtocol = "anthropic" | "openai-chat" | "openai-responses";

export interface CostGuardEquivalenceConfig {
  enabled: true;
  perRequest: {
    maxInputTokens: number;
    hardCapTokens: number;
    reservedReplyTokens: number;
  };
  trimming: { enabled: boolean };
  compression: { enabled: boolean; marker: string };
  routing: {
    defaultModel: string;
    cheapModel: string;
    allowedModels: string[];
  };
  /** v3: only a request flag is retained; shared/window budget is unsupported. */
  shared: { requested: boolean };
  audit: {
    required: boolean;
    dataRoot: string;
    relativePath: string;
    maxBytes: number;
  };
  unknownUsage: "reject";
}

export type CostGuardConfigParse =
  | { ok: true; config: CostGuardEquivalenceConfig }
  | { ok: false; code: string; detail: string };

export type CostGuardTokenEstimate =
  | { ok: true; tokens: number }
  | { ok: false; code: "costguard_usage_unknown"; detail: string };

/** Audit fields produced with the budget decision; the forward stage adds attempt. */
export interface CostGuardAttemptDraft {
  decision: "passthrough" | "trimmed" | "compressed" | "routed" | "rejected";
  reason: string;
  protocol: string;
  mode: string;
  requestedModel: string;
  routedModel: string;
  inputTokensBefore: number;
  inputTokensAfter: number;
  limitTokens: number;
  trimmedMessages: number;
  trimmedTokens: number;
  requestId: string;
  tenantId: string;
  keyId: string;
}

export interface CostGuardAttemptRecord extends CostGuardAttemptDraft {
  attempt: "primary" | "retry" | "denied";
}

export type CostGuardModelSelection =
  | { ok: true; requestedModel: string; model: string }
  | { ok: false; code: string };

/** Every applicable nonempty whitelist is authoritative; comparison is exact. */
export function selectCostGuardModel(
  config: CostGuardEquivalenceConfig,
  requestedModel: string,
  mode: CostGuardEquivalenceMode,
  allowedModels: readonly string[] = [],
  allowModelReroute = false,
): CostGuardModelSelection {
  const lists = [config.routing.allowedModels, allowedModels].filter((list) => list.length > 0);
  const allowed = (model: string) => lists.every((list) => list.includes(model));
  let model = requestedModel;
  if (mode === "cheap") {
    if (!config.routing.cheapModel) return { ok: false, code: "costguard_cheap_model_missing" };
    model = config.routing.cheapModel;
  } else if (!allowed(model) && allowModelReroute && config.routing.defaultModel) {
    model = config.routing.defaultModel;
  }
  if (!allowed(model)) return { ok: false, code: "model_not_in_allowlist" };
  return { ok: true, requestedModel, model };
}

export interface CostGuardEquivalenceInput {
  allowedModels?: readonly string[];
  allowModelReroute?: boolean;
  /** Selection already made before target assembly; never select a second model. */
  modelSelection?: { requestedModel: string; model: string };
  config: CostGuardEquivalenceConfig | undefined;
  configError?: string;
  mode: CostGuardEquivalenceMode;
  protocol: CostGuardWireProtocol;
  body: Record<string, unknown>;
  requestId: string;
  tenantId: string;
  keyId: string;
  sessionKey?: string;
  /** Marked traffic must audit unless the caller explicitly opts out. */
  auditRequired?: boolean;
}

export interface CostGuardEquivalenceResult {
  body: Record<string, unknown>;
  model: string;
  mode: CostGuardEquivalenceMode;
  route: "default";
  rejected: boolean;
  rejectReason?: string;
  attempts: BudgetGuardAttempt[];
  decision: "passthrough" | "trimmed" | "compressed" | "routed" | "rejected";
  inputTokensBefore: number;
  inputTokensAfter: number;
  limitTokens: number;
  trimmedMessages: number;
  trimmedTokens: number;
  estimateOnly: true;
  auditRequired: boolean;
  attemptRecord?: CostGuardAttemptDraft;
}

export class CostGuardEquivalenceError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "CostGuardEquivalenceError";
    this.code = code;
  }
}

export class CostGuardAuditError extends Error {
  readonly code = "costguard_audit_failed";
  constructor(message: string) {
    super(message);
    this.name = "CostGuardAuditError";
  }
}

const DEFAULT_MARKER = "[f2-costguard-truncated]";
const DEFAULT_AUDIT_RELATIVE_PATH = "costguard/attempts.jsonl";
const DEFAULT_AUDIT_MAX_BYTES = 8 * 1024 * 1024;
const MAX_AUDIT_RECORD_BYTES = 4096;
const MAX_MODEL_LABEL_CHARS = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function safeRelativePath(value: string): boolean {
  if (!value || isAbsolute(value)) return false;
  return value.split(/[\\/]/).every((part) => part !== "" && part !== "." && part !== "..");
}

function parseAudit(raw: unknown): CostGuardEquivalenceConfig["audit"] | null {
  const audit: Record<string, unknown> = isRecord(raw) ? raw : {};
  const required = typeof audit.required === "boolean" ? audit.required : true;
  const dataRoot = typeof audit.dataRoot === "string" ? audit.dataRoot : "";
  const relativePath =
    typeof audit.relativePath === "string" && audit.relativePath
      ? audit.relativePath
      : DEFAULT_AUDIT_RELATIVE_PATH;
  const maxBytes = positiveInt(audit.maxBytes) ? audit.maxBytes : DEFAULT_AUDIT_MAX_BYTES;
  if (dataRoot && !isAbsolute(dataRoot)) return null;
  if (!safeRelativePath(relativePath)) return null;
  return { required, dataRoot, relativePath, maxBytes };
}

export function parseCostGuardEquivalence(raw: unknown): CostGuardConfigParse {
  if (raw === undefined || raw === null) {
    return {
      ok: false,
      code: "costguard_equivalence_config_missing",
      detail: "costGuard.equivalence is absent",
    };
  }
  if (!isRecord(raw)) {
    return {
      ok: false,
      code: "costguard_equivalence_config_invalid",
      detail: "costGuard.equivalence must be an object",
    };
  }
  if (raw.enabled !== true) {
    return {
      ok: false,
      code: "costguard_equivalence_disabled",
      detail: "costGuard.equivalence.enabled must be true",
    };
  }
  const perRequest = isRecord(raw.perRequest) ? raw.perRequest : null;
  if (!perRequest) {
    return {
      ok: false,
      code: "costguard_equivalence_config_invalid",
      detail: "costGuard.equivalence.perRequest is required",
    };
  }
  const maxInputTokens = perRequest.maxInputTokens;
  const hardCapTokens = perRequest.hardCapTokens;
  const reservedReplyTokens = perRequest.reservedReplyTokens;
  if (
    !positiveInt(maxInputTokens) ||
    !positiveInt(hardCapTokens) ||
    !nonNegativeInt(reservedReplyTokens) ||
    hardCapTokens <= reservedReplyTokens
  ) {
    return {
      ok: false,
      code: "costguard_equivalence_config_invalid",
      detail: "invalid perRequest token bounds",
    };
  }
  const trimmingRaw: Record<string, unknown> = isRecord(raw.trimming) ? raw.trimming : {};
  const compressionRaw: Record<string, unknown> = isRecord(raw.compression) ? raw.compression : {};
  const routingRaw: Record<string, unknown> = isRecord(raw.routing) ? raw.routing : {};
  const sharedRaw: Record<string, unknown> = isRecord(raw.shared) ? raw.shared : {};
  const allowedModelsRaw = routingRaw.allowedModels;
  if (allowedModelsRaw !== undefined && !Array.isArray(allowedModelsRaw)) {
    return {
      ok: false,
      code: "costguard_equivalence_config_invalid",
      detail: "routing.allowedModels must be an array",
    };
  }
  const allowedModels = Array.isArray(allowedModelsRaw)
    ? allowedModelsRaw.filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  const cheapModel = typeof routingRaw.cheapModel === "string" ? routingRaw.cheapModel : "";
  const defaultModel = typeof routingRaw.defaultModel === "string" ? routingRaw.defaultModel : "";
  const sharedRequested = sharedRaw.enabled === true;
  const audit = parseAudit(raw.audit);
  if (!audit) {
    return {
      ok: false,
      code: "costguard_equivalence_config_invalid",
      detail: "audit.dataRoot must be absolute and relativePath must be safe",
    };
  }
  const marker =
    typeof compressionRaw.marker === "string" && compressionRaw.marker
      ? compressionRaw.marker
      : DEFAULT_MARKER;
  return {
    ok: true,
    config: {
      enabled: true,
      perRequest: {
        maxInputTokens,
        hardCapTokens,
        reservedReplyTokens,
      },
      trimming: { enabled: trimmingRaw.enabled !== false },
      compression: { enabled: compressionRaw.enabled !== false, marker },
      routing: { defaultModel, cheapModel, allowedModels },
      shared: { requested: sharedRequested },
      audit,
      unknownUsage: "reject",
    },
  };
}

/** CJK-aware deterministic estimate; same algorithm as the public budget guard. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let word = 0;
  let other = 0;
  for (const char of text) {
    if (char.codePointAt(0)! >= 0x2e80) cjk++;
    else if (/[0-9A-Za-z]/.test(char)) word++;
    else other++;
  }
  return cjk + Math.ceil(word / 4) + Math.ceil(other / 8);
}

const TOOL_PART_TYPES = new Set([
  "tool_use",
  "tool_result",
  "server_tool_use",
  "function_call",
  "function_call_output",
]);

const KNOWN_OPAQUE_PART_TYPES = new Set([
  "thinking",
  "redacted_thinking",
  ...TOOL_PART_TYPES,
]);

const UNKNOWN_PART_TYPES = new Set([
  "image",
  "image_url",
  "input_image",
  "file",
  "input_file",
  "audio",
  "input_audio",
  "document",
]);

function inspectPart(part: unknown, where: string): string | null {
  if (!isRecord(part)) return `${where}: non-object content part`;
  const type = typeof part.type === "string" ? part.type : "";
  if (UNKNOWN_PART_TYPES.has(type)) return `${where}: unsupported ${type}`;
  if (type === "text" || type === "input_text" || type === "output_text") {
    if (typeof part.text !== "string") return `${where}: text part without string text`;
    return null;
  }
  // Only protocol-owned content containers are traversed. Tool arguments,
  // arbitrary JSON text, thinking data and signatures remain opaque.
  if (type === "tool_result") return inspectToolContent(part.content, `${where}.content`);
  if (type === "function_call_output") {
    return inspectToolContent(part.output, `${where}.output`);
  }
  if (KNOWN_OPAQUE_PART_TYPES.has(type)) return null;
  return `${where}: unsupported content type ${type || "<empty>"}`;
}

/** Structured tool JSON is data, not a content tree. Only arrays/typed blocks
 * occupy the protocol content-container position and require recursive checks. */
function inspectToolContent(content: unknown, where: string): string | null {
  if (isRecord(content) && typeof content.type !== "string") return null;
  if (isRecord(content)) return inspectPart(content, where);
  return inspectContent(content, where);
}

function inspectContent(content: unknown, where: string): string | null {
  if (content === undefined || content === null) return null;
  if (typeof content === "string") return null;
  if (!Array.isArray(content)) return `${where}: content must be a string or array`;
  for (let i = 0; i < content.length; i++) {
    const issue = inspectPart(content[i], `${where}[${i}]`);
    if (issue) return issue;
  }
  return null;
}

function inspectMessage(message: unknown, where: string): string | null {
  if (!isRecord(message)) return `${where}: message must be an object`;
  const issue = inspectContent(message.content, `${where}.content`);
  if (issue) return issue;
  if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) {
    return `${where}.tool_calls: must be an array`;
  }
  return null;
}

/**
 * OpenAI Responses input items are not all messages: top-level input_image,
 * input_file and input_audio have no content field. Inspect the item type first
 * so those fail closed instead of being estimated from JSON length.
 */
function inspectResponseItem(item: unknown, where: string): string | null {
  if (!isRecord(item)) return `${where}: item must be an object`;
  const type = typeof item.type === "string" ? item.type : "";
  if (UNKNOWN_PART_TYPES.has(type)) return `${where}: unsupported ${type}`;
  if (TOOL_PART_TYPES.has(type)) return inspectPart(item, where);
  if (type === "reasoning") return null;
  if (type === "message" || type === "") {
    return inspectContent(item.content, `${where}.content`);
  }
  if (type === "input_text" || type === "output_text" || type === "text") {
    if (typeof item.text !== "string") return `${where}: text item without string text`;
    return null;
  }
  return `${where}: unsupported input item type ${type}`;
}

export function estimateRequestTokens(
  body: Record<string, unknown>,
  protocol: CostGuardWireProtocol,
): CostGuardTokenEstimate {
  if (!isRecord(body)) {
    return { ok: false, code: "costguard_usage_unknown", detail: "body must be an object" };
  }
  if (protocol === "openai-responses") {
    const input = body.input;
    if (typeof input === "string") {
      // ok: a single string input
    } else if (Array.isArray(input)) {
      for (let i = 0; i < input.length; i++) {
        const issue = inspectResponseItem(input[i], `input[${i}]`);
        if (issue) return { ok: false, code: "costguard_usage_unknown", detail: issue };
      }
    } else {
      return {
        ok: false,
        code: "costguard_usage_unknown",
        detail: "input must be a string or an array of items",
      };
    }
  } else {
    const messages = body.messages;
    if (!Array.isArray(messages)) {
      return {
        ok: false,
        code: "costguard_usage_unknown",
        detail: "messages must be an array",
      };
    }
    for (let i = 0; i < messages.length; i++) {
      const issue = inspectMessage(messages[i], `messages[${i}]`);
      if (issue) return { ok: false, code: "costguard_usage_unknown", detail: issue };
    }
  }
  if (protocol === "anthropic" && body.system !== undefined) {
    if (typeof body.system === "string") {
      // ok
    } else if (Array.isArray(body.system)) {
      for (let i = 0; i < body.system.length; i++) {
        const issue = inspectPart(body.system[i], `system[${i}]`);
        if (issue) return { ok: false, code: "costguard_usage_unknown", detail: issue };
      }
    } else {
      return {
        ok: false,
        code: "costguard_usage_unknown",
        detail: "system must be a string or an array of text parts",
      };
    }
  }
  const serialized = JSON.stringify(body);
  if (typeof serialized !== "string") {
    return { ok: false, code: "costguard_usage_unknown", detail: "body is not JSON-serializable" };
  }
  return { ok: true, tokens: estimateTokens(serialized) };
}

function cloneBody(body: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
}

function arrayField(body: Record<string, unknown>, protocol: CostGuardWireProtocol): unknown[] {
  const field = protocol === "openai-responses" ? "input" : "messages";
  const value = body[field];
  return Array.isArray(value) ? value : [];
}

function setArrayField(
  body: Record<string, unknown>,
  protocol: CostGuardWireProtocol,
  value: unknown[],
): void {
  const field = protocol === "openai-responses" ? "input" : "messages";
  body[field] = value;
}

function roleOf(message: unknown): string {
  return isRecord(message) && typeof message.role === "string" ? message.role : "";
}

function hasToolPart(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) => isRecord(part) && TOOL_PART_TYPES.has(typeof part.type === "string" ? part.type : ""),
  );
}

function hasTools(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.role === "tool" || Boolean(value.tool_calls) || Boolean(value.function_call)) return true;
  if (TOOL_PART_TYPES.has(typeof value.type === "string" ? value.type : "")) return true;
  return hasToolPart(value.content);
}

/**
 * Refuse to trim any tool-bearing history. This is intentionally stricter than
 * turn splitting: an orphan tool_result/function_call_output is worse than an
 * over-budget rejection.
 */
function trimOldTurns(
  body: Record<string, unknown>,
  protocol: CostGuardWireProtocol,
  limit: number,
): { trimmedMessages: number; trimmedTokens: number } {
  const messages = arrayField(body, protocol);
  const lastUser = messages.map((m) => roleOf(m)).lastIndexOf("user");
  if (lastUser <= 0 || messages.some(hasTools)) {
    return { trimmedMessages: 0, trimmedTokens: 0 };
  }
  const starts = messages
    .map((m, i) => (roleOf(m) === "user" && i < lastUser ? i : -1))
    .filter((i) => i >= 0);
  if (starts.length === 0) return { trimmedMessages: 0, trimmedTokens: 0 };

  const before = estimateRequestTokens(body, protocol);
  const beforeTokens = before.ok ? before.tokens : 0;
  const drop = new Set<number>();
  for (let n = 0; n < starts.length; n++) {
    const start = starts[n];
    const end = starts[n + 1] ?? lastUser;
    for (let i = start; i < end; i++) {
      const role = roleOf(messages[i]);
      if (role !== "system" && role !== "developer") drop.add(i);
    }
    const candidate = messages.filter((_, i) => !drop.has(i));
    setArrayField(body, protocol, candidate);
    const after = estimateRequestTokens(body, protocol);
    if (after.ok && after.tokens <= limit) break;
  }
  const finalMessages = arrayField(body, protocol);
  const after = estimateRequestTokens(body, protocol);
  return {
    trimmedMessages: Math.max(0, messages.length - finalMessages.length),
    trimmedTokens: Math.max(0, beforeTokens - (after.ok ? after.tokens : beforeTokens)),
  };
}

function compressText(text: string, keep: number, marker: string): string {
  const chars = Array.from(text);
  if (chars.length <= keep) return text;
  return chars.slice(0, keep).join("") + "\n" + marker;
}

function compressMessage(message: unknown, keep: number, marker: string): unknown {
  if (!isRecord(message)) return message;
  if (typeof message.content === "string") {
    return { ...message, content: compressText(message.content, keep, marker) };
  }
  if (Array.isArray(message.content)) {
    return {
      ...message,
      content: message.content.map((part) => {
        if (!isRecord(part)) return part;
        if (
          (part.type === "text" || part.type === "input_text" || part.type === "output_text") &&
          typeof part.text === "string"
        ) {
          return { ...part, text: compressText(part.text, keep, marker) };
        }
        return part;
      }),
    };
  }
  return message;
}

function compressLastUser(
  body: Record<string, unknown>,
  protocol: CostGuardWireProtocol,
  limit: number,
  marker: string,
): boolean {
  const messages = arrayField(body, protocol);
  const index = messages.map((m) => roleOf(m)).lastIndexOf("user");
  if (index < 0) return false;
  const original = messages[index];
  if (!isRecord(original)) return false;
  const originalTokens = estimateRequestTokens(body, protocol);
  if (!originalTokens.ok) return false;
  let low = 0;
  let high = JSON.stringify(original).length;
  let best: unknown = compressMessage(original, 0, marker);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = compressMessage(original, mid, marker);
    const next = [...messages];
    next[index] = candidate;
    setArrayField(body, protocol, next);
    const estimate = estimateRequestTokens(body, protocol);
    if (estimate.ok && estimate.tokens <= limit) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const finalMessages = [...arrayField(body, protocol)];
  finalMessages[index] = best;
  setArrayField(body, protocol, finalMessages);
  const after = estimateRequestTokens(body, protocol);
  return after.ok && after.tokens < originalTokens.tokens;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function scopeDigest(tenantId: string, keyId: string): string {
  return digest(`${tenantId}\u0000${keyId}`);
}

function declaredReplyTokens(
  body: Record<string, unknown>,
  protocol: CostGuardWireProtocol,
  configuredReserve: number,
): number {
  const raw =
    protocol === "anthropic"
      ? body.max_tokens
      : protocol === "openai-responses"
        ? body.max_output_tokens
        : body.max_completion_tokens ?? body.max_tokens;
  const declared = typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
  return Math.max(configuredReserve, declared);
}

function effectiveLimit(
  config: CostGuardEquivalenceConfig,
  body: Record<string, unknown>,
  protocol: CostGuardWireProtocol,
): { limit: number; replyTokens: number } {
  const replyTokens = declaredReplyTokens(body, protocol, config.perRequest.reservedReplyTokens);
  return {
    limit: Math.min(config.perRequest.maxInputTokens, config.perRequest.hardCapTokens - replyTokens),
    replyTokens,
  };
}

function sanitizeLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, MAX_MODEL_LABEL_CHARS);
}

function openAuditFile(target: string, maxBytes: number): number {
  const flags =
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd = openSync(target, flags, 0o600);
  let stat = fstatSync(fd);
  if (stat.size >= maxBytes) {
    closeSync(fd);
    renameSync(target, `${target}.1`);
    fd = openSync(target, flags, 0o600);
    stat = fstatSync(fd);
  }
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    closeSync(fd);
    throw new CostGuardAuditError("audit_file_unsafe");
  }
  return fd;
}

function auditAppend(config: CostGuardEquivalenceConfig, record: CostGuardAttemptRecord): void {
  if (!config.audit.required && !config.audit.dataRoot) return;
  if (!config.audit.dataRoot || !isAbsolute(config.audit.dataRoot)) {
    throw new CostGuardAuditError("audit_scope_required");
  }
  const root = resolve(config.audit.dataRoot);
  let rootReal: string;
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootReal = realpathSync(root);
    rootStat = lstatSync(root);
  } catch {
    throw new CostGuardAuditError("audit_scope_invalid");
  }
  if (root === sep || rootReal !== root || !rootStat.isDirectory()) {
    throw new CostGuardAuditError("audit_scope_invalid");
  }
  const rel = config.audit.relativePath;
  if (!safeRelativePath(rel)) throw new CostGuardAuditError("audit_path_invalid");
  const target = resolve(root, rel);
  if (relative(root, target).startsWith("..") || target === root) {
    throw new CostGuardAuditError("audit_path_escape");
  }
  const pieces = rel.split("/");
  let parent = root;
  for (const part of pieces.slice(0, -1)) {
    parent = join(parent, part);
    try {
      mkdirSync(parent, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new CostGuardAuditError("audit_mkdir_failed");
      }
    }
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(parent) !== parent) {
      throw new CostGuardAuditError("audit_symlink");
    }
  }
  const payload = JSON.stringify({
    schema: "f2-costguard-attempt/v1",
    at: new Date().toISOString(),
    attempt: record.attempt,
    decision: record.decision,
    reason: sanitizeLabel(record.reason),
    protocol: record.protocol,
    mode: record.mode,
    requestDigest: digest(record.requestId),
    scopeDigest: scopeDigest(record.tenantId, record.keyId),
    requestedModel: sanitizeLabel(record.requestedModel),
    routedModel: sanitizeLabel(record.routedModel),
    inputTokensBefore: record.inputTokensBefore,
    inputTokensAfter: record.inputTokensAfter,
    limitTokens: record.limitTokens,
    trimmedMessages: record.trimmedMessages,
    trimmedTokens: record.trimmedTokens,
    estimateOnly: true,
  });
  const bytes = Buffer.from(payload + "\n");
  if (bytes.length > MAX_AUDIT_RECORD_BYTES) {
    throw new CostGuardAuditError("audit_record_too_large");
  }
  const fd = openAuditFile(target, config.audit.maxBytes);
  try {
    let written = 0;
    while (written < bytes.length) {
      const n = writeSync(fd, bytes, written, bytes.length - written);
      if (n <= 0) throw new CostGuardAuditError("audit_write_stalled");
      written += n;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function recordCostGuardAttempt(
  config: CostGuardEquivalenceConfig,
  record: CostGuardAttemptRecord,
): void {
  auditAppend(config, record);
}

function rejectResult(
  body: Record<string, unknown>,
  model: string,
  mode: CostGuardEquivalenceMode,
  reason: string,
  tokens: number,
  limit: number,
  auditRequired: boolean,
): CostGuardEquivalenceResult {
  const attempt: BudgetGuardAttempt = {
    action: "rejected",
    inputTokensBefore: tokens,
    inputTokensAfter: tokens,
    limitTokens: Math.max(0, limit),
    reason,
  };
  return {
    body,
    model,
    mode,
    route: "default",
    rejected: true,
    rejectReason: reason,
    attempts: [attempt],
    decision: "rejected",
    inputTokensBefore: tokens,
    inputTokensAfter: tokens,
    limitTokens: Math.max(0, limit),
    trimmedMessages: 0,
    trimmedTokens: 0,
    estimateOnly: true,
    auditRequired,
  };
}

export function applyCostGuardEquivalence(
  input: CostGuardEquivalenceInput,
): CostGuardEquivalenceResult {
  const wireModel = typeof input.body.model === "string" ? input.body.model : "";
  const requestedModel = input.modelSelection?.requestedModel ?? wireModel;
  const auditRequired = input.auditRequired !== false;
  const config = input.config;
  if (!config) {
    return rejectResult(
      input.body,
      requestedModel,
      input.mode,
      input.configError ?? "costguard_equivalence_config_missing",
      0,
      0,
      auditRequired,
    );
  }
  if (auditRequired && (!config.audit.dataRoot || !isAbsolute(config.audit.dataRoot))) {
    return rejectResult(
      input.body,
      requestedModel,
      input.mode,
      "costguard_audit_config_missing",
      0,
      0,
      auditRequired,
    );
  }
  if (config.shared.requested) {
    const reason = "COSTGUARD_SHARED_BUDGET_UNSUPPORTED";
    const rejected = rejectResult(
      input.body,
      requestedModel,
      input.mode,
      reason,
      0,
      0,
      auditRequired,
    );
    // A denied shared-budget request is still a decision that must be auditable.
    if (auditRequired) {
      try {
        recordCostGuardAttempt(config, {
          attempt: "denied",
          decision: "rejected",
          reason,
          protocol: input.protocol,
          mode: input.mode,
          requestedModel,
          routedModel: requestedModel,
          inputTokensBefore: 0,
          inputTokensAfter: 0,
          limitTokens: 0,
          trimmedMessages: 0,
          trimmedTokens: 0,
          requestId: input.requestId,
          tenantId: input.tenantId,
          keyId: input.keyId,
        });
      } catch {
        return rejectResult(
          input.body,
          requestedModel,
          input.mode,
          "costguard_audit_failed",
          0,
          0,
          auditRequired,
        );
      }
    }
    return rejected;
  }
  const selection = input.modelSelection
    ? selectCostGuardModel(config, input.modelSelection.model, "pre", input.allowedModels)
    : selectCostGuardModel(config, requestedModel, input.mode, input.allowedModels, input.allowModelReroute);
  if (!selection.ok) {
    return rejectResult(input.body, requestedModel, input.mode, selection.code, 0, 0, auditRequired);
  }
  if (input.modelSelection && wireModel !== selection.model) {
    return rejectResult(input.body, requestedModel, input.mode, "costguard_model_selection_changed", 0, 0, auditRequired);
  }

  const { limit } = effectiveLimit(config, input.body, input.protocol);
  if (limit <= 0) {
    return rejectResult(
      input.body,
      requestedModel,
      input.mode,
      "costguard_reply_reservation_exceeds_hard_cap",
      0,
      0,
      auditRequired,
    );
  }

  const working = cloneBody(input.body);
  const beforeEstimate = estimateRequestTokens(working, input.protocol);
  if (!beforeEstimate.ok) {
    return rejectResult(
      working,
      requestedModel,
      input.mode,
      beforeEstimate.code,
      0,
      limit,
      auditRequired,
    );
  }
  const before = beforeEstimate.tokens;
  const model = selection.model;
  working.model = model;
  let trimmedMessages = 0;
  let trimmedTokens = 0;
  let compressed = false;
  const routed = model !== requestedModel;

  if (input.mode !== "cheap") {
    if (before > limit && config.trimming.enabled) {
      const trimmed = trimOldTurns(working, input.protocol, limit);
      trimmedMessages = trimmed.trimmedMessages;
      trimmedTokens = trimmed.trimmedTokens;
    }
    const afterTrim = estimateRequestTokens(working, input.protocol);
    if (afterTrim.ok && afterTrim.tokens > limit && config.compression.enabled) {
      compressed = compressLastUser(working, input.protocol, limit, config.compression.marker);
    }
  }

  const finalEstimate = estimateRequestTokens(working, input.protocol);
  if (!finalEstimate.ok) {
    return rejectResult(
      working,
      model,
      input.mode,
      finalEstimate.code,
      before,
      limit,
      auditRequired,
    );
  }
  const after = finalEstimate.tokens;
  if (after > limit) {
    const rejected = rejectResult(
      working,
      model,
      input.mode,
      "costguard_hard_cap_exceeded",
      before,
      limit,
      auditRequired,
    );
    rejected.inputTokensAfter = after;
    rejected.attempts[0].inputTokensAfter = after;
    return rejected;
  }

  const decision: CostGuardEquivalenceResult["decision"] = routed
    ? "routed"
    : compressed
      ? "compressed"
      : trimmedMessages > 0
        ? "trimmed"
        : "passthrough";
  const reason = routed
    ? (input.mode === "cheap" ? "cheap_model_selected" : "explicit_policy_model_reroute")
    : compressed
      ? "marked_text_compression"
      : trimmedMessages > 0
        ? "old_complete_turns_removed"
        : "within_budget";
  const attemptAction: BudgetGuardAction = routed
    ? "rerouted"
    : compressed
      ? "compressed"
      : trimmedMessages > 0
        ? "trimmed"
        : "passthrough";
  const attempts: BudgetGuardAttempt[] = [
    {
      action: attemptAction,
      inputTokensBefore: before,
      inputTokensAfter: after,
      limitTokens: limit,
      reason,
      ...(model !== requestedModel
        ? { originalModel: requestedModel, routedModel: model }
        : {}),
    },
  ];

  return {
    body: working,
    model,
    mode: input.mode,
    route: "default",
    rejected: false,
    attempts,
    decision,
    inputTokensBefore: before,
    inputTokensAfter: after,
    limitTokens: limit,
    trimmedMessages,
    trimmedTokens,
    estimateOnly: true,
    auditRequired,
    attemptRecord: {
      decision,
      reason,
      protocol: input.protocol,
      mode: input.mode,
      requestedModel,
      routedModel: model,
      inputTokensBefore: before,
      inputTokensAfter: after,
      limitTokens: limit,
      trimmedMessages,
      trimmedTokens,
      requestId: input.requestId,
      tenantId: input.tenantId,
      keyId: input.keyId,
    },
  };
}
