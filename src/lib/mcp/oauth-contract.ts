

import { createHash, randomBytes } from 'node:crypto';
import type { ApiKeyScope } from './api-contract';

export const MCP_PATH = '/api/mcp';
export const OAUTH_SCOPES: readonly ApiKeyScope[] = ['read', 'read_write'];
export const CODE_TTL_MS = 10 * 60_000;
export const ACCESS_TOKEN_TTL_MS = 60 * 60_000;
/** A grant with no use (no MCP call, no refresh) for this long is expired. */
export const GRANT_IDLE_MS = 30 * 24 * 60 * 60_000;

const REFRESH_TOKEN_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
/** RFC 7636 code verifier and code challenge alphabet and length. */
export const PKCE_CODE_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export const resourceFor = (origin: string): string => `${origin}${MCP_PATH}`;

/** RFC 9728: where the MCP resource says its authorization server is. */
export function protectedResourceMetadata(origin: string) {
  return {
    resource: resourceFor(origin),
    authorization_servers: [origin],
    scopes_supported: OAUTH_SCOPES,
    bearer_methods_supported: ['header'],
  };
}

/** RFC 8414: the authorization server. Code flow with PKCE S256 only, public clients, dynamic registration. */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    scopes_supported: OAUTH_SCOPES,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) must equal the challenge sent at authorize. */
export function pkceS256Matches(verifier: string, challenge: string): boolean {
  if (!PKCE_CODE_PATTERN.test(verifier)) return false;
  return createHash('sha256').update(verifier).digest('base64url') === challenge;
}

/** Exact string match. No prefix, no normalisation: a trailing slash is a different redirect. */
export const redirectUriAllowed = (registered: readonly string[], requested: string): boolean => registered.includes(requested);

/** Schemes that never carry an OAuth redirect: script, inline data, local files, and non-HTTP network schemes. */
const REDIRECT_SCHEME_BLOCKLIST = ['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:'];

/**
 * Registration takes https; http only on a loopback host (RFC 8252); and a custom app scheme such as `cursor://` for a
 * native public client, which PKCE protects. No fragment. Matching is exact at authorize, never by prefix or wildcard.
 */
export function isRegistrableRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.includes(url.hostname);
  return !REDIRECT_SCHEME_BLOCKLIST.includes(url.protocol);
}

export const isOAuthScope = (value: string): value is ApiKeyScope => (OAUTH_SCOPES as readonly string[]).includes(value);

/** A fresh secret (authorization code or refresh secret): 32 random bytes, base64url. Only its sha256 is stored. */
export const newSecret = (): string => randomBytes(32).toString('base64url');

export const formatRefreshToken = (grantId: string, secret: string): string => `${grantId}.${secret}`;

/** The grant the token names and its secret, or null for anything that is not `<uuid>.<43 base64url>`. */
export function parseRefreshToken(token: string): { grantId: string; secret: string } | null {
  const match = REFRESH_TOKEN_PATTERN.exec(token);
  return match ? { grantId: match[1]!, secret: match[2]! } : null;
}

/** Idle expiry: 30 days since the latest of created_at and last_used_at (MCP calls and refreshes both move it). */
export function grantIdleExpired(row: { created_at: string; last_used_at: string | null }, now: number): boolean {
  const latest = Math.max(Date.parse(row.created_at), row.last_used_at ? Date.parse(row.last_used_at) : 0);
  return now - latest > GRANT_IDLE_MS;
}
