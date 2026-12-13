import { z } from 'zod';
import { isRegistrableRedirectUri } from '@/lib/mcp/oauth-contract';
import { registerOAuthClient } from '@/lib/mcp/oauth-store';
import { logError, logEvent } from '@/lib/log';
import { rateLimit, rateLimitIpIdentifier, RATE_LIMITS } from '@/lib/rate-limit';

 
const NO_STORE = { 'Cache-Control': 'private, no-store' };

const registerBody = z.object({
  client_name: z.string().trim().min(1).max(120),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(10),
});

export async function POST(request: Request): Promise<Response> {
  const limit = await rateLimit(RATE_LIMITS.oauthRegister, rateLimitIpIdentifier(request));
  if (!limit.success) return Response.json({ error: 'rate_limited' }, { status: 429, headers: { ...NO_STORE, 'Retry-After': '3600' } });

  const parsed = registerBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_client_metadata' }, { status: 400, headers: NO_STORE });
  const { client_name: clientName, redirect_uris: redirectUris } = parsed.data;
  if (!redirectUris.every(isRegistrableRedirectUri)) return Response.json({ error: 'invalid_redirect_uri' }, { status: 400, headers: NO_STORE });

  try {
    const clientId = await registerOAuthClient(clientName, redirectUris);
    logEvent('oauth', 'client_registered', { clientId, redirectUris: redirectUris.length });
    return Response.json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }, { status: 201, headers: NO_STORE });
  } catch (error) {
    logError('oauth', 'register_failed', error);
    return Response.json({ error: 'server_error' }, { status: 503, headers: NO_STORE });
  }
}
