


import 'server-only';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { settleWithin } from './with-timeout';

/** Upper bound on the verification call; telemetry must not hold a failing request for long. */
export const USER_RESOLVE_TIMEOUT_MS = 1500;

const SESSION_COOKIE_RE = /^sb-.+-auth-token$/;
const SESSION_CHUNK_RE = /^(sb-.+-auth-token)\.(\d+)$/;
const BASE64_PREFIX = 'base64-';

let client: SupabaseClient | null = null;

function telemetryClient(): SupabaseClient {
  if (!client) {
    client = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } },
    );
  }
  return client;
}

/** Cookie name to value from a Cookie request header. The first occurrence of a name wins. */
export function parseCookieHeader(header: string | null | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!cookies.has(name)) cookies.set(name, part.slice(eq + 1).trim());
  }
  return cookies;
}

/** The auth-cookie value, reassembling `name.0`, `name.1`, ... chunks when it is split. */
function sessionCookieValue(cookies: Map<string, string>): string | null {
  for (const [name, value] of cookies) {
    if (SESSION_COOKIE_RE.test(name)) return value;
  }
  const chunks = new Map<number, string>();
  for (const [name, value] of cookies) {
    const match = SESSION_CHUNK_RE.exec(name);
    if (match) chunks.set(Number(match[2]), value);
  }
  if (chunks.size === 0) return null;
  let joined = '';
  for (let index = 0; chunks.has(index); index += 1) joined += chunks.get(index);
  return joined;
}

/**
 * The Supabase session JSON. @supabase/ssr writes the value either URI-encoded or as
 * `base64-` + base64url JSON; both are accepted.
 */
function sessionFromCookieValue(raw: string): unknown {
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {
    // Not URI-encoded: use the raw value.
  }
  if (text.startsWith(BASE64_PREFIX)) {
    text = Buffer.from(text.slice(BASE64_PREFIX.length), 'base64url').toString('utf8');
  }
  return JSON.parse(text);
}

/** The access token of the signed-in session in a Cookie header, or null. */
export function accessTokenFromCookieHeader(header: string | null | undefined): string | null {
  const raw = sessionCookieValue(parseCookieHeader(header));
  if (raw === null) return null;
  try {
    const session: unknown = sessionFromCookieValue(raw);
    if (typeof session !== 'object' || session === null || !('access_token' in session)) return null;
    const token = session.access_token;
    return typeof token === 'string' && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/** Verified user id for the request's session cookie, or null (never throws, never refreshes). */
export async function resolveUserIdFromCookieHeader(
  header: string | null | undefined,
  timeoutMs: number = USER_RESOLVE_TIMEOUT_MS,
): Promise<string | null> {
  const token = accessTokenFromCookieHeader(header);
  if (!token) return null;
  try {
    const verdict = await settleWithin(telemetryClient().auth.getUser(token), timeoutMs);
    return verdict?.data.user?.id ?? null;
  } catch {
    return null;
  }
}
