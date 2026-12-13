/**
 * connections/x.ts - server-only
 *
 * Service-layer functions for the X (Twitter) OAuth 2.0 CONNECT flow. Routes are
 * thin wrappers; tests target these directly.
 *
 * X uses OAuth 2.0 Authorization Code with PKCE (S256, mandatory) and a CONFIDENTIAL
 * client (the app has a secret), so the token request authenticates with HTTP Basic
 * (Authorization: Basic base64(client_id:client_secret)). The `offline.access` scope
 * issues a refresh token; the access token itself lives ~2h, so we persist BOTH the
 * access token AND the refresh token (encrypted) plus token_expires_at. This differs
 * from Threads, which persists a single 60-day long-lived access token and no refresh.
 *
 * Exports:
 *   generateCodeVerifier  - RFC 7636 code_verifier (43-char base64url, 32 random bytes)
 *   codeChallengeS256     - base64url(SHA-256(verifier)) for code_challenge_method=S256
 *   buildAuthUrl          - build the X authorize URL (scope + state + PKCE challenge)
 *   exchangeCodeForToken  - PKCE code -> X tokens (direct connect flow)
 *   persistXConnection    - THE one persistence boundary: verified profile + normalized
 *                           X tokens -> atomic persist_x_connection RPC
 *
 * Error types:
 *   ConnectAlreadyError - account already connected in this workspace (-> 409 / banner)
 *
 * Token exchange chain:
 *   exchangeCodeForToken(code, redirectUri, codeVerifier) -> { access, refresh, expiry }
 *   GET /2/users/me                                        -> profile (id + username + subscription_type)
 */

import 'server-only';

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createAdminSupabase } from '@/lib/services/supabase';
import { decryptCredentials, encryptCredentials } from '@/lib/crypto';
import { logEvent } from '@/lib/log';
import { scopeNamesFrom, scopeProvesGrant } from './x-scopes';
import { grantedScopesFrom, projectXGrant } from './x-connection-view';
import { refreshXCredsForGrantProof } from '@/lib/services/x-token';
import { withXAccountLock, type XAccountLease } from '@/lib/services/x-account-lock';
import { X_UNIFIED_SCOPE } from './x-scopes';
import type { XProfile, XTokenResponse, XOAuthErrorSignal } from '@/lib/x-gateway/types';
import { xGateway } from '@/lib/x-gateway';
import { oauthStateSignature } from '@/lib/x-gateway/official';
import type { XScope } from '@/lib/x-gateway/ledger';

const AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';

const X_SIGNIN_PROOF_TIMEOUT_MS = 5_000;

// The requested scope set lives in the browser-safe ./x-scopes module, so the Supabase
// login redirect (a client component) and the direct reconnect redirect below ask for the
// same unified grant from ONE declaration. X_UNIFIED_SCOPE is the full space-delimited set;
// the login redirect adds only the scopes Supabase's hosted provider does not already send.
export class XCredentialRevokeError extends Error {
  constructor(public readonly status: number | null) {
    super(status === null ? 'X credential revocation failed' : `X credential revocation failed (${status})`);
    this.name = 'XCredentialRevokeError';
  }
}

export async function revokeXCredentials(encryptedCredentials: string, scope: XScope): Promise<void> {
  const credentials = decryptCredentials(encryptedCredentials) as {
    accessToken?: string;
    refreshToken?: string;
  };
  const tokens = [credentials.accessToken, credentials.refreshToken].filter(
    (token): token is string => Boolean(token),
  );
  for (const token of tokens) {
    const result = await xGateway.revoke({ token,
      tokenType: token === credentials.refreshToken ? 'refresh_token' : 'access_token', scope });
    if (!result.ok) throw new XCredentialRevokeError(result.httpStatus);
  }
}

// ─── Typed errors ─────────────────────────────────────────────────────────────

export class ConnectAlreadyError extends Error {
  constructor() {
    super('already_connected');
    this.name = 'ConnectAlreadyError';
  }
}






export class XTokenRefreshError extends Error {
  constructor(
    public readonly status: number | null,
    message: string,
    public readonly oauthCode?: XOAuthErrorSignal,
  ) {
    super(message);
    this.name = 'XTokenRefreshError';
  }
}

/**
 * Thrown by fetchProfile on ANY non-2xx from GET /2/users/me. `status` is the HTTP
 * status (null for a network/transport error), mirroring XTokenRefreshError so a
 * caller can branch on status CLASS without parsing a body string. The avatar
 * backfill uses this to classify the failure reason (http_429 rate-limit vs
 * http_401 dead token vs network) for its log line + negative-cache cooldown.
 */
export class XProfileFetchError extends Error {
  constructor(
    public readonly status: number | null,
    message: string,
    public readonly missingUsersReadScope = false,
  ) {
    super(message);
    this.name = 'XProfileFetchError';
  }
}

// ─── Row shape ────────────────────────────────────────────────────────────────

export interface ConnectedAccount {
  id: string;
  workspace_id: string;
  platform: string;
  account_ref: string;
  display_name: string;
  meta: Record<string, unknown>;
}

// ─── PKCE helpers ─────────────────────────────────────────────────────────────

/**
 * Generate an RFC 7636 PKCE code_verifier: 32 random bytes encoded as base64url
 * (43 chars, no padding), comfortably inside the 43-128 char spec range.
 */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Derive the S256 code_challenge from a verifier: base64url(SHA-256(verifier)).
 * X mandates code_challenge_method=S256 (plain is not accepted).
 */
export function codeChallengeS256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}



const X_OAUTH_STATE_JOURNEY = 'connect';

/**
 * Bind the OAuth state to the connect journey. The cookie equality remains the browser CSRF check;
 * the HMAC prevents a caller from forging a state for a different journey.
 */
export function createXOAuthState(nonce: string): string {
  const payload = `${nonce}.${X_OAUTH_STATE_JOURNEY}`;
  const signature = oauthStateSignature(payload).toString('base64url');
  return `${payload}.${signature}`;
}

/** Whether `state` is a well-formed, untampered state minted for the connect journey. */
export function isValidXOAuthState(state: string): boolean {
  const [nonce, journey, signature, extra] = state.split('.');
  if (extra !== undefined || !nonce || journey !== X_OAUTH_STATE_JOURNEY || !signature) return false;
  const expected = oauthStateSignature(`${nonce}.${journey}`);
  let provided: Buffer;
  try {
    provided = Buffer.from(signature, 'base64url');
  } catch {
    return false;
  }
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

// ─── buildAuthUrl ─────────────────────────────────────────────────────────────

/**
 * Build the X authorize URL.
 *   response_type=code, client_id=X_CLIENT_ID, redirect_uri, scope, state,
 *   code_challenge, code_challenge_method=S256
 *
 * The requested set is the SAME unified grant the Supabase login redirect derives from
 * ./x-scopes, so a reconnect through either path asks X for one identical scope set.
 */
export function buildAuthUrl(
  state: string,
  redirectUri: string,
  codeChallenge: string,
): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.X_CLIENT_ID ?? '',
    redirect_uri: redirectUri,
    scope: X_UNIFIED_SCOPE,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}


/** Confidential-client authorization-code exchange through the admitted gateway. */
export async function exchangeCodeForToken(
  code: string,
  redirectUri: string,
  codeVerifier: string,
  scope: XScope,
): Promise<XTokenResponse> {
  if (process.env.ADAPTERS_FAKE === '1') {
    return {
      access_token: 'fake_x_access',
      refresh_token: 'fake_x_refresh',
      expires_in: 7200,
      scope: X_UNIFIED_SCOPE,
    };
  }

  const result = await xGateway.oauthToken({ grant: { code, redirectUri, codeVerifier }, scope });
  if (!result.ok) throw new XTokenRefreshError(result.httpStatus, `x token exchange failed: ${result.reason}`);
  return result.value;
}



export async function refreshAccessToken(refreshToken: string, scope: XScope): Promise<XTokenResponse> {
  if (process.env.ADAPTERS_FAKE === '1') {
    // Deterministic ROTATED tokens so fake-mode exercises the persist-both path.
    return {
      access_token: `fake_x_access_${refreshToken.slice(-4)}`,
      refresh_token: `fake_x_refresh_${refreshToken.slice(-4)}`,
      expires_in: 7200,
    };
  }

  const result = await xGateway.oauthToken({ grant: { refreshToken }, scope });
  if (!result.ok) throw new XTokenRefreshError(result.httpStatus,
    `x token refresh failed: ${result.oauthCode ?? result.reason}`, result.oauthCode);
  return result.value;
}

/**
 * GET /2/users/me for the connected account's id + username + subscription tier +
 * profile image (Bearer access token). `subscription_type` is requested via
 * user.fields so X returns the paid-plan signal (Premium / PremiumPlus / Basic) used
 * to unlock the 25K long-post limit; `profile_image_url` is requested so we can store
 * the founder's avatar for the reply composer; id/name/username are default fields.
 * No extra OAuth scope is needed beyond users.read, and the fields are only returned
 * for the user's own /me. Doc: docs.x.com lists profile_image_url as a supported
 * user.fields value on GET /2/users/me (verified 2026-07-03).
 */
export async function fetchProfile(accessToken: string, scope: XScope, purpose: 'connection' | 'sign-in' = 'connection', expiresAt?: string | null): Promise<XProfile> {
  if (purpose === 'connection' && process.env.ADAPTERS_FAKE === '1') {
    return {
      id: '1450000000000000000',
      username: 'fake_x_user',
      name: 'Fake X User',
      profile_image_url: 'https://pbs.twimg.com/profile_images/1450000000000000000/fake_normal.jpg',
    };
  }

  const result = await xGateway.grantIdentity({ accessToken, scope, expiresAt,
    ...(purpose === 'sign-in' ? { timeoutMs: X_SIGNIN_PROOF_TIMEOUT_MS } : {}),
  });
  if (!result.ok) throw new XProfileFetchError(result.httpStatus,
    `x profile fetch failed: ${result.reason}`, result.missingUsersReadScope);
  return result.value;
}

// ─── shared handoff persistence ───────────────────────────────────────────────

/**
 * Normalized X credentials as captured at a handoff. `scope` is the ONLY evidence of the
 * grant: it must come from a provider response that PROVED it (the token exchange or a
 * server-side refresh), never from a requested or client-supplied value.
 */
export interface XHandoffTokens {
  accessToken: string;
  refreshToken?: string;
  /** X token lifetime in seconds. Supabase's session expiry is NOT an X expiry. */
  expiresIn?: number;
  /** Space-separated scope set the provider proved. Absent = unproven. */
  scope?: string;
}

export interface XPersistInput {
  userId: string;
  workspaceId: string;
  /** Profile already verified against the provider identity subject by the caller. */
  profile: XProfile;
  tokens: XHandoffTokens;
}

/** The jsonb payload of persist_x_connection(): the persisted account. */
interface PersistXConnectionResult {
  account: ConnectedAccount;
}

/** The grant proof the handoff actually obtained. Safe to log: ids, booleans, enums, scope NAMES. */
export interface XGrantProofEvidence {
  

  scopePresent: boolean;
  

  scopeNames?: string[];
  /** Whether the proof refresh was reachable, and how it ended. */
  proofRefresh: 'not_needed' | 'succeeded' | 'failed';
  /** The proof refresh's originating HTTP status (null for transport, 200 on success). */
  proofStatus: number | null;
  /** The allowlisted OAuth code when the provider rejected the proof refresh. */
  proofOAuthCode?: string;
  

  proofFailure?: 'transient' | 'definitive';
  

  grantCarriedForward?: boolean;
  /** The proof refresh's attempt clock. */
  attemptedAt: string | null;
  

  expiryState: 'valid' | 'expired' | 'unknown';
}

type XReconnectReason = 'refresh_token_missing' | 'grant_unproven' | 'grant_incomplete' | 'proof_refresh_failed';

/** A usable credential pair and all five persisted capabilities are required for connected work. */
export type XHandoffResult =
  | {
    status: 'ready';
    account: ConnectedAccount;
    grant: XGrantProofEvidence;
  }
  | {
    status: 'reconnect_required';
    reason: XReconnectReason;
    account: ConnectedAccount | null;
    grant: XGrantProofEvidence;
  };



function logHandoff(fields: { workspaceId: string; userId: string } & XGrantProofEvidence & {
  outcome: 'ready' | 'reconnect_required';
  reason?: XReconnectReason;
}): void {
  logEvent('connections/x', 'handoff', {
    workspaceId: fields.workspaceId,
    // The operator's entry point is the [auth/callback] line, which carries `user_id` (not the
    // workspace); carrying it here makes the login-path grant proof exactly greppable from the line
    // they already have instead of a timestamp-only inference.
    userId: fields.userId,
    outcome: fields.outcome,
    ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
    scopePresent: fields.scopePresent,
    ...(fields.scopeNames !== undefined ? { scopeNames: fields.scopeNames } : {}),
    proofRefresh: fields.proofRefresh,
    proofStatus: fields.proofStatus,
    ...(fields.proofOAuthCode !== undefined ? { proofOAuthCode: fields.proofOAuthCode } : {}),
    ...(fields.proofFailure !== undefined ? { proofFailure: fields.proofFailure } : {}),
    ...(fields.grantCarriedForward !== undefined
      ? { grantCarriedForward: fields.grantCarriedForward }
      : {}),
    attemptedAt: fields.attemptedAt,
    expiryState: fields.expiryState,
  });
}



const X_GRANT_REFUSAL_CODES: Record<string, true> = { invalid_grant: true };



function classifyXProofFailure(
  proofStatus: number | null,
  proofOAuthCode: string | undefined,
): 'transient' | 'definitive' {
  if (proofStatus === null || proofStatus >= 500 || proofStatus === 429) return 'transient';
  return proofOAuthCode !== undefined && X_GRANT_REFUSAL_CODES[proofOAuthCode] === true
    ? 'definitive'
    : 'transient';
}

export async function persistXConnection(input: XPersistInput): Promise<XHandoffResult> {
  const { userId, workspaceId, profile } = input;
  const initialRefreshToken = input.tokens.refreshToken;
  if (!initialRefreshToken) {
    const scopeNames = scopeNamesFrom(input.tokens.scope);
    const grant: XGrantProofEvidence = {
      scopePresent: scopeProvesGrant(input.tokens.scope),
      scopeNames,
      // No proof refresh is even reachable: there is no refresh credential to prove with.
      proofRefresh: 'not_needed',
      proofStatus: null,
      attemptedAt: null,
      expiryState: 'unknown',
    };
    logHandoff({ workspaceId, userId, outcome: 'reconnect_required', reason: 'refresh_token_missing', ...grant });
    return {
      status: 'reconnect_required',
      reason: 'refresh_token_missing',
      account: null,
      grant,
    };
  }

  const admin = createAdminSupabase();

  // The active connection, if any, is the account the runtime refresh path locks on; the
  // handoff serializes on that same boundary rather than inventing a second one.
  const activeLookup = await admin
    .from('social_accounts')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .maybeSingle();
  if (activeLookup.error) {
    throw new Error(`X handoff active-account lookup failed: ${activeLookup.error.message}`);
  }
  const activeId = activeLookup.data ? String(activeLookup.data.id) : null;

  const persist = async (lease?: XAccountLease): Promise<XHandoffResult> => {
    let tokens = input.tokens;
    let proofRefresh: XGrantProofEvidence['proofRefresh'] = 'not_needed';
    let proofStatus: number | null = null;
    let proofOAuthCode: string | undefined;
    let proofFailure: 'transient' | 'definitive' | undefined;
    let attemptedAt: string | null = null;
    if (!tokens.scope) {
      // The Supabase integration path proves no grant: neither the session nor the authorize
      // response carries X's scope set. One refresh under the same X client credentials is
      // the proof; its response supplies expiry and scope when X returns them. It runs through
      // the instrumented boundary so a REJECTED proof is distinguishable from a scope-less
      // success - previously both collapsed into the same silent `grant_unproven`.
      try {
        const proof = await refreshXCredsForGrantProof(initialRefreshToken, {
          feature: 'oauth_grant_proof', userId, workspaceId, xAccountId: profile.id, scopeId: crypto.randomUUID(),
          ...(lease && { signal: lease.signal }),
        });
        tokens = {
          accessToken: proof.tokens.access_token,
          refreshToken: proof.tokens.refresh_token ?? initialRefreshToken,
          expiresIn: proof.tokens.expires_in,
          scope: proof.tokens.scope,
        };
        proofRefresh = 'succeeded';
        proofStatus = 200;
        attemptedAt = proof.attemptedAt;
      } catch (err) {
        // An aborted proof may already have rotated the input. Never save it over a newer pair.
        lease?.signal.throwIfAborted();
        // Keep the provider-issued token set; the grant stays unproven BY THIS ATTEMPT. The
        // failure is RECORDED with its status and allowlisted code - never its message - and
        // CLASSIFIED, because whether it may destroy a grant already proven is decided by its
        // class: only a definitive provider refusal about the grant itself is evidence the
         
        proofRefresh = 'failed';
        attemptedAt = new Date().toISOString();
        if (err instanceof XTokenRefreshError) {
          proofStatus = err.status;
          if (err.oauthCode !== undefined) proofOAuthCode = err.oauthCode;
        }
        proofFailure = classifyXProofFailure(proofStatus, proofOAuthCode);
      }
    }

    // The DECISION keeps its semantics for every case EXCEPT the transient proof failure: split on
     
    // NEVER carried forward - that rule holds for a DEFINITIVE refusal and for a grant proven
    // absent, and it does NOT hold when the provider never re-evaluated the grant at all.
    const grantedScopes = tokens.scope?.split(/\s+/).filter(Boolean);
    // An empty proven set is UNKNOWN, not "proved nothing": it must neither fabricate a grant nor
    // let the handoff report ready while the projection says reconnect-required.
    // ONE rule shared with every other `scopePresent` signal (the proof was the reviewer's MINOR-2:
    // the same field name was previously derived three ways and could contradict itself).
    const provenScopes = scopeProvesGrant(tokens.scope) ? grantedScopes ?? null : null;
     
    // neither that it is intact nor that it is gone. The set an earlier handoff PROVED is
    // therefore re-sent instead of being replaced by nothing, because `persist_x_connection`
    // writes `meta = v_meta`: omitting the key IS the erasure. The row is re-read HERE, inside
    // the per-account lock and immediately before the RPC, never at function entry - a snapshot
    // taken before the network proof could resurrect a grant a concurrent DEFINITIVE-refusal
    // handoff legitimately cleared in that window.
    let carriedForwardScopes: string[] | null = null;
    if (provenScopes === null && proofFailure === 'transient') {
      const currentLookup = await admin
        .from('social_accounts')
        .select('meta')
        .eq('workspace_id', workspaceId)
        .eq('platform', 'x')
        .is('disconnected_at', null)
        .maybeSingle();
      if (currentLookup.error) {
        throw new Error(`X handoff prior-grant read failed: ${currentLookup.error.message}`);
      }
      const currentMeta = (currentLookup.data?.meta ?? null) as Record<string, unknown> | null;
      // Identity-gated exactly like the migration's in-place branch: one account's proven set is
      // never carried onto another's connection, and a legacy row without a recorded id never
      // matches, so the grant still stays UNKNOWN there.
      carriedForwardScopes = typeof currentMeta?.xUserId === 'string' && currentMeta.xUserId === profile.id
        ? grantedScopesFrom(currentMeta)
        : null;
    }
    // What the write persists: a freshly proven set whenever the proof observed one, the prior
    // proven set on a transient failure, and NOTHING when the provider definitively refused the
    // grant or the proof proved nothing at all.
    const persistedScopes = provenScopes ?? carriedForwardScopes;
    // The REPRODUCED names are the set THIS ATTEMPT observed, shape-filtered so a provider token
    // that is not a plain scope name is never written onto a log line - and OMITTED entirely when
    // this attempt observed nothing (a carried-forward grant), so a prior set can never read as if
     
    const scopeNames = scopeNamesFrom(tokens.scope);
    const observedNames = carriedForwardScopes ? undefined : scopeNames;
    const credentials: Record<string, unknown> = { accessToken: tokens.accessToken };
    if (tokens.refreshToken) credentials.refreshToken = tokens.refreshToken;

    const writeSignal = lease && await lease.beforeWrite();
    const save = admin.rpc('persist_x_connection', {
      p_user_id: userId,
      p_workspace_id: workspaceId,
      p_account_ref: `@${profile.username}`,
      p_display_name: profile.name?.trim() || profile.username,
      p_language: 'en',
      p_encrypted_credentials: encryptCredentials(credentials),
      // X expiry is written ONLY from an X token response; null means UNKNOWN, so the
      // runtime refresh path is what validates the credential later.
      p_token_expires_at:
        typeof tokens.expiresIn === 'number' && Number.isFinite(tokens.expiresIn)
          ? new Date(Date.now() + tokens.expiresIn * 1000).toISOString()
          : null,
      // Store the subscription tier ONLY when X returned it, so the detection
      // chain (isXPremium -> charLimit) can unlock the 25K limit for any PAID tier.
      // X subscription_type enum: "None" => free (280); "Basic" / "Premium" /
      // "PremiumPlus" => paid (25K, every paid tier incl. Basic since Oct 2023).
      // Absent => free (the safe 280 default).
      // avatarUrl (raw _normal variant, upsized at render): the connected account's
      // own profile image, so the X reply composer reads as "reply as you". Stored
      // only when X returned it; absent => the composer shows the PostMine mark.
      // granted_scopes is written ONLY from a provider response that PROVED it - either THIS
      // handoff's proof, or the proof an earlier handoff landed and this one could not
      // re-evaluate (a transient failure). It is never fabricated from the scopes this journey
       
      p_meta: {
        xUserId: profile.id,
        ...(profile.subscription_type ? { subscription_type: profile.subscription_type } : {}),
        ...(profile.profile_image_url ? { avatarUrl: profile.profile_image_url } : {}),
        ...(persistedScopes ? { granted_scopes: persistedScopes } : {}),
      },
       
      // so the RPC's consent argument is always false and the grant alone decides nothing here.
      p_consent_requested: false,
    });
    const { data, error } = await (writeSignal ? save.abortSignal(writeSignal) : save);

    if (error) {
      if ((error as { code?: string }).code === '23505') throw new ConnectAlreadyError();
      throw new Error(`X handoff persistence failed: ${error.message}`);
    }
    // The RPC is the trust boundary for its own payload: refuse an unexpected shape rather
    // than reading fields that may not exist.
    if (!data || typeof data !== 'object' || !('account' in data)) {
      throw new Error('X handoff persistence failed: unexpected persist_x_connection payload');
    }
    const row = data as PersistXConnectionResult;
    // `scopePresent` and `scopeNames` describe what THIS attempt OBSERVED; `grantCarriedForward`
    // says the persisted set came from an earlier proof the transient failure could not
    // re-evaluate. The three states stay distinguishable: observed-and-echoed (`scopePresent`
    // true), observed-and-not-echoed (`proofRefresh` succeeded, `scopePresent` false), and NOT
     
    const grant: XGrantProofEvidence = {
      scopePresent: provenScopes !== null,
      // ABSENT on the carried-forward state: this attempt echoed nothing, so listing a prior set
      // here would assert an observation that never happened.
      ...(observedNames ? { scopeNames: observedNames } : {}),
      proofRefresh,
      proofStatus,
      ...(proofOAuthCode !== undefined ? { proofOAuthCode } : {}),
      ...(proofFailure !== undefined ? { proofFailure } : {}),
      ...(carriedForwardScopes ? { grantCarriedForward: true } : {}),
      attemptedAt,
      expiryState: 'unknown',
    };
    if (projectXGrant(persistedScopes).reconnectRequired) {
      const reason = persistedScopes ? 'grant_incomplete'
        : proofRefresh === 'failed' ? 'proof_refresh_failed' : 'grant_unproven';
      logHandoff({ workspaceId, userId, outcome: 'reconnect_required', reason, ...grant });
      return { status: 'reconnect_required', reason, account: row.account, grant };
    }
    logHandoff({ workspaceId, userId, outcome: 'ready', ...grant });
    return { status: 'ready', account: row.account, grant };
  };

  return activeId
    ? withXAccountLock(activeId, { admin, workspaceId }, persist)
    : persist();
}
