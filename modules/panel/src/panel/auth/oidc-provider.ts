import { createHash, randomBytes } from 'node:crypto';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import type { ExternalIdentity, RedirectOAuth2Provider } from './types.js';

export interface OidcConfig {
  enabled: boolean;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  clientId: string;
  redirectUri: string;
  /** Confidential clients use client_secret_basic; empty means a public PKCE client. */
  clientSecret?: string;
  /** In-memory loopback fixtures only. Not exposed through environment configuration. */
  allowLoopbackHttpForTests?: boolean;
}

export class OidcProtocolError extends Error {
  constructor() { super('OIDC protocol validation failed'); }
}

const MAX_RESPONSE_BYTES = 128 * 1024;
const TIMEOUT_MS = 5000;

/** No discovery, userinfo, token-supplied key URLs, redirects, or dynamic endpoints. */
export class OidcProvider implements RedirectOAuth2Provider {
  readonly id = 'oidc';
  readonly type = 'oidc' as const;
  readonly kind = 'redirect-oauth2' as const;
  readonly displayName = 'OpenID Connect';
  readonly authProviderDomain: string;
  readonly config: Readonly<OidcConfig>;

  constructor(config: OidcConfig) {
    this.config = Object.freeze({ ...config });
    try {
      const issuer = this.trustedUrl(config.issuer);
      for (const value of [config.authorizationEndpoint, config.tokenEndpoint, config.jwksUri]) {
        if (this.trustedUrl(value).origin !== issuer.origin) throw new OidcProtocolError();
      }
      const redirect = this.trustedUrl(config.redirectUri);
      if (redirect.pathname !== '/api/v1/auth/idp/oidc/callback') throw new OidcProtocolError();
      if (!config.clientId || config.clientId.length > 512 || /[\s\p{Cc}]/u.test(config.clientId)) {
        throw new OidcProtocolError();
      }
    } catch { throw new OidcProtocolError(); }
    // A changed issuer/client cannot reuse bindings from an old deployment configuration.
    this.authProviderDomain = `oidc:${createHash('sha256').update(JSON.stringify([config.issuer, config.clientId])).digest('hex')}`;
  }

  private trustedUrl(value: string): URL {
    const url = new URL(value);
    const loopback = this.config.allowLoopbackHttpForTests === true &&
      ['127.0.0.1', '[::1]'].includes(url.hostname) && url.protocol === 'http:';
    if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash ||
        value !== url.href) throw new OidcProtocolError();
    return url;
  }

  buildLoginUrl(_callbackUrl: string): string { throw new OidcProtocolError(); }
  buildLogoutUrl(_returnTo: string): string { throw new OidcProtocolError(); }

  async prepareAuthorize(input: { state: string; redirectUri: string; nonce: string }) {
    if (input.redirectUri !== this.config.redirectUri || !input.state || !input.nonce) throw new OidcProtocolError();
    const codeVerifier = randomBytes(32).toString('base64url');
    const url = new URL(this.config.authorizationEndpoint);
    const params = {
      response_type: 'code', client_id: this.config.clientId, redirect_uri: this.config.redirectUri,
      scope: 'openid', state: input.state, nonce: input.nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return { url: url.href, codeVerifier };
  }

  private async json(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const response = await fetch(url, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: 'application/json', ...init.headers },
    });
    if (!response.ok || !response.body || !/^(application\/json|application\/jwk-set\+json)(;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      throw new OidcProtocolError();
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new OidcProtocolError();
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OidcProtocolError();
    return value as Record<string, unknown>;
  }

  async authenticateFromCallback(input: {
    code: string; redirectUri: string; codeVerifier: string; expectedNonce: string;
  }): Promise<ExternalIdentity | null> {
    try {
      if (input.redirectUri !== this.config.redirectUri || !input.code || input.code.length > 4096 ||
          !/^[A-Za-z0-9_-]{43,128}$/.test(input.codeVerifier) || !input.expectedNonce) throw new OidcProtocolError();
      const body = new URLSearchParams({
        grant_type: 'authorization_code', code: input.code, redirect_uri: this.config.redirectUri,
        code_verifier: input.codeVerifier,
      });
      const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
      if (this.config.clientSecret) {
        const encode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
        headers.Authorization = `Basic ${Buffer.from(`${encode(this.config.clientId)}:${encode(this.config.clientSecret)}`).toString('base64')}`;
      } else body.set('client_id', this.config.clientId);
      const tokens = await this.json(this.config.tokenEndpoint, { method: 'POST', headers, body });
      if (tokens.error || typeof tokens.id_token !== 'string' || tokens.id_token.length > 32768) throw new OidcProtocolError();
      const jwks = await this.json(this.config.jwksUri);
      if (!Array.isArray(jwks.keys) || !jwks.keys.length || jwks.keys.length > 32) throw new OidcProtocolError();
      const { payload, protectedHeader } = await jwtVerify(tokens.id_token, createLocalJWKSet(jwks as unknown as JSONWebKeySet), {
        algorithms: ['RS256', 'ES256'], issuer: this.config.issuer, audience: this.config.clientId,
        requiredClaims: ['iss', 'aud', 'exp', 'iat', 'nonce', 'sub'], clockTolerance: 0,
      });
      const audience = payload.aud;
      if (protectedHeader.jku || protectedHeader.x5u || protectedHeader.jwk ||
          (Array.isArray(audience) && (audience.length === 0 || audience.some((a) => typeof a !== 'string' || !a))) ||
          (Array.isArray(audience) && audience.length > 1 && payload.azp !== this.config.clientId) ||
          (payload.azp !== undefined && payload.azp !== this.config.clientId) ||
          typeof payload.iat !== 'number' || payload.iat > Math.floor(Date.now() / 1000) ||
          typeof payload.exp !== 'number' || payload.exp <= payload.iat ||
          payload.nonce !== input.expectedNonce || typeof payload.sub !== 'string' ||
          !payload.sub.trim() || payload.sub.length > 255 || /[\p{Cc}]/u.test(payload.sub)) throw new OidcProtocolError();
      // Never use email, preferred_username, or userinfo as the account binding key.
      return { providerId: this.id, subject: payload.sub, loginName: payload.sub, claims: {} };
    } catch { throw new OidcProtocolError(); }
  }
}
