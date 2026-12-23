/**
 * GET /api/auth/callback
 *
 * OAuth callback handler for Supabase Auth providers.
 * Exchanges the one-time code for a session, then redirects to `next`.
 *
 * Query params:
 *   code  - PKCE code from the OAuth provider (required)
 *   next  - redirect path after login (optional, default /en/dashboard)
 *
 * Security: `next` is validated - must start with '/' and not '//' and
 * must not contain a scheme (no 'http://'). Any invalid value falls back
 * to /en/dashboard.
 */

import { after, NextResponse, type NextRequest } from 'next/server';
import { cookies } from 'next/headers';
import { createServerSupabase, createAdminSupabase } from '@/lib/services/supabase';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { trackServer } from '@/lib/analytics-server';
import { syncConsentCookieToStore } from '@/lib/analytics-consent';
import { sanitizePostLoginNext } from '@/lib/auth/safe-next';
import { X_CIRCLE_NEXT } from '@/lib/x-circle/sign-in';
import { pkceVerifierCookieNames, staleAuthCookieNames } from '@/lib/auth/supabase-cookies';
import type { AuthAnalyticsProvider } from '@/lib/analytics-events';
import { logEvent, logWarn } from '@/lib/log';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { createOAuthTerminalOperation } from '@/lib/connections/oauth-operation';
import { ensureWorkspace } from '@/lib/workspace';
import { xUsernameFromIdentity } from '@/lib/tone/writer';
import { activateToneFromX } from '@/lib/tone/activate-from-x';
import { startConnectedAccountOnboarding } from '@/lib/onboarding/server';
import { runPostConnectWindows } from '@/lib/x-analytics/post-connect';
import { requestConnectWindows } from '@/lib/x-analytics/connect-windows';
import {
  ConnectAlreadyError,
  fetchProfile,
  persistXConnection,
  XProfileFetchError,
} from '@/lib/connections/x';
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import type { XProfile } from '@/lib/x-gateway/types';
import { afterTask } from '@/lib/telemetry/after-task';

/** Background onboarding keeps its existing bounded five-minute invocation budget, as in the X connect callback. */
export const maxDuration = 300;

const FALLBACK_LOCALE = 'en';
const FALLBACK_PATH = `/${FALLBACK_LOCALE}/dashboard`;
const ONBOARDING_PATH = `/${FALLBACK_LOCALE}/onboarding`;
type AnalyticsAuthUser = {
  identities?: Array<{ provider?: unknown; last_sign_in_at?: unknown }> | null;
  app_metadata?: { providers?: unknown; provider?: unknown } | null;
};



function completedProvider(user: AnalyticsAuthUser | null | undefined): string | null {
  const newestIdentity = (user?.identities ?? [])
    .map((identity) => ({
      provider: typeof identity.provider === 'string' ? identity.provider : null,
      signedInAt:
        typeof identity.last_sign_in_at === 'string'
          ? Date.parse(identity.last_sign_in_at)
          : Number.NaN,
    }))
    .filter(
      (identity): identity is { provider: string; signedInAt: number } =>
        identity.provider !== null && Number.isFinite(identity.signedInAt),
    )
    .sort((a, b) => b.signedInAt - a.signedInAt)[0]?.provider;
  if (newestIdentity) return newestIdentity;

  const providers = user?.app_metadata?.providers;
  if (Array.isArray(providers)) {
    // Supabase documents this only as the set of usable providers, not as a
    // recency-ordered list. Tail selection is therefore a best-effort fallback
    // for older payloads that omit timestamped identities.
    for (let index = providers.length - 1; index >= 0; index -= 1) {
      const provider = providers[index];
      if (typeof provider === 'string') return provider;
    }
  }

  return typeof user?.app_metadata?.provider === 'string' ? user.app_metadata.provider : null;
}




async function hasNoWorkspaceYet(userId: string): Promise<boolean> {
  try {
    const admin = createAdminSupabase();
    const { data, error } = await admin
      .from('workspaces')
      .select('id')
      .eq('owner_id', userId)
      .limit(1)
      .maybeSingle();
    return !error && !data;
  } catch {
    return false;
  }
}


function withConnectedMarker(path: string, provider: 'x_link'): string {
  const url = new URL(path, 'https://postmine.local');
  url.searchParams.set('connected', provider);
  return `${url.pathname}${url.search}${url.hash}`;
}

function withErrorMarker(path: string, error: 'auth' | 'email_exists' | 'x_identity_collision' | 'provider_refused'): string {
  const url = new URL(path, 'https://postmine.local');
  url.searchParams.set('error', error);
  return `${url.pathname}${url.search}${url.hash}`;
}

 
async function clearAuthCookies(response: NextResponse, request: NextRequest): Promise<void> {
  const cookieStore = await cookies();
  const names = staleAuthCookieNames([
    ...request.cookies.getAll().map((cookie) => cookie.name),
    ...cookieStore.getAll().map((cookie) => cookie.name),
  ]);
  for (const name of names) {
    cookieStore.set(name, '', { path: '/', maxAge: 0 });
    response.cookies.set(name, '', { path: '/', maxAge: 0 });
  }
}



async function redirectToLoginCleared(
  origin: string,
  request: NextRequest,
  redirectTo: string,
  error: 'auth' | 'email_exists' | 'provider_disabled' = 'auth',
): Promise<NextResponse> {
  const response = NextResponse.redirect(`${origin}/en/login?error=${error}&next=${encodeURIComponent(redirectTo)}#`);
  await clearAuthCookies(response, request);
  return response;
}

function redirectToUnreadableAuth(
  origin: string,
  suppressInheritedFragment = false,
): NextResponse {
  const emptyFragment = suppressInheritedFragment ? '#' : '';
  return NextResponse.redirect(`${origin}/en/login?error=auth&expired=1${emptyFragment}`);
}

function clearPkceVerifierCookies(response: NextResponse, request: NextRequest): void {
  const verifierNames = pkceVerifierCookieNames(
    request.cookies.getAll().map((cookie) => cookie.name),
  );
  for (const name of verifierNames) {
    response.cookies.set(name, '', { path: '/', maxAge: 0 });
  }
}

async function resolveCallbackAuth() {
  let auth = await resolveServerAuth();
  if (auth.error) auth = await resolveServerAuth();
  return auth;
}

async function handleCallback(
  request: NextRequest,
  operation: ReturnType<typeof createOAuthTerminalOperation>,
) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get('code');
  const nextParam = searchParams.get('next');
  const linkProviderParam = searchParams.get('link_provider');
  const linkProvider = linkProviderParam === 'x' ? 'x' : null;
  const redirectTo = sanitizePostLoginNext(nextParam, FALLBACK_PATH);
  const providerIntent = searchParams.get('provider');
  if ((linkProviderParam !== null && linkProviderParam !== 'x') ||
      (providerIntent !== null && providerIntent !== 'x') ||
      searchParams.has('github_install_intent')) {
    operation.finish('failed', 'provider_rejected');
    return redirectToLoginCleared(origin, request, redirectTo, 'provider_disabled');
  }

  // Only a verified permanent session may preserve its credentials after an
  // explicit identity-link refusal. Ordinary sign-in failures clear stale OAuth state.
  const supabaseErrorCode = searchParams.get('error_code');
  const oauthError = searchParams.get('error') ?? supabaseErrorCode;
  if (oauthError) {
    const isIdentityCollision =
      supabaseErrorCode === 'email_exists' ||
      supabaseErrorCode === 'identity_already_exists' ||
      oauthError === 'email_exists' ||
      oauthError === 'identity_already_exists';
    // Retry an unreadable claims check once before deciding whether cookies are stale.
    const auth = await resolveCallbackAuth();

    if (auth.error) {
      // Do not discard an existing permanent session when verification is unavailable.
      operation.finish('failed', 'session_unreadable');
      return redirectToUnreadableAuth(origin, true);
    }

    if (auth.user && linkProvider) {
      logWarn('auth/callback', 'identity_link_refused', {
        provider: linkProvider,
        reason: isIdentityCollision ? 'identity_collision' : 'provider_refused',
      });
      const response = NextResponse.redirect(`${origin}${withErrorMarker(
        redirectTo,
        isIdentityCollision ? 'x_identity_collision' : 'provider_refused',
      )}`);
      clearPkceVerifierCookies(response, request);
      operation.finish('canceled', isIdentityCollision ? 'identity_collision' : 'provider_refused', {
        user_id: auth.user.id,
        provider: linkProvider,
      });
      return response;
    }

    // Confirmed ordinary sign-in refusal: clear the failed OAuth state.
    logWarn('auth/callback', 'provider_refused', {
      reason: isIdentityCollision ? 'identity_collision' : 'provider_refused',
    });
    operation.finish('canceled', isIdentityCollision ? 'identity_collision' : 'provider_refused');
    return redirectToLoginCleared(
      origin,
      request,
      redirectTo,
      isIdentityCollision ? 'email_exists' : 'auth',
    );
  }

  // Supabase can return identity-link failures only in the URL fragment, which
  // never reaches this server callback. A live initiating session plus the
  // explicit link marker proves this code-less request is that return leg.
  if (!code) {
    if (linkProvider) {
      const auth = await resolveCallbackAuth();
      if (auth.error) {
        // Claims are still unreadable after the retry, so the callback cannot
        // prove these cookies are stale. Preserve them for the next auth read.
        operation.finish('failed', 'session_unreadable');
        return redirectToUnreadableAuth(origin, true);
      }
      if (auth.user) {
        const response = NextResponse.redirect(`${origin}${redirectTo}`);
        clearPkceVerifierCookies(response, request);
        operation.finish('canceled', 'missing_code', {
          user_id: auth.user.id,
          provider: linkProvider,
        });
        return response;
      }
    }

    // Genuinely code-less direct hits and cancelled ordinary sign-ins still
    // clear stale auth and verifier cookies before the next attempt.
    operation.finish('canceled', 'missing_code');
    return redirectToLoginCleared(origin, request, redirectTo);
  }

  const linkingAuth = linkProvider ? await resolveCallbackAuth() : null;
  if (linkProvider && !linkingAuth?.user) {
    operation.finish('failed', 'auth_required');
    return redirectToLoginCleared(origin, request, redirectTo);
  }

  const supabase = await createServerSupabase();
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);

  if (error) {
    logWarn('auth/callback', 'session_exchange_failed', { reason: 'exchange_failed' });
    operation.finish('failed', 'exchange_failed');
    return redirectToLoginCleared(origin, request, redirectTo);
  }

  // Captured IMMEDIATELY after the exchange, while the provider tokens are still readable
  // server-side: Supabase exposes them only on this first session. They are the X credentials
  // and are NEVER the Supabase access/refresh pair.
  const supabaseAccessToken = data?.session?.access_token ?? null;
  const supabaseRefreshToken = data?.session?.refresh_token ?? null;
  const providerToken = data?.session?.provider_token ?? null;
  const providerRefreshToken = data?.session?.provider_refresh_token ?? null;

  // Analytics (no PII, only the OAuth provider):
  //  - `login` marks an authenticated session, every time.
   
  //    (no workspace yet). The lookup is awaited so the new-user decision is made
  //    before trackServer (which owns its own next/server `after` for PostHog);
  //    it is one indexed query on an infrequent login and never blocks the flow.
  const userId = data?.user?.id;
  const completed = completedProvider(data?.user);
  if (!userId || (linkingAuth?.user && linkingAuth.user.id !== userId) ||
      completed !== 'x' || data?.user?.is_anonymous) {
    await supabase.auth.signOut().catch(() => undefined);
    operation.finish('failed', 'provider_rejected', { user_id: userId });
    return redirectToLoginCleared(origin, request, redirectTo, 'provider_disabled');
  }
  let exchangeTokenVerified = true;
  let verifiedProfile: XProfile | null = null;
  if (!linkProvider) {
    const xIdentity = data.user.identities?.find((identity) => identity.provider === 'x');
    if (!xIdentity?.id || !providerToken) {
      await supabase.auth.signOut().catch(() => undefined);
      const code = !xIdentity?.id ? 'provider_rejected' : 'provider_token_absent';
      operation.finish('failed', code, { user_id: userId });
      return redirectToLoginCleared(origin, request, redirectTo, 'provider_disabled');
    }
    try {
      verifiedProfile = await fetchProfile(providerToken, { feature: 'oauth_signin', userId, scopeId: operation.operationId }, 'sign-in');
      if (verifiedProfile.id !== xIdentity.id) {
        await supabase.auth.signOut().catch(() => undefined);
        operation.finish('failed', 'provider_identity_mismatch', { user_id: userId });
        return redirectToLoginCleared(origin, request, redirectTo, 'provider_disabled');
      }
    } catch (cause) {
      const scopeUnverified = cause instanceof XProfileFetchError && cause.status === 403 && cause.missingUsersReadScope;
      const transient = cause instanceof XProfileFetchError &&
        (scopeUnverified || cause.status === null || cause.status === 429 || cause.status >= 500);
      if (!transient) {
        await supabase.auth.signOut().catch(() => undefined);
        operation.finish('failed', 'provider_rejected', { user_id: userId });
        return redirectToLoginCleared(origin, request, redirectTo, 'provider_disabled');
      }
      if (scopeUnverified) {
        logWarn('auth/callback', 'x_signin_proof_scope_unverified', { user_id: userId });
      }
      exchangeTokenVerified = false;
    }
  }

  // The provider token fields captured above must not survive in browser-readable session
  // persistence. exchangeCodeForSession wrote them into the SSR cookie, and @supabase/ssr's
  // DEFAULT_COOKIE_OPTIONS sets httpOnly:false (that is what lets the browser client hydrate), so
  // page JavaScript can read those chunks. Re-setting the session with ONLY the Supabase
  // credential pair rewrites that cookie without them - auth-js builds the persisted session from
  // exactly access_token/refresh_token/user/token_type/expires_*, never a provider field.
   
  // guarantee, so it must NOT be excluded here. The X connection handoff reads the LOCAL
  // providerToken captured at the exchange, never a re-read of the session.
  if (supabaseAccessToken && supabaseRefreshToken) {
    const { error: sanitizeError } = await supabase.auth.setSession({
      access_token: supabaseAccessToken,
      refresh_token: supabaseRefreshToken,
    });
    if (sanitizeError) {
      operation.finish('failed', 'session_sanitization_failed', { user_id: userId });
      return redirectToLoginCleared(origin, request, redirectTo);
    }
  }
  const provider: AuthAnalyticsProvider = 'x';
  const returnUrl = new URL(redirectTo, 'https://postmine.local');
  const completedLinkProvider = linkProvider === 'x' && returnUrl.searchParams.get('connections') === 'x'
    ? linkProvider
    : null;
  logEvent('auth/callback', 'provider_attributed', { provider });

  // The new-account decision is read BEFORE the handoff provisions a workspace: ensureWorkspace()
  // creates the row this lookup searches for, and the decision gates both the free starter
  // entitlement and the sign_up funnel event.
  const isNewAccount = userId ? await hasNoWorkspaceYet(userId) : false;

  // The verified X identity is handed off through the ONE shared persistence boundary. A failure
  // in ANY of this - provisioning included - concerns the CONNECTION, never the login: the session
  // stays and the connection is simply not established.
  let xConnectionWorkspaceId: string | null = null;
  let xReadyConnection: { workspaceId: string; xUserId: string; requestId: string | null } | null = null;
  if (userId && verifiedProfile && providerToken) {
    try {
      const workspace = await ensureWorkspace(userId);
      xConnectionWorkspaceId = workspace.id;
      const handoff = await persistXConnection({
        userId,
        workspaceId: workspace.id,
        profile: verifiedProfile,
        tokens: {
          accessToken: providerToken,
          ...(providerRefreshToken ? { refreshToken: providerRefreshToken } : {}),
        },
      });
      if (handoff.status === 'ready' && await canStartXRead({ userId, workspaceId: workspace.id, xUserId: verifiedProfile.id })) {
        // Recorded before the response, so the progress signal exists from the moment the sign-in is visible.
        const requestId = await requestConnectWindows({ workspaceId: workspace.id, xUserId: verifiedProfile.id });
        xReadyConnection = { workspaceId: workspace.id, xUserId: verifiedProfile.id, requestId };
      }
      if (handoff.status === 'reconnect_required') {
         
        // omitted `scope` - both read as the same failure. The split reason plus the grant
        // evidence makes the login journey answer the morning question on its own. Scope NAMES
        // only; no token, code, verifier or provider body.
        logWarn('auth/callback', 'x_connection_reconnect_required', {
          user_id: userId,
          reason: handoff.reason,
          ...(handoff.grant.grantCarriedForward ? { grantCarriedForward: true } : {}),
          scopePresent: handoff.grant.scopePresent,
          ...(handoff.grant.scopeNames !== undefined ? { scopeNames: handoff.grant.scopeNames } : {}),
          proofRefresh: handoff.grant.proofRefresh,
          proofStatus: handoff.grant.proofStatus,
          ...(handoff.grant.proofOAuthCode !== undefined
            ? { proofOAuthCode: handoff.grant.proofOAuthCode }
            : {}),
          attemptedAt: handoff.grant.attemptedAt,
          expiryState: handoff.grant.expiryState,
        });
      } else {
        // A ready grant was either observed now or carried forward after a transient proof failure.
        logEvent('auth/callback', 'x_connection_grant_proof', {
          user_id: userId,
          scopePresent: handoff.grant.scopePresent,
          ...(handoff.grant.scopeNames !== undefined ? { scopeNames: handoff.grant.scopeNames } : {}),
          proofRefresh: handoff.grant.proofRefresh,
          proofStatus: handoff.grant.proofStatus,
          ...(handoff.grant.grantCarriedForward !== undefined
            ? { grantCarriedForward: handoff.grant.grantCarriedForward }
            : {}),
        });
      }
    } catch (handoffCause) {
      // A conflicting account (23505) or a persistence failure never replaces a connection and
      // never invalidates the login.
      logWarn('auth/callback', 'x_connection_handoff_failed', {
        user_id: userId,
        reason: handoffCause instanceof ConnectAlreadyError ? 'already_connected' : 'persistence_failed',
      });
    }
  }
  // Loop guard: the stored X connection, read AFTER the handoff, decides (its projection, see the dashboard layout).
  // A handoff that could not run (no verified profile) leaves the decision to the dashboard.
  const storedView = userId && xConnectionWorkspaceId
    ? await readXConnectionView(userId, xConnectionWorkspaceId).catch(() => null)
    : null;
  const xReconnectRequired = storedView?.reconnectRequired === true;
  if (userId && isNewAccount) {
    void trackServer('sign_up', { userId, props: { provider, ...(redirectTo === X_CIRCLE_NEXT ? { surface: 'x_circle' } : {}) } });
  }
  void trackServer('login', { userId, props: { provider } });

   
  // the server-side store, back-filling a user who chose consent while logged out
  // so the cookieless Polar webhook can honour it for the `upgrade` money step.
  if (userId) void syncConsentCookieToStore(userId);

  // Voice detection is not part of authentication. The connection GET projects an unfinished
  // attempt as pending; keep its X lookup and full router walk alive after the redirect.
  if (userId && provider === 'x' && exchangeTokenVerified && !xReconnectRequired) {
    after(async () => {
      try {
        const username = xUsernameFromIdentity(data?.user);
        if (!username) return;
        const workspaceId = xConnectionWorkspaceId ?? (await ensureWorkspace(userId)).id;
        await activateToneFromX(workspaceId, username);
      } catch {
        logWarn('auth/callback', 'tone_activation_failed', { provider: 'x', reason: 'activation_failed' });
      }
    });
  }
  if (xReadyConnection && !xReconnectRequired) {
    const connection = xReadyConnection;
    after(afterTask('auth-callback', 'post_connect_failed', () => runPostConnectWindows(connection)));
  }
  const startsOnboarding = isNewAccount && xReadyConnection !== null && !xReconnectRequired;
  if (startsOnboarding) after(afterTask('auth-callback', 'onboarding_start_failed', () => startConnectedAccountOnboarding(userId)));

   
  // with the same local sign-out, and lands on login with the notice. Login waits for the user; it never redirects.
  if (xReconnectRequired) {
    operation.finish('partial', 'x_reconnect_required', {
      ...(userId ? { user_id: userId } : {}),
      provider,
    });
    const response = NextResponse.redirect(`${origin}/en/login?notice=x_reconnect&next=${encodeURIComponent(redirectTo)}`);
    await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
    await clearAuthCookies(response, request);
    return response;
  }

  const conversionPath = completedLinkProvider
    ? withConnectedMarker(redirectTo, 'x_link')
    : startsOnboarding && (redirectTo === FALLBACK_PATH || redirectTo === X_CIRCLE_NEXT) ? ONBOARDING_PATH : redirectTo;
  operation.finish(!exchangeTokenVerified ? 'partial' : 'completed', !exchangeTokenVerified ? 'x_verification_deferred' : 'authenticated', {
    ...(userId ? { user_id: userId } : {}),
    provider,
  });
  return NextResponse.redirect(`${origin}${conversionPath}`);
}

export async function GET(request: NextRequest) {
  const operation = createOAuthTerminalOperation('auth/callback', 'callback_terminal');
  try {
    return await handleCallback(request, operation);
  } catch {
    operation.finish('failed', 'unexpected_failure');
    const { origin, searchParams } = new URL(request.url);
    const redirectTo = sanitizePostLoginNext(searchParams.get('next'), FALLBACK_PATH);
    return NextResponse.redirect(`${origin}${withErrorMarker(redirectTo, 'auth')}`);
  }
}
