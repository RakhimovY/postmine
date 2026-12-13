import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { startDictationSession } from '@/lib/dictation/service';

 
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const requestSchema = z.object({ requestId: z.string().uuid() }).strict();

export async function POST(request: Request) {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_dictation_session' }, { status: 422, headers: NO_STORE });

  const outcome = await startDictationSession(auth.user.id, parsed.data);
  if (outcome.ok) {
    return Response.json({ apiKey: outcome.apiKey, model: outcome.model, terms: outcome.terms, maxSeconds: outcome.maxSeconds },
      { headers: NO_STORE });
  }
  if (outcome.error === 'insufficient_credits') {
    return Response.json({ error: outcome.error, tier: outcome.tier, resetAt: outcome.resetAt, cta: outcome.cta },
      { status: 402, headers: NO_STORE });
  }
  if (outcome.error === 'session_exists' || outcome.error === 'session_superseded') {
    return Response.json({ error: outcome.error }, { status: 409, headers: NO_STORE });
  }
  return Response.json({ error: 'dictation_unavailable' }, { status: 503, headers: NO_STORE });
}
