import 'server-only';
import { isAuthError } from '@supabase/supabase-js';
import { requirePermanentUser, type PermanentUserGuardResult } from './permanent-user';
import { CANONICAL_UUID, isExtensionApiRequest } from './extension-api-contract';
import { createAdminSupabase } from '@/lib/services/supabase';
import { createExtensionAuthVerifier, extensionAuthHealth } from '@/lib/services/extension-auth';
import { resolveServerAuth, type ServerAuthResolution } from '@/lib/services/supabase-server';
import { isOnboardingComplete } from '@/lib/onboarding/completion';
import { mcpRouteAccess } from '@/lib/mcp/api-contract';
import { currentChatCall, currentMcpKeyCall } from '@/lib/mcp/call-context';
import type { ApiKeyScope } from '@/lib/mcp/api-contract';

const refusal = (status: 401 | 503): PermanentUserGuardResult => ({
  user: null,
  response: Response.json({ error: status === 401 ? 'unauthorized' : 'authentication_unavailable' }, {
    status, headers: { 'Cache-Control': 'private, no-store' },
  }),
});
const onboardingRequired = (): PermanentUserGuardResult => ({
  user: null,
  response: Response.json({ error: 'onboarding_required' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } }),
});
const authFailureStatus = (error: { status?: number } | null): 401 | 503 =>
  error?.status === 401 || error?.status === 403 || error?.status === 400 ? 401 : 503;

/** Only explicitly migrated handlers pass their request here. No cookie fallback for any Authorization. */
async function verifyBearer(request: Request): Promise<PermanentUserGuardResult> {
  const authorization = request.headers.get('authorization');
  const match = authorization && /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization);
  const url = new URL(request.url);
  if (!match || !isExtensionApiRequest(request.method, url.pathname)) return refusal(401);
  try {
    if (!await extensionAuthHealth()) return refusal(503);
    const verifier = createExtensionAuthVerifier();
    const token = match[1];
    const claimsResult = await verifier.auth.getClaims(token);
    if (claimsResult.error) return refusal(authFailureStatus(claimsResult.error));
    const claims = claimsResult.data?.claims;
    if (!claims || typeof claims.sub !== 'string' || !CANONICAL_UUID.test(claims.sub)
      || typeof claims.session_id !== 'string' || !CANONICAL_UUID.test(claims.session_id)
      || claims.is_anonymous !== false || claims.role !== 'authenticated'
      || claims.iss !== `${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1`
      || typeof claims.exp !== 'number' || claims.exp <= Date.now() / 1000) return refusal(401);
    // Mandatory even when getClaims verified an asymmetric signature locally.
    const current = await verifier.auth.getUser(token);
    if (current.error) return refusal(authFailureStatus(current.error));
    const user = current.data.user;
    if (!user || user.id !== claims.sub || user.is_anonymous !== false) return refusal(401);
    const { data, error } = await createAdminSupabase()
      .rpc('extension_session_is_live', { p_user: user.id, p_session: claims.session_id })
      .abortSignal(AbortSignal.timeout(5000));
    if (error || typeof data !== 'boolean') return refusal(503);
    if (!data) return refusal(401);
    if (!await isOnboardingComplete(user.id)) return onboardingRequired();
    return { user: {
      id: user.id, email: user.email, app_metadata: user.app_metadata, user_metadata: user.user_metadata,
    }, response: null };
  } catch (error) {
    return refusal(isAuthError(error) ? authFailureStatus(error) : 503);
  }
}



async function verifyApiKeyBearer(request: Request, token: string): Promise<PermanentUserGuardResult> {
  const call = currentMcpKeyCall();
  if (!call || call.token !== token) return refusal(401);
  return verifyInProcessCall(request, call);
}

 
async function verifyInProcessCall(request: Request, call: { userId: string; scopes: ApiKeyScope }): Promise<PermanentUserGuardResult> {
  const access = mcpRouteAccess({ method: request.method, pathname: new URL(request.url).pathname, scopes: call.scopes });
  if ('refusal' in access) {
    if (access.refusal === 'not_listed') return refusal(401);
    return { user: null, response: Response.json({ error: 'insufficient_scope' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } }) };
  }
  try {
    if (!await isOnboardingComplete(call.userId)) return onboardingRequired();
    return { user: { id: call.userId, app_metadata: {} }, response: null };
  } catch {
    return refusal(503);
  }
}

export async function requireExtensionRequestUser(request: Request): Promise<PermanentUserGuardResult> {
  const authorization = request.headers.get('authorization');
  if (authorization?.startsWith('Bearer pm_')) return verifyApiKeyBearer(request, authorization.slice('Bearer '.length));
  if (authorization === null) {
    const chat = currentChatCall();
    if (chat) return verifyInProcessCall(request, chat);
  }
  return authorization !== null ? verifyBearer(request) : requirePermanentUser();
}

/** Preserve original cookie resolvers and their test doubles for cookie callers. */
export async function resolveExtensionRequestAuth(request: Request): Promise<ServerAuthResolution & { response?: Response }> {
  if (!request.headers.has('authorization') && !currentChatCall()) return resolveServerAuth();
  const auth = await requireExtensionRequestUser(request);
  return auth.response
    ? { user: null, isAnonymous: false, error: null, response: auth.response }
    : { user: auth.user, isAnonymous: false, error: null };
}
