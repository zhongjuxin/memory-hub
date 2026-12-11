import type { Context } from 'hono';
import { controlEnvelope } from '../http/envelope.js';

/** Replace, never merge, a stale read's body, cookies and route-specific headers. */
export function discardSensitiveResponse(c: Context, status: 401 | 503 = 401): Response {
  const rejected = c.res;
  // Hono's response setter merges the old response headers, including Set-Cookie.
  // Its finalized c.header() also reconstructs Response with the OLD body. Clear
  // headers and replace the response BEFORE cancellation disturbs that stream;
  // otherwise the first header deletion throws TypeError and becomes a 500.
  // Retain neither ETag/Location nor route cookies.
  for (const name of [...rejected.headers.keys()]) c.header(name, undefined);
  const message = status === 503 ? 'SESSION_VERIFICATION_UNAVAILABLE' : 'SESSION_REQUIRED';
  const response = new Response(JSON.stringify(controlEnvelope(status, message, c.get('reqId') ?? '')), {
    status,
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store' },
  });
  c.res = response;
  // Cancellation may be asynchronous (or the producer may already be locked).
  // Fire and forget only AFTER the stale response is detached from Hono.
  void rejected.body?.cancel().catch(() => {});
  return c.res;
}
