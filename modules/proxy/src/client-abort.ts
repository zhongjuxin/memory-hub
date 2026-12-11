/**
 * Request-scoped client cancellation.
 *
 * The HTTP layer installs one AbortSignal per request; the forward stage reads
 * it through AsyncLocalStorage so every runner (openai-chat, anthropic, codex)
 * observes the same disconnect without widening every function signature.
 * No signal means the caller is not an HTTP request (tests, internal calls).
 */
import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage<AbortSignal>();

export function runWithClientSignal<T>(signal: AbortSignal, fn: () => T): T {
  return store.run(signal, fn);
}

export function currentClientSignal(): AbortSignal | undefined {
  return store.getStore();
}

/**
 * Combine the client signal with an optional timeout. Returns undefined when
 * neither applies so callers keep their previous no-signal behavior.
 */
export function combineForwardSignal(timeoutMs: number | undefined): AbortSignal | undefined {
  const client = store.getStore();
  const timeout = timeoutMs && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  if (client && timeout) return AbortSignal.any([client, timeout]);
  return client ?? timeout;
}

/** Stable marker so cancellation is never mistaken for an ordinary failure. */
export class ClientAbortedError extends Error {
  readonly code = "CLIENT_DISCONNECTED";
  constructor() {
    super("CLIENT_DISCONNECTED");
    this.name = "ClientAbortedError";
  }
}

/** True when this error represents the downstream client going away. */
export function isClientAbortError(error: unknown): boolean {
  if (error instanceof ClientAbortedError) return true;
  // Only the explicit client marker counts. A plain AbortError also comes from
  // forward timeouts (AbortSignal.timeout / controller.abort()), which must keep
  // their normal timeout/degradation semantics.
  const message = (error as { message?: unknown } | null)?.message;
  if (message === "CLIENT_DISCONNECTED") return true;
  return store.getStore()?.aborted === true;
}

/**
 * Throw the stable cancellation error when the current request has been
 * aborted. Call before starting a new outbound call or the next pipeline stage;
 * never downgrade this into a normal degraded result.
 */
export function throwIfClientAborted(): void {
  if (store.getStore()?.aborted) throw new ClientAbortedError();
}

