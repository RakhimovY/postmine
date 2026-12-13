import { recordEngageConsentAt, readEngageConsentAt } from '@/lib/engage-consent';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { logError } from '@/lib/log';

const NO_STORE = { 'Cache-Control': 'private, no-store' };



export async function GET(request: Request): Promise<Response> {
  const auth = await resolveExtensionRequestAuth(request);
  if (auth.response) return auth.response;
  if (!auth.user) return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  try {
    return Response.json({ acceptedAt: await readEngageConsentAt(auth.user.id) }, { headers: NO_STORE });
  } catch (error) {
    logError('engage-consent', 'read_failed', error);
    return Response.json({ error: 'consent_unavailable' }, { status: 503, headers: NO_STORE });
  }
}

/** Records the account's Engage consent once and answers the recorded instant. The body is ignored: no client timestamp or user id. */
export async function POST(request: Request): Promise<Response> {
  const auth = await resolveExtensionRequestAuth(request);
  if (auth.response) return auth.response;
  if (!auth.user) return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  try {
    return Response.json({ acceptedAt: await recordEngageConsentAt(auth.user.id) }, { headers: NO_STORE });
  } catch (error) {
    logError('engage-consent', 'record_failed', error);
    return Response.json({ error: 'consent_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
