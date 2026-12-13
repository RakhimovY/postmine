/**
 * GET /api/oauth/x/start
 *
 * Begins the X (Twitter) OAuth 2.0 + PKCE flow:
 *   1. Auth (401 if no session).
 *   2. Generate a random `state` (CSRF) + a PKCE code_verifier; set httpOnly cookies
 *      pm_x_state + pm_x_next + pm_x_verifier.
 *   3. Redirect to the X authorize URL with redirect_uri
 *      `${origin}/api/oauth/x/callback`, code_challenge=S256(verifier).
 *
 * Connecting is FREE (publishing:connections is a free entitlement key), so there is no billing gate.
 *
 * origin = NEXT_PUBLIC_ORIGIN?.trim() || the request origin.
 */

import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { requireFeature, BillingRequiredError, billingGateResponse } from '@/lib/entitlements/gate';
import {
  buildAuthUrl,
  generateCodeVerifier,
  codeChallengeS256,
  createXOAuthState,
} from '@/lib/connections/x';
import { sanitizePostLoginNext } from '@/lib/auth/safe-next';
import { isSelfHostOriginPair } from '@/lib/csp';

const STATE_COOKIE = 'pm_x_state';
const NEXT_COOKIE = 'pm_x_next';
const VERIFIER_COOKIE = 'pm_x_verifier';

export async function GET(request: NextRequest): Promise<Response> {
  const reqUrl = new URL(request.url);
  // The connect journey takes no intent: any intent (including the retired `bookmarks`) is unknown.
  if (reqUrl.searchParams.get('intent') !== null) {
    return Response.json({ error: 'invalid_intent' }, { status: 400 });
  }

  // Auth
  const auth = await requirePermanentUser();
  if (auth.response) return auth.response;
  const { user } = auth;

  // Entitlement gate: publishing:connections is FREE, so this resolves with no billing read (no 402).
  // The catch stays forward-safe in case a future connect surface gates on a paid key.
  try {
    await requireFeature('publishing:connections', user.id);
  } catch (err) {
    if (err instanceof BillingRequiredError) return billingGateResponse(err);
    throw err;
  }

  if (isSelfHostOriginPair() && (!process.env.X_CLIENT_ID || !process.env.X_CLIENT_SECRET)) {
    return Response.json({ error: 'x_oauth_unavailable' }, { status: 503 });
  }

  const origin = process.env.NEXT_PUBLIC_ORIGIN?.trim() || reqUrl.origin;
  const redirectUri = `${origin}/api/oauth/x/callback`;

  const state = createXOAuthState(randomBytes(32).toString('base64url'));
  const verifier = generateCodeVerifier();
  const challenge = codeChallengeS256(verifier);
  const next = sanitizePostLoginNext(reqUrl.searchParams.get('next'), '/en/dashboard');

  const authUrl = buildAuthUrl(state, redirectUri, challenge);
  const res = NextResponse.redirect(authUrl);

  const cookieOpts = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge: 600, // 10 minutes to complete the flow
  };
  res.cookies.set(STATE_COOKIE, state, cookieOpts);
  res.cookies.set(NEXT_COOKIE, next, cookieOpts);
  // The PKCE verifier is the second secret that proves the same client finishes the
  // flow it started; httpOnly so client JS can never read it.
  res.cookies.set(VERIFIER_COOKIE, verifier, cookieOpts);

  return res;
}
