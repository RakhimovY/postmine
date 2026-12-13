import { getKey } from '@/lib/crypto';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { siteOriginFor } from '@/lib/seo-alternates';
import { checkAuthorizeRequest } from '@/lib/mcp/oauth-authorize';
import { consentTokenValid } from '@/lib/mcp/oauth-consent-token';
import { isOAuthScope } from '@/lib/mcp/oauth-contract';
import { approveGrant } from '@/lib/mcp/oauth-store';
import { logError, logEvent, logWarn } from '@/lib/log';
import { rateLimit, RATE_LIMITS } from '@/lib/rate-limit';



const NO_STORE = { 'Cache-Control': 'private, no-store' };

/** The POST comes from the site's own pages: Origin, or Referer when the browser sends no Origin. */
function fromOrigin(request: Request, siteOrigin: string): boolean {
  const origin = request.headers.get('origin');
  if (origin !== null) return origin === siteOrigin;
  const referer = request.headers.get('referer');
  if (referer === null) return false;
  try {
    return new URL(referer).origin === siteOrigin;
  } catch {
    return false;
  }
}

/**
 * The final hop to the client's redirect URI is not a 303: every page serves `form-action 'self'` and a browser checks a
 * form submission's redirect chain against it, so the cross-origin Location is blocked and Allow spins forever. The
 * response is a page that navigates itself with a meta refresh, which form-action does not govern.
 */
const navigateTo = (target: URL): Response => {
  const href = target.toString().replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return new Response(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}">`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE },
  });
};

export async function POST(request: Request): Promise<Response> {
  const auth = await requirePermanentUser();
  if (auth.response) return auth.response;
  const siteOrigin = siteOriginFor(new URL(request.url).origin);
  if (!fromOrigin(request, siteOrigin)) {
    logWarn('oauth', 'consent_rejected', { reason: 'origin' });
    return Response.json({ error: 'forbidden' }, { status: 403, headers: NO_STORE });
  }
  const limit = await rateLimit(RATE_LIMITS.oauthAuthorize, `user:${auth.user.id}`);
  if (!limit.success) return Response.json({ error: 'rate_limited' }, { status: 429, headers: { ...NO_STORE, 'Retry-After': '60' } });

  const form = await request.formData().catch(() => null);
  if (!form) return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
  const fields = Object.fromEntries(form);
  if (!consentTokenValid(fields.csrf_token, auth.user.id, fields, getKey(), Date.now())) {
    logWarn('oauth', 'consent_rejected', { reason: 'csrf' });
    return Response.json({ error: 'forbidden' }, { status: 403, headers: NO_STORE });
  }
  const check = await checkAuthorizeRequest(fields, siteOrigin);
  // The grant is the user's choice on the page: exactly read or read_write, never a lenient mapping of a forged value.
  const chosen = fields.scope;
  if (!check.ok || typeof chosen !== 'string' || !isOAuthScope(chosen)) {
    logWarn('oauth', 'consent_rejected', { reason: check.ok ? 'scope' : 'request' });
    return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
  }

  const target = new URL(check.request.redirectUri);
  try {
    if (fields.decision !== 'approve') {
      // access_denied is what ChatGPT receives: a missing decision (a disabled button) looks the same as a Deny.
      logEvent('oauth', 'consent_denied', {
        clientId: check.request.clientId,
        decision: fields.decision === undefined ? 'missing' : fields.decision === 'deny' ? 'deny' : 'other',
      });
      target.searchParams.set('error', 'access_denied');
    } else {
      target.searchParams.set('code', await approveGrant(auth.user.id, check.client.clientName, { ...check.request, scope: chosen }));
    }
    target.searchParams.set('state', check.state);
    return navigateTo(target);
  } catch (error) {
    logError('oauth', 'approve_failed', error);
    return Response.json({ error: 'server_error' }, { status: 503, headers: NO_STORE });
  }
}
