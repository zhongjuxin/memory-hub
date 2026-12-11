/** Shared fail-closed terminal recognition and durable real-Core turn receipts. */
import { createHash, randomUUID } from "node:crypto";
import { TdaiClient, TdaiRequestError } from "./client.js";
import type { TdaiIdentity, TdaiMessage } from "./types.js";
import { withCaptureRequest, captureLeaseForRequest, captureOperationId, captureContinuation, withSessionStatusHeaders, type CaptureLease } from "../capture-consent.js";
import { currentClientSignal } from "../client-abort.js";

export interface TurnOutcome { upstreamOk: boolean; streamFailed: boolean; contentLength: number; toolCallCount: number }
export function shouldPersistSuccessfulTurn(input: TurnOutcome): boolean {
  return input.upstreamOk && !input.streamFailed && (input.contentLength > 0 || input.toolCallCount > 0);
}
export type TurnProtocol = "anthropic" | "responses" | "openai-chat";
type Tool = { id: string; name: string; arguments: string };
const MAX_BYTES = 4 * 1024 * 1024;

// Parse protocol-native terminal markers, not just HTTP 200 or buffered text.
export function classifyTurn(protocol: TurnProtocol, status: number, wire: string, sse: boolean) {
  let text = "", tools: Tool[] = [], usage: Record<string, unknown> = {}, terminal = false, failed = false, malformed = false;
  const addTools = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const raw of items) {
      const t = raw as Record<string, any>;
      if (t.type === "tool_use") tools.push({ id: t.id, name: t.name, arguments: JSON.stringify(t.input ?? {}) });
      else if (t.type === "function_call") tools.push({ id: t.call_id || t.id, name: t.name, arguments: t.arguments || "{}" });
      else if (t.function) tools.push({ id: t.id, name: t.function.name, arguments: t.function.arguments || "{}" });
    }
  };
  const take = (obj: Record<string, any>) => {
    if (obj.error || ["error", "response.failed", "response.incomplete"].includes(obj.type)) failed = true;
    const u = obj.usage || obj.message?.usage || obj.response?.usage;
    if (u && typeof u === "object") Object.assign(usage, u);
    if (protocol === "anthropic") {
      if (!sse) {
        terminal = obj.type === "message" && ["end_turn", "tool_use", "stop_sequence"].includes(obj.stop_reason);
        text = (obj.content || []).filter((x: any) => x.type === "text").map((x: any) => x.text || "").join("\n"); addTools(obj.content);
      } else {
        if (obj.type === "content_block_start" && obj.content_block?.type === "tool_use") { addTools([obj.content_block]); tools[tools.length - 1].arguments = ""; }
        if (obj.delta?.type === "text_delta") text += obj.delta.text || "";
        if (obj.delta?.type === "input_json_delta" && tools.length) tools[tools.length - 1].arguments += obj.delta.partial_json || "";
        if (obj.type === "message_delta" && obj.delta?.stop_reason && !["end_turn", "tool_use", "stop_sequence"].includes(obj.delta.stop_reason)) failed = true;
        if (obj.type === "message_stop") terminal = true;
      }
    } else if (protocol === "responses") {
      const response = sse ? obj.response : obj;
      if (response && (!sse || obj.type === "response.completed")) {
        terminal = response.status === "completed";
        if (response.status === "incomplete" || response.status === "failed") failed = true;
        text = (response.output || []).flatMap((x: any) => x.content || []).filter((x: any) => x.type === "output_text").map((x: any) => x.text || "").join("\n");
        addTools(response.output);
      }
    } else {
      const choice = obj.choices?.[0];
      if (choice) {
        const m = sse ? choice.delta : choice.message;
        text += typeof m?.content === "string" ? m.content : "";
        if (!sse) { addTools(m?.tool_calls); terminal = ["stop", "tool_calls", "function_call"].includes(choice.finish_reason); }
        else {
          for (const t of m?.tool_calls || []) {
            const i = t.index ?? 0;
            tools[i] ??= { id: "", name: "", arguments: "" };
            tools[i].id += t.id || ""; tools[i].name += t.function?.name || ""; tools[i].arguments += t.function?.arguments || "";
          }
          if (["length", "content_filter"].includes(choice.finish_reason)) failed = true;
        }
      }
    }
  };
  try {
    if (!sse) take(JSON.parse(wire));
    else for (const frame of wire.replace(/\r\n/g, "\n").split(/\n\n/)) {
      const data = frame.split("\n").filter(x => x.startsWith("data:")).map(x => x.slice(5).trimStart()).join("\n");
      if (!data) continue;
      if (data === "[DONE]") { if (protocol === "openai-chat") terminal = true; continue; }
      try { take(JSON.parse(data)); } catch { malformed = true; }
    }
  } catch { malformed = true; }
  tools = tools.filter(t => t && t.id && t.name);
  for (const tool of tools) {
    if (!tool.arguments) tool.arguments = "{}";
    try { JSON.parse(tool.arguments); } catch { malformed = true; }
  }
  usage = Object.fromEntries(Object.entries(usage).filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v >= 0));
  const known = (typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number")
    || (typeof usage.prompt_tokens === "number" && typeof usage.completion_tokens === "number");
  const outcome = status < 200 || status >= 300 ? "http_error" : failed ? "sse_error" : malformed || !terminal ? "truncated" : !text.trim() && !tools.length ? "empty" : "success";
  return { outcome, usage_unknown: !known, ...(known ? { usage } : {}), text, tool_calls: tools };
}

interface TurnState {
  client: TdaiClient; identity: TdaiIdentity; base: Record<string, unknown>; user: TdaiMessage | null;
  protocol: TurnProtocol; status: number; sse: boolean; wire: string; bytes: number; oversized: boolean;
  finished: boolean; end?: Promise<void>; lease: CaptureLease | null;
}
const turns = new WeakMap<object, TurnState>();
const originals = new WeakMap<object, string>();

export async function claimProxyTurn(c: any, client: TdaiClient | null, identity: TdaiIdentity | null,
  user: TdaiMessage | null, protocol: TurnProtocol, requestBody: unknown): Promise<Response | null> {
  if (!client || !client.canRecordTurns()) return null;
  // Enabled memory may never silently drop identity and call the model anyway.
  if (!identity?.userKey) return new Response(JSON.stringify({ error: "TRUSTED_TURN_IDENTITY_REQUIRED" }), { status: 403 });
  const supplied = c.req.header("x-tdai-operation-id") || c.req.header("idempotency-key");
  if (supplied && !/^[A-Za-z0-9._:-]{8,200}$/.test(supplied)) return new Response(JSON.stringify({ error: "INVALID_OPERATION_ID" }), { status: 400 });
  const operation_id = supplied || captureOperationId();
  // Hash original client payload, not injected history or mutable turn counters.
  const base = { operation_id, request_hash: createHash("sha256").update(JSON.stringify({ protocol, body: originals.get(c) ?? JSON.stringify(requestBody) })).digest("hex"), protocol };
  try {
    const claim = await client.turnReceipt(identity, "claim", base);
    if (claim.state !== "CLAIMED") throw new Error("INVALID_CLAIM_RECEIPT");
  } catch (error) {
    return new Response(JSON.stringify({ error: error instanceof TdaiRequestError ? error.reason : "TURN_CLAIM_UNAVAILABLE" }),
      { status: error instanceof TdaiRequestError ? error.status : 503, headers: { "content-type": "application/json" } });
  }
  client.receiptManaged = true;
  const lease = captureLeaseForRequest();
  // Use the pre-injection current human input, never a later mutated archive
  // context (Responses preparation may insert memory into input arrays).
  const currentUser = lease?.currentUser();
  const state: TurnState = { client, identity, base, user: currentUser ? { role: "user", content: currentUser } : user,
    protocol, status: 0, sse: false, wire: "", bytes: 0, oversized: false, finished: false, lease };
  turns.set(c, state);
  c.req.raw.signal.addEventListener("abort", () => { state.client.receiptCancelled = true; void finishTurn(state, "cancelled").catch(() => {}); }, { once: true });
  // The request-scoped ALS signal is the actual downstream disconnect signal
  // used by the rest of the pipeline; listen to it as well so a cancellation
  // that only reaches the ALS still finalizes the claim.
  currentClientSignal()?.addEventListener("abort", () => { state.client.receiptCancelled = true; void finishTurn(state, "cancelled").catch(() => {}); }, { once: true });
  return null;
}
function finishTurn(state: TurnState, forced?: string): Promise<void> {
  if (state.end) return state.end;
  state.finished = true;
  const parsed = classifyTurn(state.protocol, state.status, state.wire, state.sse);
  const outcome = forced || (state.oversized ? "truncated" : parsed.outcome);
  const assistant = parsed.text.trim() || (parsed.tool_calls.length ? JSON.stringify({ tool_calls: parsed.tool_calls }) : "");
  state.end = (async () => {
    // Completion failure is a capture/metadata failure, never a chat 403 or a
    // replay of the model. Revalidate at EOF, not only at the request start.
    const headers = outcome === "success" && state.lease?.matchesIdentity(state.identity)
      ? await state.lease.headers("l0") : null;
    const metadata = { ...state.base, outcome, upstream_status: state.status,
      usage_unknown: parsed.usage_unknown, ...(parsed.usage ? { usage: parsed.usage } : {}) };
    await state.client.turnReceipt(state.identity, "complete", { ...metadata,
      ...(headers ? { tool_calls: parsed.tool_calls,
        ...(state.user ? { messages: [state.user, { role: "assistant", content: assistant }] } : {}) } : {}) }, headers ?? undefined,
      // Terminal metadata is durable work: it must not inherit the cancelled
      // request signal, or the claim would be left without an outcome.
      { durableFinalize: true });
  })().catch(() => { /* UNKNOWN stays durable; normal chat remains successful. */ });
  return state.end;
}

/** Wrap only the final client-facing response: EOF commits, cancel never does. */
export function withProxyTurnReceipt(c: any, run: () => Promise<Response>): Promise<Response> {
  return withCaptureRequest(c.req.header("x-tdai-operation-id") || c.req.header("idempotency-key"),
    async () => withSessionStatusHeaders(await withProxyTurnReceiptInner(c, run)));
}
async function withProxyTurnReceiptInner(c: any, run: () => Promise<Response>): Promise<Response> {
  // Cache the original representation before runner mutations/injection.
  try { originals.set(c, JSON.stringify(await c.req.json())); } catch {}
  let response: Response;
  try { response = await run(); }
  catch (error) { const state = turns.get(c); if (state) await finishTurn(state, "unknown").catch(() => {}); throw error; }
  const state = turns.get(c);
  if (!state) {
    // Skill/trace may be authorized while L0 recording is disabled. Preserve
    // their exact frame too, rather than depending on the consumer's ALS.
    if (!response.body) return response;
    const continuation = captureContinuation();
    const reader = response.body.getReader();
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) { return continuation(async () => {
        try { const next = await reader.read(); if (next.done) controller.close(); else controller.enqueue(next.value); }
        catch (error) { controller.error(error); }
      }); },
      cancel(reason) { return continuation(() => reader.cancel(reason)); },
    }), { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  state.status = response.status;
  state.sse = (response.headers.get("content-type") || "").includes("text/event-stream");
  const headers = new Headers(response.headers); headers.set("x-tdai-operation-id", String(state.base.operation_id));
  if (!response.body) { await finishTurn(state, response.ok ? "empty" : "http_error"); return new Response(null, { status: response.status, headers }); }
  const reader = response.body.getReader(); const decoder = new TextDecoder();
  const continuation = captureContinuation();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { return continuation(async () => {
      try {
        const { done, value } = await reader.read();
        if (done) { state.wire += decoder.decode(); await finishTurn(state); controller.close(); return; }
        state.bytes += value.byteLength;
        if (state.bytes <= MAX_BYTES) state.wire += decoder.decode(value, { stream: true }); else state.oversized = true;
        controller.enqueue(value);
      } catch (error) { await finishTurn(state, "truncated").catch(() => {}); controller.error(error); }
    }); },
    cancel(reason) { return continuation(async () => {
      state.client.receiptCancelled = true;
      // Stop draining the upstream response first; the terminal metadata write
      // then runs on its own bounded (non-cancelled) channel.
      void reader.cancel(reason).catch(() => {});
      await finishTurn(state, "cancelled");
    }); },
  });
  return new Response(body, { status: response.status, headers });
}
