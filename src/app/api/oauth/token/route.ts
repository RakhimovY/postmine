import { activateGrant, consumeCode, refreshGrant, type TokenSet } from '@/lib/mcp/oauth-store';
import { logError } from '@/lib/log';
import { rateLimit, rateLimitIpIdentifier, RATE_LIMITS } from '@/lib/rate-limit';

 
const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

const oauthError = (error: string, status = 400): Response => Response.json({ error }, { status, headers: NO_STORE });

function tokenResponse(tokens: TokenSet): Response {
  return Response.json({
    access_token: tokens.accessToken,
    token_type: 'Bearer',
    expires_in: tokens.expiresIn,
    refresh_token: tokens.refreshToken,
    scope: tokens.scope,
  }, { headers: NO_STORE });
}

export async function POST(request: Request): Promise<Response> {
  const limit = await rateLimit(RATE_LIMITS.oauthToken, rateLimitIpIdentifier(request));
  if (!limit.success) return Response.json({ error: 'rate_limited' }, { status: 429, headers: { ...NO_STORE, 'Retry-After': '60' } });

  const form = await request.formData().catch(() => null);
  if (!form) return oauthError('invalid_request');
  const field = (name: string): string => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
  const grantType = field('grant_type');

  try {
    if (grantType === 'authorization_code') {
      const grant = await consumeCode({
        code: field('code'),
        clientId: field('client_id'),
        redirectUri: field('redirect_uri'),
        codeVerifier: field('code_verifier'),
        resource: field('resource'),
      });
      const tokens = grant ? await activateGrant(grant.grantId, grant.scope) : null;
      return tokens ? tokenResponse(tokens) : oauthError('invalid_grant');
    }
    if (grantType === 'refresh_token') {
      const tokens = await refreshGrant(field('refresh_token'));
      return tokens ? tokenResponse(tokens) : oauthError('invalid_grant');
    }
    return oauthError('unsupported_grant_type');
  } catch (error) {
    logError('oauth', 'token_failed', error);
    return oauthError('server_error', 503);
  }
}
