


import 'server-only';
import { randomUUID } from 'node:crypto';
import { encryptCredentials, decryptCredentials } from '@/lib/crypto';
import { PublishError, type PublishErrorKind, type SocialAccountRow } from '@/lib/platforms/types';
import { logEvent } from '@/lib/log';
import type { XCredentials } from '@/lib/services/x';
import { createAdminSupabase } from '@/lib/services/supabase';
import { refreshAccessToken, XTokenRefreshError } from '@/lib/connections/x';
import type { XTokenResponse } from '@/lib/x-gateway/types';
import type { XScope } from '@/lib/x-gateway/ledger';
import { scopeNamesFrom, scopeProvesGrant } from '@/lib/connections/x-scopes';
import { withLock, LockBusyError } from '@/lib/services/upstash';
import { withXAccountLock } from '@/lib/services/x-account-lock';

// ─── tunables ─────────────────────────────────────────────────────────────────

/** Refresh proactively when the access token expires within this window. */
const EXPIRY_SKEW_MS = 5 * 60 * 1000; // 5 min

// ─── injectable deps ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The row fields x-token reads/writes (a thin slice of social_accounts). */
export interface StoredXAccount {
  encrypted_credentials: string;
  token_expires_at: string | null;
  workspace_id?: string;
  meta?: Record<string, unknown>;
}

export interface XTokenDeps {
  /**
   * Authoritative re-read of the row inside the lock (double-checked locking). A connection
   * that is no longer LIVE (row absent, or disconnected_at set by a concurrent reconnect)
   * yields null: a retired row's credentials were deliberately blanked and must never be
   * resurrected by a refresh that read them before the retirement.
   */
  loadAccount: (accountId: string, signal?: AbortSignal) => Promise<StoredXAccount | null>;
  /** Persist the rotated credentials + new expiry + status='ok', LIVE rows only. */
  persist: (
    accountId: string,
    fields: { encrypted_credentials: string; token_expires_at: string; status: 'ok' },
    signal?: AbortSignal,
  ) => Promise<void>;
  /** The token-endpoint contract (connections/x.ts). */
  refreshAccessToken: typeof refreshAccessToken;
  /** Hosted account lock. Self-host always uses its database. */
  withLock: typeof withLock;
  /** Injectable clock (ms). */
  now: () => number;
}

/** The typed outcome for a connection that is gone or cannot be refreshed. */
function reconnectRequired(detail: string): PublishError {
  return new PublishError('auth', 'x_auth', detail);
}

export function defaultXTokenDeps(): XTokenDeps {
  return {
    now: () => Date.now(),
    refreshAccessToken,
    withLock,
    loadAccount: async (accountId, signal) => {
      const admin = createAdminSupabase();
      const read = admin
        .from('social_accounts')
        .select('encrypted_credentials, token_expires_at, workspace_id, meta')
        .eq('id', accountId)
        .is('disconnected_at', null);
      // A fresh signal also opts the in-lock self-host read out of Next request memoization.
      const { data, error } = await (signal ? read.abortSignal(signal) : read).maybeSingle();
      if (error) {
        throw new Error(`x-token: loadAccount(${accountId}) failed: ${error.message}`);
      }
      return (data as StoredXAccount | null) ?? null;
    },
    persist: async (accountId, fields, signal) => {
      const admin = createAdminSupabase();
      const save = admin
        .from('social_accounts')
        .update(fields)
        .eq('id', accountId)
        .is('disconnected_at', null)
        .select('id');
      const { data, error } = await (signal ? save.abortSignal(signal) : save);
      if (error) {
        throw new Error(`x-token: persist(${accountId}) failed: ${error.message}`);
      }
      // A concurrent reconnect retired this row between the load and the write. The rotated
      // credentials are NOT written back onto the retired row; the caller gets the typed
      // reconnect-required outcome instead.
      if (!data || data.length === 0) {
        throw reconnectRequired('X connection retired during refresh - reconnect required');
      }
    },
  };
}

// ─── helpers ──────────────────────────────────────────────────────────────────

interface ParsedCreds {
  /** Full decrypted record (extra fields preserved across re-encryption). */
  record: Record<string, unknown>;
  accessToken: string;
  refreshToken?: string;
}

/** Decrypt + shape the X credentials; the typed reconnect-required state when unreadable. */
function parseCreds(blob: string): ParsedCreds {
  let record: Record<string, unknown>;
  try {
    record = decryptCredentials(blob);
  } catch {
    // A connection retired by reconnect/disconnect has its credential blob blanked. That is the
    // typed reconnect-required state, not a raw crypto failure, so every caller maps it the same.
    throw reconnectRequired('X credentials unavailable - reconnect required');
  }
  const accessToken = record.accessToken;
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw reconnectRequired('Missing X access token - reconnect required');
  }
  const refreshToken = typeof record.refreshToken === 'string' ? record.refreshToken : undefined;
  return { record, accessToken, refreshToken };
}

/** True iff token_expires_at is known AND within the caller's refresh window. */
function isNearExpiry(tokenExpiresAt: string | null, nowMs: number, expirySkewMs: number): boolean {
  if (!tokenExpiresAt) return false; // unknown expiry → no proactive refresh (reactive covers it)
  const expMs = Date.parse(tokenExpiresAt);
  if (Number.isNaN(expMs)) return false;
  return expMs <= nowMs + expirySkewMs;
}

 



export type XRefreshPath = 'proactive' | 'reactive' | 'grant_proof' | 'publish_grant_proof';

/**
 * Whether the access token we attempted the refresh with was, by OUR OWN stored clock, still
 * valid (`valid`), already expired (`expired`), or of unknown/unparseable expiry (`unknown`).
 * `failed` + `valid` is the EARLY REJECTION: X refused an access token our row still trusted -
 * the recorded incident's shape - and it can never be confused with a genuine expired attempt.
 */
type ExpirySignal = 'valid' | 'expired' | 'unknown';

/**
 * The delta convention, stated ONCE here because getting it backwards is the exact confusion
 * this field exists to remove: `expiresInMs = token_expires_at - attemptedAt`.
 *   POSITIVE  -> our stored expiry was still in the FUTURE -> an EARLY rejection.
 *   NEGATIVE  -> our stored expiry had already passed    -> a genuine late/expired rejection.
 * The value is deliberately the time REMAINING, not time elapsed, so the sign reads as
 * "how much validity our own row still claimed".
 */
function judgeExpiry(storedExpiresAt: string | null, attemptedAtMs: number): {
  expiryState: ExpirySignal;
  expiresInMs: number | null;
} {
  if (!storedExpiresAt) return { expiryState: 'unknown', expiresInMs: null };
  const expMs = Date.parse(storedExpiresAt);
  if (Number.isNaN(expMs)) return { expiryState: 'unknown', expiresInMs: null };
  return { expiryState: expMs > attemptedAtMs ? 'valid' : 'expired', expiresInMs: expMs - attemptedAtMs };
}

/**
 * What the attempt established about the refresh credential:
 *   `rotated`     - the provider answered 2xx AND issued a new refresh token.
 *   `not_rotated` - the provider answered 2xx and issued NO new refresh token (the caller keeps
 *                   the existing one). Only ever reported off a real provider response.
 *   `unknown`     - we hold NO evidence that a rotation was issued: the provider REJECTED the
 *                   attempt, or the attempt never reached the provider at all (failed read,
 *                   retired row, missing refresh token, unavailable lock). `providerCall`
 *                   separates those two, and it is the only thing that does.
 */
export type XRefreshRotation = 'rotated' | 'not_rotated' | 'unknown';

/**
 * `attempted` is emitted immediately BEFORE the token-endpoint call; `settled` once that call
 * and its persist have an outcome. The PAIR, tied by `correlationId`, is what makes the
 * "lost rotation response" mechanism observable at all: a process that dies after X rotated the
 * credential but before we persisted it leaves an `attempted` with NO matching `settled` - a
 * signature a single terminal line could never show.
 */
export type XRefreshPhase = 'attempted' | 'settled';

/** A refresh attempt's diagnostic record. Every value is an id, number, enum, boolean or ISO stamp. */
export interface XRefreshAttemptEvidence {
  phase: XRefreshPhase;
  path: XRefreshPath;
  correlationId: string;
  /** Absent when no account row exists yet (the login handoff's proof refresh). */
  accountId?: string;
  /** The stored expiry AS IT STOOD at the attempt - never the expiry a refresh produced. */
  storedExpiresAt: string | null;
  /** The attempt clock, stamped as early as the attempt is observable. */
  attemptedAtMs: number;
  /** A second, later clock (after the lock + provider call); the two bound the real instant. */
  settledAtMs?: number;
  /** Present on `settled` records only. */
  outcome?: 'succeeded' | 'failed';
  /**
   * Whether a provider call was actually in flight. On `attempted` it is always true; on a
   * `settled` record it separates "the provider answered" (true) from a refusal that never left
   * this process (false: failed read, retired row, missing refresh token, unavailable lock). With
   * it, the loss signature is exact: an `attempted` record with NO `settled` record of the same
   * correlationId - provider call started, no outcome ever recorded.
   */
  providerCall?: boolean;
  status?: number | null;
  oauthCode?: string;
  refreshTokenRotation?: XRefreshRotation;
  persist?: 'persisted' | 'failed' | 'skipped';
  statusChange?: 'none' | 'to_ok';
  /**
   * The kind `publish-core` will classify the thrown error as, DERIVED from the error object so
   * this line cannot claim a classification the behaviour does not produce. A `PublishError`
   * keeps its own kind; anything else - notably the plain `Error` the load/persist deps throw for
   * a DB failure - is `unknown` there, which is RETRYABLE and does NOT expire the account.
   * `lock` is this module's own label for a lease that never became available (also non-expiring).
   */
  errorKind?: PublishErrorKind | 'unknown' | 'lock';
  

  scopePresent?: boolean;
  /** The granted scope NAMES (never values or tokens), bounded and shape-filtered. */
  scopeNames?: string[];
}



function logRefreshAttempt(fields: XRefreshAttemptEvidence): void {
  const { expiryState, expiresInMs } = judgeExpiry(fields.storedExpiresAt, fields.attemptedAtMs);
  logEvent('x-token', 'refresh', {
    phase: fields.phase,
    path: fields.path,
    correlationId: fields.correlationId,
    ...(fields.accountId !== undefined ? { accountId: fields.accountId } : {}),
    ...(fields.outcome !== undefined ? { outcome: fields.outcome } : {}),
    ...(fields.providerCall !== undefined ? { providerCall: fields.providerCall } : {}),
    // Attempt-time state: the expiry as it stood, the attempt clock, and their delta.
    tokenExpiresAt: fields.storedExpiresAt,
    attemptedAt: new Date(fields.attemptedAtMs).toISOString(),
    expiresInMs,
    expiryState,
    // How much later than the attempt clock the outcome was decided. `attemptedAt` is sampled
    // BEFORE the lock is acquired and before the provider call, so the true provider attempt is
    // always >= attemptedAt + this value; the residual is the lock-acquisition overhead not
    // covered by the second clock. This is what keeps an EARLY rejection from being overstated.
    ...(fields.settledAtMs !== undefined
      ? { settledAt: new Date(fields.settledAtMs).toISOString(), extraMsSinceAttempt: fields.settledAtMs - fields.attemptedAtMs }
      : {}),
    ...(fields.status !== undefined ? { status: fields.status } : {}),
    ...(fields.oauthCode !== undefined ? { oauthCode: fields.oauthCode } : {}),
    ...(fields.refreshTokenRotation !== undefined ? { refreshTokenRotation: fields.refreshTokenRotation } : {}),
    ...(fields.persist !== undefined ? { persist: fields.persist } : {}),
    ...(fields.statusChange !== undefined ? { statusChange: fields.statusChange } : {}),
    ...(fields.errorKind !== undefined ? { errorKind: fields.errorKind } : {}),
    ...(fields.scopePresent !== undefined ? { scopePresent: fields.scopePresent } : {}),
    ...(fields.scopeNames !== undefined ? { scopeNames: fields.scopeNames } : {}),
  });
}

/**
 * The granted scope NAMES from a token response, or undefined when the response carried none. The
 * parse rule itself lives in the browser-safe scope canon (`x-scopes.ts`) so this and the login
 * handoff cannot drift; this wrapper only applies this module's "absent means omit the field" rule.
 */
function provenScopeNames(scope: string | undefined): string[] | undefined {
  const names = scopeNamesFrom(scope);
  return names.length > 0 ? names : undefined;
}

/**
 * The kind `publish-core` will classify a thrown error as - derived from the ERROR OBJECT, so a
 * diagnostic line cannot claim a classification the behaviour does not produce. Only a
 * `PublishError` carries a kind there (`auth` is the one that expires the account and surfaces
 * reconnect); any other error, including the plain `Error` these deps throw for a DB read or write
 * failure, is `unknown` in publish-core - retryable, and it does NOT flip the connection.
 */
function callerErrorKind(err: unknown): PublishErrorKind | 'unknown' {
  return err instanceof PublishError ? err.kind : 'unknown';
}

/**
 * The failure evidence for ONE thrown refresh error, derived so the line can never contradict
 * the classification the code actually applied: the `PublishError` is built ONCE by
 * `mapRefreshError` and its own `kind`/`status` are what get emitted. `oauthCode` is present
 * only when a provider body was carried, so `unmapped` (a body we cannot name) stays distinct
 * from absent (no provider response at all - transport error or malformed 2xx).
 */
function refreshFailureEvidence(err: unknown, mapped: PublishError): {
  status: number | null;
  oauthCode?: string;
  errorKind: PublishErrorKind | 'unknown';
} {
  return {
    status: mapped.status ?? null,
    ...(err instanceof XTokenRefreshError && err.oauthCode !== undefined ? { oauthCode: err.oauthCode } : {}),
    errorKind: callerErrorKind(mapped),
  };
}

/** Map a refresh failure to the right PublishError kind (the adopted 4xx/5xx split). */
function mapRefreshError(err: unknown): PublishError {
  if (err instanceof XTokenRefreshError) {
    if (err.status !== null && err.status >= 400 && err.status < 500) {
      // Dead/invalid refresh token → reconnect (publish-core flips status='expired').
      const pe = new PublishError('auth', 'x_auth', `X token refresh rejected (${err.status}); reconnect required`);
      pe.status = err.status;
      return pe;
    }
    // 5xx / network / malformed 2xx → transient: retryable, do NOT burn the connection.
    const pe = new PublishError('transient', 'x_5xx', err.message);
    // Carry the originating status (null for a transport error) for diagnostics.
    pe.status = err.status;
    return pe;
  }
  return new PublishError('transient', 'x_5xx', err instanceof Error ? err.message : String(err));
}

/**
 * The locked, double-checked refresh core. Re-reads the row INSIDE the lock, runs
 * `shouldRefresh` against the authoritative state, and refreshes+persists only if it
 * returns true; otherwise returns the (concurrently-refreshed) stored creds unchanged.
 */
async function lockedRefresh(
  accountId: string,
  deps: XTokenDeps,
  shouldRefresh: (parsed: ParsedCreds, tokenExpiresAt: string | null) => boolean,
  path: XRefreshPath,
  /** When the caller snapshotted the attempt; `null` means the occurrence clock is used. */
  attemptedAtMs: number | null = null,
  

  persistProvenGrant?: (scopes: string[]) => Promise<void>,
): Promise<XCredentials> {
  // Stamp the attempt as early as this layer can: BEFORE the lock is acquired and before the
  // provider call, so the real provider attempt is always LATER than `attemptedAt`. That makes
  // the emitted earliness a slight OVER-statement bounded by the lock wait plus the call time -
  // never an under-statement. An injected clock (tests, or a caller that knows the occurrence
  // instant) is preserved rather than overwritten by wall-clock time.
  const attemptedAt = attemptedAtMs ?? deps.now();
  const correlationId = randomUUID();

  try {
    return await withXAccountLock(accountId, deps, async (lease) => {
      let stored: StoredXAccount | null;
      try {
        stored = await deps.loadAccount(accountId, lease?.signal);
        lease?.signal.throwIfAborted();
      } catch (err) {
        // A failed authoritative read is its own diagnosable event: we cannot say what the
        // stored expiry was, and nothing was attempted against the provider.
        logRefreshAttempt({
          phase: 'settled', path, outcome: 'failed', correlationId, accountId,
          storedExpiresAt: null, attemptedAtMs: attemptedAt, providerCall: false,
          refreshTokenRotation: 'unknown', persist: 'skipped', statusChange: 'none',
          // Derived too: the DB read threw a plain Error, which publish-core calls `unknown`.
          errorKind: callerErrorKind(err),
        });
        throw err;
      }
      // A concurrent reconnect retired this connection: nothing to refresh, nothing to
      // resurrect. The typed reconnect-required outcome is the only honest answer.
      if (!stored) {
        const retired = reconnectRequired('X connection retired - reconnect required');
        logRefreshAttempt({
          phase: 'settled', path, outcome: 'failed', correlationId, accountId,
          storedExpiresAt: null, attemptedAtMs: attemptedAt, providerCall: false,
          refreshTokenRotation: 'unknown', persist: 'skipped', statusChange: 'none',
          errorKind: callerErrorKind(retired),
        });
        throw retired;
      }
      const parsed = parseCreds(stored.encrypted_credentials);

      // Double-check: a concurrent publish may have already refreshed while we waited.
      if (!shouldRefresh(parsed, stored.token_expires_at)) {
        return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
      }

      if (!parsed.refreshToken) {
        const missing = new PublishError('auth', 'x_auth', 'X refresh token missing - reconnect required');
        logRefreshAttempt({
          phase: 'settled', path, outcome: 'failed', correlationId, accountId,
          storedExpiresAt: stored.token_expires_at, attemptedAtMs: attemptedAt, providerCall: false,
          refreshTokenRotation: 'unknown', persist: 'skipped', statusChange: 'none',
          errorKind: callerErrorKind(missing),
        });
        throw missing;
      }

      // Emitted BEFORE the provider call. If the process dies after X rotates the credential but
      // before we persist it (the "lost rotation response" mechanism), this record exists with NO
      // matching `settled` record of the same correlationId - the only signature that can expose
      // that mechanism, since no terminal line would ever be written.
      logRefreshAttempt({
        phase: 'attempted', path, correlationId, accountId,
        storedExpiresAt: stored.token_expires_at, attemptedAtMs: attemptedAt, providerCall: true,
      });

      let tokens: XTokenResponse;
      try {
        tokens = await deps.refreshAccessToken(parsed.refreshToken, {
          feature: 'oauth_refresh', workspaceId: stored.workspace_id,
          xAccountId: typeof stored.meta?.xUserId === 'string' ? stored.meta.xUserId : undefined,
          scopeId: correlationId,
          ...(lease && { signal: lease.signal }),
        });
      } catch (err) {
        // ONE classification source: mapRefreshError builds the error the caller will actually
        // receive, and its own kind/status are what the line reports - so the evidence cannot
        // drift from behaviour if that mapping is ever narrowed.
        const mapped = mapRefreshError(err);
        const signal = refreshFailureEvidence(err, mapped);
        logRefreshAttempt({
          phase: 'settled', path, outcome: 'failed', correlationId, accountId,
          // The expiry AS IT STOOD when we attempted: the whole point of the diagnostic.
          storedExpiresAt: stored.token_expires_at, attemptedAtMs: attemptedAt,
          providerCall: true, settledAtMs: deps.now(),
          status: signal.status, oauthCode: signal.oauthCode,
          refreshTokenRotation: 'unknown', persist: 'skipped', statusChange: 'none',
          errorKind: signal.errorKind,
        });
        throw mapped;
      }

      // Persist BOTH rotated tokens (encrypted): preserve any extra cred fields, swap in
      // the new access token, and the new refresh token — or KEEP the existing one if X
      // returned none (never drop the refresh token, or the NEXT refresh breaks).
      const nextRefresh = tokens.refresh_token ?? parsed.refreshToken;
      const nextRecord: Record<string, unknown> = {
        ...parsed.record,
        accessToken: tokens.access_token,
        refreshToken: nextRefresh,
      };

      const tokenExpiresAt = new Date(deps.now() + tokens.expires_in * 1000).toISOString();
      const rotation: XRefreshRotation = tokens.refresh_token ? 'rotated' : 'not_rotated';
      try {
        const writeSignal = lease && await lease.beforeWrite();
        await deps.persist(accountId, {
          encrypted_credentials: encryptCredentials(nextRecord),
          token_expires_at: tokenExpiresAt,
          status: 'ok',
        }, writeSignal);
      } catch (err) {
         
        // token and the rotation did NOT land. That is the "lost rotation response" shape, and
        // it is narrowly distinguishable from a provider-side rejection precisely because the
        // rotation succeeded while the persist did not - so the next attempt presents a
        // consumed credential. Behaviour is unchanged: the failure propagates exactly as before.
        logRefreshAttempt({
          phase: 'settled', path, outcome: 'failed', correlationId, accountId,
          storedExpiresAt: stored.token_expires_at, attemptedAtMs: attemptedAt,
          providerCall: true, settledAtMs: deps.now(),
          refreshTokenRotation: rotation, persist: 'failed', statusChange: 'none',
          // NOT hardcoded `auth`. A DB write failure here is a plain Error, which publish-core
          // classifies as `unknown` - retryable, and it does NOT expire the connection. Only the
          // retired-row case (a typed auth error) expires it, because only that throws one.
          // Hardcoding `auth` mislabelled a DB blip as the auth failure on the very line this
          // registry tells the operator is the lost-rotation signature.
          errorKind: callerErrorKind(err),
          // The provider DID answer 2xx here, so the grant proof is still reportable.
          scopePresent: scopeProvesGrant(tokens.scope),
          ...(provenScopeNames(tokens.scope) ? { scopeNames: provenScopeNames(tokens.scope)! } : {}),
        });
        throw err;
      }

      logRefreshAttempt({
        phase: 'settled', path, outcome: 'succeeded', correlationId, accountId,
        storedExpiresAt: stored.token_expires_at, attemptedAtMs: attemptedAt,
        providerCall: true, settledAtMs: deps.now(),
        refreshTokenRotation: rotation, persist: 'persisted', statusChange: 'to_ok',
        // The grant proof: a 2xx with NO scope still yields `grant_unproven` upstream, so the
        // presence of the scope set is what separates a real fix from a scope-less success.
        scopePresent: scopeProvesGrant(tokens.scope),
        ...(provenScopeNames(tokens.scope) ? { scopeNames: provenScopeNames(tokens.scope)! } : {}),
      });

      // STILL INSIDE THE LOCK - deliberately. A concurrent gated call is unblocked by this
      // release and immediately re-reads the row; writing the grant after the release would race
      // that read and could surface a just-proven connection as unproven. A 2xx that echoes no
      // scope proves nothing, so there is nothing to record in that case.
      const proven = provenScopeNames(tokens.scope);
      if (proven && persistProvenGrant && !lease?.signal.aborted) await persistProvenGrant(proven);

      return { accessToken: tokens.access_token, refreshToken: nextRefresh };
    });
  } catch (err) {
    // Contention exhausted the wait budget before any provider call.
    if (err instanceof LockBusyError) {
      logRefreshAttempt({
        phase: 'settled', path, outcome: 'failed', correlationId, accountId,
        storedExpiresAt: null, attemptedAtMs: attemptedAt, providerCall: false,
        refreshTokenRotation: 'unknown', persist: 'skipped', statusChange: 'none',
        errorKind: 'lock',
      });
    }
    throw err;
  }
}

// ─── public API ─────────────────────────────────────────────────────────────────

/**
 * Proactive refresh with a caller-owned expiry window. Specialized X read paths can use
 * a narrower boundary while retaining the same account lock, double-check and rotated-token
 * persistence as publishing.
 */
export async function ensureFreshXCredsWithin(
  account: Pick<SocialAccountRow, 'id' | 'encrypted_credentials' | 'token_expires_at'>,
  options: { expirySkewMs: number; nowMs?: number },
  deps: XTokenDeps = defaultXTokenDeps(),
): Promise<XCredentials> {
  if (!Number.isFinite(options.expirySkewMs) || options.expirySkewMs < 0) {
    throw new TypeError('invalid X token refresh window');
  }
  const nowMs = options.nowMs ?? deps.now();
  const parsed = parseCreds(account.encrypted_credentials);
  if (!parsed.refreshToken) {
    return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
  }
  if (!isNearExpiry(account.token_expires_at, nowMs, options.expirySkewMs)) {
    return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
  }
  return lockedRefresh(
    account.id,
    deps,
    (_parsed, exp) => isNearExpiry(exp, nowMs, options.expirySkewMs),
    // PROACTIVE: this attempt came from the pre-dispatch expiry check. `attemptedAt` is stamped
    // BEFORE the lock is acquired and before the provider call, so the real instant of the attempt
    // is always LATER than that stamp; `expiresInMs = expiry - attemptedAt` is therefore measured
    // from an EARLIER instant, and can only OVER-state the validity our row still claimed - never
    // under-state it. Same direction as the note in lockedRefresh.
    'proactive',
    nowMs,
  );
}

/**
 * Publishing-compatible proactive refresh using the established five-minute window.
 */
export async function ensureFreshXCreds(
  account: Pick<SocialAccountRow, 'id' | 'encrypted_credentials' | 'token_expires_at'>,
  deps: XTokenDeps = defaultXTokenDeps(),
): Promise<XCredentials> {
  return ensureFreshXCredsWithin(account, { expirySkewMs: EXPIRY_SKEW_MS }, deps);
}



export interface XGrantProofOutcome {
  tokens: XTokenResponse;
  /** The attempt clock, for the caller's own record. */
  attemptedAt: string;
  /** An ISO expiry is never known here: a first login has no stored credential to compare against. */
  expiryState: 'unknown';
}

export async function refreshXCredsForGrantProof(
  refreshToken: string,
  scope: XScope,
  deps: XTokenDeps = defaultXTokenDeps(),
): Promise<XGrantProofOutcome> {
  const attemptedAtMs = deps.now();
  const correlationId = randomUUID();
  logRefreshAttempt({
    phase: 'attempted', path: 'grant_proof', correlationId,
    // A first login has no stored expiry yet, so the attempt-time state is honestly UNKNOWN
    // rather than a fabricated delta.
    storedExpiresAt: null, attemptedAtMs, providerCall: true,
  });

  let tokens: XTokenResponse;
  try {
    tokens = await deps.refreshAccessToken(refreshToken, scope);
  } catch (err) {
    const mapped = mapRefreshError(err);
    const signal = refreshFailureEvidence(err, mapped);
    logRefreshAttempt({
      phase: 'settled', path: 'grant_proof', outcome: 'failed', correlationId,
      storedExpiresAt: null, attemptedAtMs, providerCall: true, settledAtMs: deps.now(),
      status: signal.status, oauthCode: signal.oauthCode,
      refreshTokenRotation: 'unknown', persist: 'skipped', statusChange: 'none',
      errorKind: signal.errorKind,
    });
    throw err;
  }

  logRefreshAttempt({
    phase: 'settled', path: 'grant_proof', outcome: 'succeeded', correlationId,
    storedExpiresAt: null, attemptedAtMs, providerCall: true, settledAtMs: deps.now(),
    status: 200,
    refreshTokenRotation: tokens.refresh_token ? 'rotated' : 'not_rotated',
    persist: 'skipped', statusChange: 'none',
    scopePresent: scopeProvesGrant(tokens.scope),
    ...(provenScopeNames(tokens.scope) ? { scopeNames: provenScopeNames(tokens.scope)! } : {}),
  });
  return { tokens, attemptedAt: new Date(attemptedAtMs).toISOString(), expiryState: 'unknown' };
}

/**
 * REACTIVE refresh after a publish call 401'd despite the proactive check. Forces one
 * refresh, but still single-flight-safe: inside the lock it refreshes only if the stored
 * access token is STILL the one that failed — if a concurrent publish already rotated it,
 * that fresh token is returned instead of refreshing again. A 4xx here throws
 * PublishError('auth') so the account is flagged for reconnect.
 */
export async function refreshXCredsForce(
  account: SocialAccountRow,
  failedCreds: XCredentials,
  deps: XTokenDeps = defaultXTokenDeps(),
): Promise<XCredentials> {
  return lockedRefresh(
    account.id,
    deps,
    (parsed) => parsed.accessToken === failedCreds.accessToken,
    // REACTIVE: this attempt exists because a real publish call 401'd while our own row still
    // considered the access token usable - the recorded incident's shape. The originating
    // TARGET id is not in hand here (the adapter's PublishDispatch carries no target identity),
    // so it is joined from the adjacent `[publish]` terminal line, which carries both the
    // target id and the account id this line also carries.
    'reactive',
    null,
  );
}



export interface XStoredGrantProof {
  creds: XCredentials;
  /**
   * True when this call received credentials a CONCURRENT attempt had already rotated - the
   * loser's own provider call never ran (the identity guard returned early), so it holds no
   * grant evidence of its own and must re-read the persisted one before concluding anything.
   * False both for the caller that itself rotated and for a row with no refresh token at all,
   * so a genuinely unprovable connection never pays for that re-read.
   */
  rotatedByAnother: boolean;
}

export async function refreshXCredsForStoredGrantProof(
  account: Pick<SocialAccountRow, 'id' | 'encrypted_credentials' | 'token_expires_at'>,
  deps: XTokenDeps = defaultXTokenDeps(),
  persistProvenGrant?: (scopes: string[]) => Promise<void>,
): Promise<XStoredGrantProof> {
  const snapshot = parseCreds(account.encrypted_credentials);
  if (!snapshot.refreshToken) {
    return {
      creds: { accessToken: snapshot.accessToken, refreshToken: snapshot.refreshToken },
      rotatedByAnother: false,
    };
  }
  const creds = await lockedRefresh(
    account.id,
    deps,
    (parsed) => parsed.accessToken === snapshot.accessToken,
    // Its own path: unlike the login handoff this attempt has an account row and persists the
    // rotated pair, so reporting it as `grant_proof` would make that line's documented
    // "no accountId, never persists" invariants false.
    'publish_grant_proof',
    null,
    persistProvenGrant,
  );
  // A different access token than the one we snapshotted, returned WITHOUT our own provider call
  // having run, is the single-flight signature of a concurrent winner.
  return { creds, rotatedByAnother: creds.accessToken !== snapshot.accessToken };
}
