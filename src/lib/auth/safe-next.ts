/**
 * safe-next.ts - shared open-redirect guard for the post-login `next` redirect.
 *
 * A `next` path is only safe to send the browser to if it is a SAME-ORIGIN
 * absolute path:
 *   - starts with '/'      (relative to our own origin)
 *   - not '//...'          (protocol-relative URL -> a different origin)
 *   - contains no backslash (browsers treat '\' as '/', so '/\evil.com' parses
 *     to https://evil.com/ -> a different origin)
 *   - contains no scheme   ('http:', 'javascript:', 'data:' ...)
 *   - resolves same-origin when parsed the way the browser will (belt-and-
 *     suspenders against any other WHATWG parser quirk, e.g. tab/newline tricks)
 * Anything else falls back to `fallback`.
 *
 * Single source of truth so OAuth entry and callback paths validate the redirect identically.
 */

import { DIRECTIONS } from '@/lib/agents/content-contracts';
import {
  OAUTH_CONNECTED_MARKERS,
  OAUTH_ERROR_MARKERS,
  OAUTH_RETURN_QUERY_KEYS,
  OAUTH_RETURN_TRIGGERS,
  POSTS_WORKSPACE_VIEWS,
  UUID_PATTERN,
} from '@/lib/connections/oauth-return-contract';

/**
 * A fixed sentinel base for the same-origin resolution check. We only care
 * whether `raw` STAYS on the base origin once resolved, so a placeholder origin
 * works regardless of the real deployment origin: a same-origin path resolves to
 * `https://app.invalid/...` (origin unchanged), while anything that escapes
 * (`/\evil.com`, `//evil.com`, `/<tab>/evil.com`) resolves to a different origin.
 */
const SAME_ORIGIN_SENTINEL = 'https://app.invalid';

export function sanitizeNext(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  // Must start with '/' but not '//' (open redirect via protocol-relative URL).
  if (!raw.startsWith('/')) return fallback;
  if (raw.startsWith('//')) return fallback;
  // Backslashes are normalised to '/' by the WHATWG URL parser, so '/\evil.com'
  // (single leading '/') would otherwise slip past the '//' check and resolve
  // cross-origin. Reject any backslash outright.
  if (raw.includes('\\')) return fallback;
  // No scheme like 'http://' or 'javascript:'.
  if (/[a-zA-Z][a-zA-Z0-9+\-.]*:/.test(raw)) return fallback;
  // Final guard: resolve exactly as the browser will and require it to stay on
  // the same origin. Catches any residual parser quirk (control chars, etc.).
  try {
    if (new URL(raw, SAME_ORIGIN_SENTINEL).origin !== SAME_ORIGIN_SENTINEL) {
      return fallback;
    }
  } catch {
    return fallback;
  }
  const path = canonicalizeUiLocale(raw);
  const segments = new URL(path, SAME_ORIGIN_SENTINEL).pathname.split('/').filter(Boolean);
  if (segments[0] === 'onboarding' || (segments[0] === 'en' && (segments.length === 1 || segments[1] === 'onboarding'))) return fallback;
  return path;
}

function canonicalizeUiLocale(path: string): string {
  const url = new URL(path, SAME_ORIGIN_SENTINEL);
  if (url.pathname === '/ru' || url.pathname.startsWith('/ru/')) {
    url.pathname = `/en${url.pathname.slice('/ru'.length)}`;
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

const DASHBOARD_PATH = /^\/en\/dashboard$/;

function singleValidValue(
  params: URLSearchParams,
  key: string,
  valid: (value: string) => boolean,
): string | null {
  const values = params.getAll(key);
  return values.length === 1 && valid(values[0]!) ? values[0]! : null;
}

/**
 * OAuth is allowed to carry only the bounded workspace location and the few explicit flow flags.
 * Unknown keys are discarded, invalid values are omitted independently, and unsupported paths fail
 * closed to the caller-provided fallback. Hashes are never part of the return contract.
 */
export function sanitizeOAuthReturnPath(
  raw: string | null | undefined,
  fallback: string,
  options: { allowOutcomeMarkers?: boolean } = {},
): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return fallback;

  let url: URL;
  try {
    url = new URL(raw, SAME_ORIGIN_SENTINEL);
  } catch {
    return fallback;
  }
  if (url.pathname === '/ru' || url.pathname.startsWith('/ru/')) {
    url.pathname = `/en${url.pathname.slice('/ru'.length)}`;
  }
  if (url.origin !== SAME_ORIGIN_SENTINEL) return fallback;
  if (!DASHBOARD_PATH.test(url.pathname)) return fallback;

  const output = new URLSearchParams();
  const view = singleValidValue(url.searchParams, 'view', (value) =>
    POSTS_WORKSPACE_VIEWS.includes(value as (typeof POSTS_WORKSPACE_VIEWS)[number]));
  const direction = singleValidValue(url.searchParams, 'direction', (value) =>
    DIRECTIONS.includes(value as (typeof DIRECTIONS)[number]));
  const conversation = singleValidValue(url.searchParams, 'conversation', (value) => UUID_PATTERN.test(value));
  const post = singleValidValue(url.searchParams, 'post', (value) => UUID_PATTERN.test(value));
  const trigger = singleValidValue(url.searchParams, OAUTH_RETURN_QUERY_KEYS.trigger, (value) =>
    OAUTH_RETURN_TRIGGERS.includes(value as (typeof OAUTH_RETURN_TRIGGERS)[number]));
  const nonce = singleValidValue(url.searchParams, OAUTH_RETURN_QUERY_KEYS.nonce, (value) => UUID_PATTERN.test(value));
  if (view) output.set('view', view);
  if (direction) output.set('direction', direction);
  if (conversation) output.set('conversation', conversation);
  if (post) output.set('post', post);
  // The one-time carrier is meaningful only as one complete Chat return tuple.
  if (view === 'chat' && direction && conversation && trigger && nonce) {
    output.set(OAUTH_RETURN_QUERY_KEYS.trigger, trigger);
    output.set(OAUTH_RETURN_QUERY_KEYS.nonce, nonce);
  }
  const connections = singleValidValue(url.searchParams, 'connections', (value) => value === 'x');
  if (connections) output.set('connections', connections);
  if (options.allowOutcomeMarkers) {
    const connected = singleValidValue(url.searchParams, 'connected', (value) =>
      OAUTH_CONNECTED_MARKERS.includes(value as (typeof OAUTH_CONNECTED_MARKERS)[number]));
    const error = singleValidValue(url.searchParams, 'error', (value) =>
      OAUTH_ERROR_MARKERS.includes(value as (typeof OAUTH_ERROR_MARKERS)[number]));
    if (connected) output.set('connected', connected);
    if (error) output.set('error', error);
  }

  const query = output.toString();
  return canonicalizeUiLocale(`${url.pathname}${query ? `?${query}` : ''}`);
}

/**
 * Preserve the established same-origin post-login destination contract. Only values that attempt
 * to carry a one-time Chat return are narrowed to the OAuth carrier allowlist; a partial or hostile
 * carrier fails closed instead of being treated as an ordinary application query.
 */
export function sanitizePostLoginNext(
  raw: string | null | undefined,
  fallback: string,
  options: { allowOutcomeMarkers?: boolean } = {},
): string {
  if (!raw) return fallback;
  let candidate: URL;
  try {
    candidate = new URL(raw, SAME_ORIGIN_SENTINEL);
  } catch {
    return fallback;
  }
  const normalized = sanitizeNext(raw, fallback);
  const attemptsCarrier = candidate.searchParams.has(OAUTH_RETURN_QUERY_KEYS.trigger) ||
    candidate.searchParams.has(OAUTH_RETURN_QUERY_KEYS.nonce);
  if (!attemptsCarrier) return normalized;

  const strict = sanitizeOAuthReturnPath(raw, fallback, options);
  let sanitized: URL;
  try {
    sanitized = new URL(strict, SAME_ORIGIN_SENTINEL);
  } catch {
    return fallback;
  }
  return sanitized.searchParams.has(OAUTH_RETURN_QUERY_KEYS.trigger) &&
    sanitized.searchParams.has(OAUTH_RETURN_QUERY_KEYS.nonce)
    ? strict
    : fallback;
}
