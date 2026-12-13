


import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import { decryptCredentials } from '@/lib/crypto';
import { PublishError } from '@/lib/platforms/types';
import { ensureFreshXCreds, type XTokenDeps } from '@/lib/services/x-token';
import { XProfileFetchError } from './x';
import { xGateway } from '@/lib/x-gateway';

export interface XAvatarBackfillRow {
  id: string;
  workspaceId?: string;
  meta: Record<string, unknown> | null;
  encrypted_credentials: string | null;
  // The stored access-token expiry, threaded from listConnections' select. Drives the
  // SAME proactive-refresh decision the publish path uses (ensureFreshXCreds): a
  // near/past expiry means the stored token is dead, so refresh + persist the rotated
  // pair BEFORE the /users/me call instead of firing it with the long-expired token
   
  token_expires_at: string | null;
}

// Two cooldowns (the only two knobs): a SHORT window for transient network errors
// (retry soonish - the blip is likely gone) and a LONG window for a rate-limit (429) or
// a persistent failure (dead token / missing scope / decrypt / empty response) where
// re-attempting soon is pointless and, for 429, actively harmful (it re-arms the limit).
export const BACKFILL_TRANSIENT_COOLDOWN_MS = 30 * 60 * 1000; // 30 min
export const BACKFILL_STICKY_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 h

const RETRY_AFTER_KEY = 'avatarBackfillRetryAfter';
const FAILED_AT_KEY = 'avatarBackfillFailedAt';

type FailureReason =
  | 'http_429'
  | 'http_403'
  | 'http_401'
  | `http_${number}`
  | 'network'
  | 'bad_response'
  | 'no_url_in_response'
  | 'decrypt'
  // The proactive token refresh (ensureFreshXCreds) failed - a dead refresh token (4xx)
  // or a transient token-endpoint blip (5xx/network). Either way we cannot get a live
  // access token this cycle, so the /users/me fetch never fires. `status` carries the
  // refresh endpoint's HTTP status (null for a transport error).
  | 'token_refresh';

/**
 * Is a recent backfill failure still within its cooldown? Read by the listConnections
 * guard BEFORE calling backfillXAvatar, so a failed attempt does not re-fire (re-fetch
 * /users/me) on every dashboard load. `avatarBackfillRetryAfter` is a precomputed ISO
 * "next-eligible" timestamp, so the guard is a pure time comparison with no cooldown
 * math of its own.
 */
export function avatarBackfillOnCooldown(
  meta: Record<string, unknown> | null | undefined,
  now: number = Date.now(),
): boolean {
  const retryAfter = meta?.[RETRY_AFTER_KEY];
  if (typeof retryAfter !== 'string') return false;
  const t = Date.parse(retryAfter);
  return Number.isFinite(t) && now < t;
}

/**
 * Classify a fetchProfile throw into a compact reason + status for the log line and the
 * cooldown choice. An XProfileFetchError carries the HTTP status (null = transport);
 * any other throw is a 200-with-malformed-body shape error.
 */
function classifyFetchError(err: unknown): { reason: FailureReason; status: number | null } {
  if (err instanceof XProfileFetchError) {
    if (err.status === null) return { reason: 'network', status: null };
    if (err.status === 429) return { reason: 'http_429', status: 429 };
    if (err.status === 403) return { reason: 'http_403', status: 403 };
    if (err.status === 401) return { reason: 'http_401', status: 401 };
    return { reason: `http_${err.status}`, status: err.status };
  }
  return { reason: 'bad_response', status: null };
}

/** ONE compact, PII-safe warn line per failed attempt (account id only, no token). */
function logFailure(accountId: string, reason: FailureReason, status: number | null): void {
  console.warn(`[x-avatar-backfill] ${JSON.stringify({ account: accountId, reason, status })}`);
}

/** The two negative-cache markers a successful backfill clears. */
const COOLDOWN_KEYS = [FAILED_AT_KEY, RETRY_AFTER_KEY];



async function mergeMeta(
  accountId: string,
  patch: Record<string, unknown>,
  removeKeys: string[] = [],
): Promise<void> {
  const admin = createAdminSupabase();
  const { error } = await admin.rpc('merge_social_account_meta', {
    p_account_id: accountId,
    p_patch: patch,
    p_remove_keys: removeKeys,
  });
  if (error) throw new Error(`x avatar meta merge failed: ${error.message}`);
}

/**
 * Log the failure + stamp the negative-cache cooldown into meta (best-effort: a marker
 * write error never throws and just means we may re-attempt a little sooner). A 429 /
 * persistent failure gets the long cooldown; a transient network blip gets the short one.
 */
async function recordFailure(
  row: XAvatarBackfillRow,
  reason: FailureReason,
  status: number | null,
): Promise<void> {
  logFailure(row.id, reason, status);
  try {
    const cooldownMs =
      reason === 'network' ? BACKFILL_TRANSIENT_COOLDOWN_MS : BACKFILL_STICKY_COOLDOWN_MS;
    const now = Date.now();
    await mergeMeta(row.id, {
      [FAILED_AT_KEY]: new Date(now).toISOString(),
      [RETRY_AFTER_KEY]: new Date(now + cooldownMs).toISOString(),
    });
  } catch {
    // best-effort: never let a marker write break the connections GET.
  }
}

/**
 * Fetch + persist the raw profile_image_url for one X account row. Returns the raw
 * avatar url on success (fetch succeeded), else null. Never throws. On failure logs one
 * diagnosable warn line and stamps a retry cooldown; on success clears any prior marker.
 *
 * TOKEN ACQUISITION (W9): the stored access token is short-lived (~2h) and, for a founder
 * who connected long ago, long dead - calling /users/me with it is a guaranteed http_401.
 * So we acquire a LIVE token the SAME way the publish path does: ensureFreshXCreds runs
 * the proactive expiry check + shared account lock + refreshAccessToken + persist
 * of the ROTATED credential pair (X rotates the refresh token on every refresh, so the new
 * pair MUST be persisted or the connection bricks - that persistence is inside the reused
 * helper). It refreshes AT MOST ONCE per call (proactive, not a 401-retry loop). A refresh
 * failure logs reason "token_refresh" (+the refresh HTTP status) and takes the sticky
 * cooldown; the /users/me fetch never fires in that case.
 *
 * `tokenDeps` is passed straight through to ensureFreshXCreds so tests can drive the real
 * refresh HTTP boundary (global.fetch) with an in-memory loadAccount/persist + a serial
 * fake lock; production omits it and uses the default account lock and admin client.
 */
export async function backfillXAvatar(
  row: XAvatarBackfillRow,
  tokenDeps?: XTokenDeps,
): Promise<string | null> {
  if (!row.encrypted_credentials) return null;

  // Pre-flight decrypt: keeps the fast, silent guards (no usable token -> null, no log)
  // and the distinct 'decrypt' failure reason. ensureFreshXCreds decrypts again inside
  // the lock (cheap AES on a small blob) - the double decrypt buys clean, separate
  // contracts for each layer.
  const encryptedCredentials = row.encrypted_credentials;
  try {
    const creds = decryptCredentials(encryptedCredentials);
    if (typeof creds.accessToken !== 'string' || creds.accessToken.length === 0) return null;
  } catch {
    await recordFailure(row, 'decrypt', null);
    return null;
  }

  // Acquire a VALID access token via the reused publish convention (proactive refresh +
  // persist rotated pair when near/expired, else the stored token). ONE refresh at most.
  let accessToken: string;
  try {
    const creds = await ensureFreshXCreds(
      { id: row.id, encrypted_credentials: encryptedCredentials, token_expires_at: row.token_expires_at },
      tokenDeps,
    );
    accessToken = creds.accessToken;
  } catch (err) {
    // ensureFreshXCreds maps a refresh failure to PublishError (auth = dead refresh token
    // 4xx; transient = 5xx/network), carrying the originating HTTP status.
    const status = err instanceof PublishError ? (err.status ?? null) : null;
    await recordFailure(row, 'token_refresh', status);
    return null;
  }

  let avatarUrl: string | undefined;
  try {
    const receipt = await xGateway.ownProfile({ accessToken, expiresAt: row.token_expires_at,
      scope: { feature: 'avatar_backfill', workspaceId: row.workspaceId,
        xAccountId: typeof row.meta?.xUserId === 'string' ? row.meta.xUserId : undefined, scopeId: crypto.randomUUID() },
    });
    if (!receipt.ok) throw new XProfileFetchError(receipt.httpStatus, `x profile fetch failed: ${receipt.reason}`);
    avatarUrl = receipt.value.avatar;
  } catch (err) {
    const { reason, status } = classifyFetchError(err);
    await recordFailure(row, reason, status);
    return null;
  }

  if (!avatarUrl) {
    await recordFailure(row, 'no_url_in_response', 200);
    return null;
  }

  // Best-effort persist: ADD the avatar and CLEAR the negative-cache markers a prior failure left
   
  // write back anything it did not fetch - notably, the `granted_scopes` erasure a same-identity
  // handoff performs on EVERY sign-in survives a stale snapshot. A write error does NOT hide the
  // avatar we just fetched - we still serve it this cycle (a rare re-fetch next time is cheaper
  // than an empty slot).
  try {
    await mergeMeta(row.id, { avatarUrl }, COOLDOWN_KEYS);
  } catch {
    // best-effort persist; the fetched avatar is still returned for this cycle.
  }

  return avatarUrl;
}
