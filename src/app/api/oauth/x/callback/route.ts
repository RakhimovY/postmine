


import { after, NextResponse, type NextRequest } from 'next/server';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { getDefaultWorkspace } from '@/lib/workspace';
import {
  ConnectAlreadyError,
  exchangeCodeForToken,
  fetchProfile,
  isValidXOAuthState,
  persistXConnection,
} from '@/lib/connections/x';
import { oauthReturnUrl, localeFromNext } from '@/lib/connections/oauth-redirect';
import { logEvent, logWarn } from '@/lib/log';
import { isSelfHostOriginPair } from '@/lib/csp';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { activateToneFromX } from '@/lib/tone/activate-from-x';
import { createOAuthTerminalOperation } from '@/lib/connections/oauth-operation';
import { trackXConnectFinish } from '@/lib/connections/x-connect-analytics';
import { startConnectedAccountOnboarding } from '@/lib/onboarding/server';
import { runPostConnectWindows } from '@/lib/x-analytics/post-connect';
import { requestConnectWindows } from '@/lib/x-analytics/connect-windows';
import { afterTask } from '@/lib/telemetry/after-task';

/** Background onboarding keeps its existing bounded five-minute invocation budget. */
export const maxDuration = 300;

const STATE_COOKIE = 'pm_x_state';
const NEXT_COOKIE = 'pm_x_next';
const VERIFIER_COOKIE = 'pm_x_verifier';

function clearOAuthCookies(response: NextResponse): NextResponse {
  response.cookies.delete(STATE_COOKIE);
  response.cookies.delete(NEXT_COOKIE);
  response.cookies.delete(VERIFIER_COOKIE);
  return response;
}

async function handleCallback(
  request: NextRequest,
  operation: ReturnType<typeof createOAuthTerminalOperation>,
): Promise<Response> {
  const reqUrl = new URL(request.url);
  const origin = process.env.NEXT_PUBLIC_ORIGIN?.trim() || reqUrl.origin;

  const nextCookie = request.cookies.get(NEXT_COOKIE)?.value;
  const locale = localeFromNext(nextCookie);
  const back = (key: 'connected' | 'error', value: string) =>
    oauthReturnUrl({ origin, next: nextCookie, marker: { key, value } });

  // Auth
  const { user, error: authError } = await resolveServerAuth();

  if (authError || !user) {
    operation.finish('failed', 'auth_required');
    return NextResponse.redirect(`${origin}/${locale}/login?error=auth`);
  }

  // State CSRF check
  const stateParam = reqUrl.searchParams.get('state');
  const stateCookie = request.cookies.get(STATE_COOKIE)?.value;
  if (!stateParam || !stateCookie || stateParam !== stateCookie) {
    logWarn('oauth', 'state_mismatch', { platform: 'x' });
    operation.finish('failed', 'state_mismatch', { user_id: user.id });
    return clearOAuthCookies(NextResponse.redirect(back('error', 'state')));
  }
  if (!isValidXOAuthState(stateParam)) {
    logWarn('oauth', 'state_mismatch', { platform: 'x', reason: 'invalid_signature' });
    operation.finish('failed', 'state_mismatch', { user_id: user.id });
    return clearOAuthCookies(NextResponse.redirect(back('error', 'state')));
  }


  // PKCE verifier (set alongside state in /start). Missing -> treat as a state error.
  const verifier = request.cookies.get(VERIFIER_COOKIE)?.value;
  if (!verifier) {
    logWarn('oauth', 'state_mismatch', { platform: 'x', reason: 'missing_verifier' });
    operation.finish('failed', 'missing_verifier', { user_id: user.id });
    return clearOAuthCookies(NextResponse.redirect(back('error', 'state')));
  }

  const code = reqUrl.searchParams.get('code');
  if (!code) {
    logWarn('oauth', 'no_code', { platform: 'x' });
    operation.finish('canceled', 'missing_code', { user_id: user.id });
    return clearOAuthCookies(NextResponse.redirect(back('error', 'x_oauth')));
  }

  const redirectUri = `${origin}/api/oauth/x/callback`;

  let connected: { workspaceId: string; accountRef?: string; xUserId: string; ready: boolean; windowRequestId: string | null };
  try {
    const workspace = await getDefaultWorkspace(user.id);
    // Compose the same shared persistence boundary the Supabase callback uses: exchange the
    // code with OUR client, prove the identity, then hand off the verified profile + the
    // normalized X tokens. A provider that proves no refresh token cannot produce a
    // refreshable connection, so that outcome is never reported as connected.
    const gatewayScope = { feature: 'oauth_connection', userId: user.id, workspaceId: workspace.id, scopeId: operation.operationId };
    const tokens = await exchangeCodeForToken(code, redirectUri, verifier, gatewayScope);
    const profile = await fetchProfile(tokens.access_token, gatewayScope, 'connection',
      new Date(Date.now() + tokens.expires_in * 1000).toISOString());
    const handoff = await persistXConnection({
      userId: user.id,
      workspaceId: workspace.id,
      profile,
      tokens: {
        accessToken: tokens.access_token,
        ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
        ...(typeof tokens.expires_in === 'number' ? { expiresIn: tokens.expires_in } : {}),
        ...(tokens.scope ? { scope: tokens.scope } : {}),
      },
    });
    if (!handoff.account) {
      logWarn('oauth', 'connect_failed', { platform: 'x', reason: 'provider_refresh_token_absent' });
      operation.finish('failed', 'refresh_token_absent', { user_id: user.id });
      return clearOAuthCookies(NextResponse.redirect(back('error', 'x_oauth')));
    }
    if (handoff.status === 'reconnect_required') {
      operation.finish('partial', handoff.reason, { user_id: user.id, workspaceId: workspace.id });
      return clearOAuthCookies(NextResponse.redirect(back('error', 'x_oauth')));
    }
    const ready = await canStartXRead({ userId: user.id, workspaceId: workspace.id, xUserId: profile.id }).catch(() => false);
    // Recorded before the response: the progress signal exists from the moment the connect is visible.
    const windowRequestId = ready ? await requestConnectWindows({ workspaceId: workspace.id, xUserId: profile.id }) : null;
    connected = { workspaceId: workspace.id, accountRef: handoff.account.account_ref, xUserId: profile.id, ready, windowRequestId };
    logEvent('oauth', 'connected', { platform: 'x', workspaceId: workspace.id });
  } catch (err) {
    if (err instanceof ConnectAlreadyError) {
      logWarn('oauth', 'already_connected', { platform: 'x' });
      operation.finish('failed', 'already_connected', { user_id: user.id });
      return clearOAuthCookies(NextResponse.redirect(back('error', 'already_connected')));
    }
    logWarn('oauth', 'connect_failed', { platform: 'x', reason: 'provider_exchange_failed' });
    operation.finish('failed', 'connect_failed', { user_id: user.id });
    return clearOAuthCookies(NextResponse.redirect(back('error', 'x_oauth')));
  }

  after(afterTask('oauth-x-callback', 'post_connect_failed', async () => {
    await Promise.all([
      (typeof connected.accountRef === 'string'
        ? activateToneFromX(connected.workspaceId, connected.accountRef, { expectedAccountId: connected.xUserId })
        : Promise.resolve('skipped')).catch(() => {
          logWarn('oauth', 'tone_activation_failed', { platform: 'x', workspaceId: connected.workspaceId, reason: 'activation_failed' });
        }),
      (connected.ready || !isSelfHostOriginPair() ? startConnectedAccountOnboarding(user.id) : Promise.resolve()).catch(() => {
        logWarn('oauth', 'onboarding_activation_failed', { platform: 'x', workspaceId: connected.workspaceId, reason: 'activation_failed' });
      }),
      connected.ready ? runPostConnectWindows({ workspaceId: connected.workspaceId, xUserId: connected.xUserId, requestId: connected.windowRequestId }) : Promise.resolve(),
    ]);
  }));
  operation.finish('completed', 'connected', {
    user_id: user.id,
    workspaceId: connected.workspaceId,
  });
  return clearOAuthCookies(NextResponse.redirect(back('connected', 'x')));
}

export async function GET(request: NextRequest): Promise<Response> {
  const operation = createOAuthTerminalOperation('oauth', 'callback_terminal', { platform: 'x' }, trackXConnectFinish);
  try {
    return await handleCallback(request, operation);
  } catch {
    const reqUrl = new URL(request.url);
    const origin = process.env.NEXT_PUBLIC_ORIGIN?.trim() || reqUrl.origin;
    const next = request.cookies.get(NEXT_COOKIE)?.value;
    logWarn('oauth', 'connect_failed', { platform: 'x', reason: 'unexpected_failure' });
    operation.finish('failed', 'unexpected_failure');
    return clearOAuthCookies(NextResponse.redirect(oauthReturnUrl({
      origin,
      next,
      marker: { key: 'error', value: 'x_oauth' },
    })));
  }
}
