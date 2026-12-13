


import 'server-only';

import { PublishError, type SocialAccountRow } from '../types';
import { logWarn, truncate } from '@/lib/log';
import type { XCredentials } from '@/lib/services/x';
import { createAdminSupabase } from '@/lib/services/supabase';
import {
  defaultXTokenDeps,
  ensureFreshXCreds,
  refreshXCredsForStoredGrantProof,
  type XStoredGrantProof,
  type XTokenDeps,
} from '@/lib/services/x-token';
import {
  grantedScopesFrom,
  projectXConnection,
  type XCapabilities,
} from '@/lib/connections/x-connection-view';

export type XCapabilityName = keyof XCapabilities;

/** The X operations whose provider I/O must be authorized first. */
export type XGatedOperation = 'post' | 'media';

/**
 * Endpoint capabilities from X OpenAPI 2.175
 *   POST /2/tweets               tweet.write + tweet.read + users.read
 *   POST /2/media/upload         media (also required for /2/media/metadata)
 * This table names capabilities, never scopes: the scope -> capability mapping has exactly one
 * home (`x-connection-view.ts`).
 */
export const X_OPERATION_CAPABILITIES: Record<XGatedOperation, readonly XCapabilityName[]> = {
  post: ['identity', 'read', 'publish'],
  media: ['media'],
};

/**
 * Plain-language capability names for the refusal message. UX copy belongs to X-3; this is the
 * minimum needed for a refusal a user can act on.
 */
const CAPABILITY_LABEL: Record<XCapabilityName, string> = {
  identity: 'access your X account',
  read: 'read X posts',
  publish: 'publish posts',
  media: 'upload media',
  offline: 'keep the connection refreshed',
};

 
const LOG_DOMAIN = 'x-capability';

const UNPROVEN_MESSAGE =
  'X did not confirm which permissions this connection holds - reconnect X to continue.';

/**
 * A concurrent writer rotated this connection's credential and its grant is still unknown, so this
 * attempt cannot say anything about the connection's health: it made no provider call and may
 * simply have raced the writer's grant write. Deliberately NOT the reconnect wording - the publish
 * is retryable and the connection is not known broken.
 */
const UNPROVEN_RACE_MESSAGE =
  'Another publish was proving this X connection at the same time and the result is not visible yet - try again.';

const NOT_LIVE_MESSAGE = 'This X connection is no longer live - reconnect X to continue.';

/** The persisted connection fields a capability decision is allowed to read. */
export type XGateAccount = Pick<
  SocialAccountRow,
  'id' | 'workspace_id' | 'platform' | 'disconnected_at' | 'encrypted_credentials' | 'token_expires_at' | 'meta'
>;

/**
 * The capability set the ONE X-1 projection derives from a persisted grant. A capability whose
 * scope the provider never proved - including a grant that is still UNKNOWN - is reported
 * false, never assumed.
 */
export function xCapabilitiesFor(meta: Record<string, unknown> | null): XCapabilities {
  // Only `meta` decides a capability, so the neutral presentation fields the projection also
  // copies through carry nothing this decision reads.
  return projectXConnection({ account_ref: '', status: 'ok', token_expires_at: null, meta }).capabilities;
}

/** The required capabilities a persisted grant does NOT prove (empty = fully permitted). */
export function missingXCapabilities(
  meta: Record<string, unknown> | null,
  operations: readonly XGatedOperation[],
): XCapabilityName[] {
  const capabilities = xCapabilitiesFor(meta);
  return requiredCapabilities(operations).filter((capability) => !capabilities[capability]);
}

function requiredCapabilities(operations: readonly XGatedOperation[]): XCapabilityName[] {
  const required = new Set<XCapabilityName>();
  for (const operation of operations) {
    for (const capability of X_OPERATION_CAPABILITIES[operation]) required.add(capability);
  }
  return [...required];
}

/**
 * The capabilities that make the CONNECTION able to publish at all. A shortfall here means
 * publishing is unavailable for this connection, so the reconnect shape below is the honest
 * answer (and the card's Reconnect state is the right product outcome).
 */
const PUBLISH_CAPABILITIES: readonly XCapabilityName[] = ['identity', 'read', 'publish'];

/**
 * The typed reconnect outcome for a connection that cannot publish.
 *
 * `kind: 'auth'` plus the established `x_auth` code is deliberate on this path: publish-core
 * already flips the connection to `expired` (the card's Reconnect state) on it, and the schedule
 * projection already treats `x_auth` as a failure that PROVES no external request took effect -
 * which is exactly true here, since the gate refuses before any provider call. A capability
 * refusal must not masquerade as an unknown external outcome.
 */
function refusal(message: string): PublishError {
  return new PublishError('auth', 'x_auth', message);
}

/**
 * A refusal that names the missing capabilities, so the user knows what a reconnect adds.
 *
 * The KIND is not cosmetic. A shortfall confined to an endpoint-only grant (media upload) leaves
 * the connection perfectly able to publish text, so it must NOT be reported as an auth failure:
 * publish-core flips `status='expired'` on any auth-kind failure, and its readiness re-read then
 * skips every later target for that account - so one image-bearing post would disable text
 * publishing on a connection that was never broken. That class is refused as a PERMANENT
 * endpoint rejection instead, using the established zero-side-effect code: `x_bad_request` is in
 * both `PROVEN_NOT_SENT_ERROR_CODES` and its SQL twin, so the target stays cancellable,
 * reschedulable and retryable (a brand-new code would land outside both and strand it).
 */
function capabilityRefusal(missing: XCapabilityName[]): PublishError {
  const labels = missing.map((capability) => CAPABILITY_LABEL[capability]).join(' and ');
  const message = `X is connected without permission to ${labels} - reconnect X to grant it.`;
  const blocksPublishing = PUBLISH_CAPABILITIES.some((capability) => missing.includes(capability));
  return blocksPublishing ? refusal(message) : new PublishError('permanent', 'x_bad_request', message);
}

// ─── injectable deps ──────────────────────────────────────────────────────────

export interface XCapabilityGateDeps {
  /** The accepted proactive refresh, which owns the lock, the rotation and the persistence. */
  refreshCreds: typeof ensureFreshXCreds;
  /**
   * The ONE bounded grant-proof rotation. It records a grant it proves INSIDE its own lock; the
   * third argument is that in-lock writer.
   */
  proveStoredGrant: (
    account: Pick<SocialAccountRow, 'id' | 'encrypted_credentials' | 'token_expires_at'>,
    token: XTokenDeps,
    persistProvenGrant: (scopes: string[]) => Promise<void>,
  ) => Promise<XStoredGrantProof>;
  /** Token-endpoint deps for that service (production default; deterministic test seam). */
  token: () => XTokenDeps;
  /** X-1's live-row meta patch: records a proven grant without replacing the column. */
  persistGrantedScopes: (accountId: string, scopes: string[]) => Promise<void>;
  /**
   * The persisted grant of a LIVE connection, for the concurrent-proof case: a loser's own
   * refresh never runs, so the grant a racing attempt just proved is only visible by re-reading.
   */
  loadGrantedScopes: (accountId: string) => Promise<string[] | null>;
}

function defaultGateDeps(): XCapabilityGateDeps {
  return {
    refreshCreds: ensureFreshXCreds,
    proveStoredGrant: (row, token, persistProvenGrant) =>
      refreshXCredsForStoredGrantProof(row, token, persistProvenGrant),
    token: defaultXTokenDeps,
    persistGrantedScopes: async (accountId, scopes) => {
      const admin = createAdminSupabase();
      const { error } = await admin.rpc('merge_social_account_meta', {
        p_account_id: accountId,
        p_patch: { granted_scopes: scopes },
      });
      if (error) throw new Error(`merge_social_account_meta failed: ${error.message}`);
    },
    loadGrantedScopes: async (accountId) => {
      const admin = createAdminSupabase();
      const { data, error } = await admin
        .from('social_accounts')
        .select('meta')
        .eq('id', accountId)
        .is('disconnected_at', null)
        .maybeSingle();
      if (error) throw new Error(`granted scope reload failed: ${error.message}`);
      return grantedScopesFrom((data?.meta ?? null) as Record<string, unknown> | null);
    },
  };
}

// ─── proof ────────────────────────────────────────────────────────────────────

/**
 * ONE bounded proof attempt for a connection whose grant is UNKNOWN.
 *
 * A single call into the ACCEPTED refresh service's identity-guarded grant-proof rotation, so the
 * attempt happens under the SAME per-account lock the runtime refresh takes and keeps the
 * double-check, the rotation and the retirement guard, and this gate never calls the token
 * endpoint itself. Only the scope set the provider returned is observed here, so there is no
 * second refresh writer and no second rotation path.
 *
 * The rotation is guarded by the stored access token's IDENTITY rather than an expiry window, so
 * two concurrent proofs produce ONE rotation: the loser returns the winner's credentials and
 * observes no scope of its own. That is why the caller re-reads the persisted grant before
 * concluding anything - see `authorizeXOperation`.
 *
 * A connection with no refresh token is not refreshed at all: the service returns the stored
 * credentials and nothing is proven. The refusal causes are therefore: no refresh token, a failed
 * refresh, or a 2xx that echoes no `scope`. A stored expiry of `null` is NOT one of them - the
 * proof carries no expiry window, precisely so an UNKNOWN-grant row with a healthy (or unknown)
 * expiry is still provable.
 */
async function proveGrant(
  account: XGateAccount,
  deps: XCapabilityGateDeps,
): Promise<{ creds: XCredentials; scopes: string[] | null; rotatedByAnother: boolean }> {
  const observed: { scopes: string[] | null; attempted: boolean } = { scopes: null, attempted: false };
  const token = deps.token();
  const proof = await deps.proveStoredGrant(
    {
      id: account.id,
      encrypted_credentials: account.encrypted_credentials,
      token_expires_at: account.token_expires_at,
    },
    {
      ...token,
      refreshAccessToken: async (refreshToken, scope) => {
        observed.attempted = true;
        const tokens = await token.refreshAccessToken(refreshToken, scope);
        // The token response is the ONLY server-side evidence of the granted set: an absent or
        // empty `scope` proves nothing and is never read as an (empty) grant.
        observed.scopes = grantedScopesFrom(
          tokens.scope ? { granted_scopes: tokens.scope.split(/\s+/).filter(Boolean) } : null,
        );
        return tokens;
      },
    },
    // Written INSIDE the proof's lock, before it is released, so a concurrent caller's re-read of
    // the grant can never precede this record. Best-effort, exactly as it was: the decision for
    // THIS call comes from the provider response above, so a failed write must not fail a publish
     
    (scopes) => persistProof(account.id, scopes, deps),
  );
  // Only a rotation this call did NOT perform can hide a grant behind a concurrent winner.
  return {
    creds: proof.creds,
    scopes: observed.scopes,
    rotatedByAnother: !observed.attempted && proof.rotatedByAnother,
  };
}



async function persistProof(
  accountId: string,
  scopes: string[],
  deps: XCapabilityGateDeps,
): Promise<void> {
  try {
    await deps.persistGrantedScopes(accountId, scopes);
  } catch (error) {
    logWarn(LOG_DOMAIN, 'proof_persist_failed', {
      account: accountId,
      error: truncate(error instanceof Error ? error.message : String(error), 200),
    });
  }
}

// ─── public API ─────────────────────────────────────────────────────────────────

/**
 * Authorize one X provider operation against the persisted, owner-scoped connection, and return
 * the credentials it may run with. Throws a typed reconnect/capability `PublishError` (and
 * performs ZERO provider calls) when the connection's proven grant does not cover the
 * operations, when a proof attempt proves nothing, or when the row is no longer a live X
 * connection. Client-supplied values cannot reach this decision: the account row is the
 * server-side stored record.
 */
export async function authorizeXOperation(input: {
  account: XGateAccount;
  operations: readonly XGatedOperation[];
  deps?: Partial<XCapabilityGateDeps>;
}): Promise<XCredentials> {
  const { account, operations } = input;
  if (account.platform !== 'x' || account.disconnected_at !== null) throw refusal(NOT_LIVE_MESSAGE);
  const deps: XCapabilityGateDeps = { ...defaultGateDeps(), ...input.deps };

  if (grantedScopesFrom(account.meta) !== null) {
    const missing = missingXCapabilities(account.meta, operations);
    if (missing.length > 0) throw capabilityRefusal(missing);
    return deps.refreshCreds(account);
  }

  // UNKNOWN grant: prove once, then decide on the proven evidence only.
  const proof = await proveGrant(account, deps);
  // A grant this call proved was already recorded INSIDE the proof's lock (see `proveGrant`), so
  // there is nothing left to write here. A call that performed no rotation of its own holds no
  // grant evidence, so it re-reads the row - and because the winner's write is inside the lock,
  // that re-read cannot precede it. A connection with no proof machinery pays nothing.
  const scopes = proof.scopes
    ?? (proof.rotatedByAnother ? await deps.loadGrantedScopes(account.id) : null);
  if (!scopes && proof.rotatedByAnother) {
    // Another writer rotated the credential yet the grant is STILL unrecorded. That is the
     
    // health: it made ZERO provider calls. RETRYABLE is the honest outcome; classifying it as auth
    // would make publish-core set status='expired' and every later publish skip as
    // account_expired, a user-visible false Reconnect on a connection that may be perfectly fine.
    //
    // The CODE is `x_auth` while the KIND is `transient`, and the split is deliberate:
    // `x_auth` is in BOTH `PROVEN_NOT_SENT_ERROR_CODES` and its SQL twin
    // (`private.post_schedule_proven_not_sent`), which is what keeps a zero-provider-call failure
    // cancellable/reschedulable/retryable in the schedule plane. `x_5xx` is NOT in that set, so a
    // transient with that code would strand the target as reconcile-only - the opposite of the
    // retryable outcome this branch is for. `kind` is what publish-core flips the account on, and
    // it stays non-auth, so nothing latches. `classifyPublishOutcome` keys the Reconnect UI on the
    // code `auth` plus the message regex, and UNPROVEN_RACE_MESSAGE deliberately contains none of
    // those tokens - so the user sees a retryable failure, not "Reconnect X".
    throw new PublishError('transient', 'x_auth', UNPROVEN_RACE_MESSAGE);
  }
  if (!scopes) throw refusal(UNPROVEN_MESSAGE);
  const missing = missingXCapabilities({ granted_scopes: scopes }, operations);
  if (missing.length > 0) throw capabilityRefusal(missing);
  // The proof's own refresh produced these credentials: never refresh twice for one publish.
  return proof.creds;
}
