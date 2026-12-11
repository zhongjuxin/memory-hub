import { createHash, timingSafeEqual } from 'node:crypto';

/** Dedicated callback credential, independent from Knowledge API / Core / OIDC keys.
 * Mapping scopes each sender credential to a configured tenant; body.service_id
 * alone is never authorization. Do not log this mapping or put it in a URL.
 */
export interface KnowledgeCallbackAuthConfig {
  tokensByService: Readonly<Record<string, string>>;
}

export function loadKnowledgeCallbackAuthConfig(): KnowledgeCallbackAuthConfig {
  try {
    const raw: unknown = JSON.parse(process.env.PANEL_KNOWLEDGE_CALLBACK_TOKENS_JSON ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { tokensByService: {} };
    const entries = Object.entries(raw);
    if (!entries.length || entries.length > 1000 || entries.some(([id, token]) =>
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id) || typeof token !== 'string' ||
      !/^[\x21-\x7e]{32,512}$/.test(token))) return { tokensByService: {} };
    return { tokensByService: Object.freeze(Object.fromEntries(entries)) };
  } catch {
    // Missing/malformed config must never restore the old unauthenticated route.
    return { tokensByService: {} };
  }
}

/** Compare fixed-length SHA-256 digests in constant time, even for unequal lengths. */
export function verifyKnowledgeCallbackToken(header: string | undefined, token: string): boolean {
  const match = /^Bearer ([\x21-\x7e]{1,512})$/.exec(header ?? '');
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const equal = timingSafeEqual(digest(match?.[1] ?? ''), digest(token));
  return !!match && token.length >= 32 && equal;
}
