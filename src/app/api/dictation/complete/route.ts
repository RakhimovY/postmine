import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { DICTATION_ACTIONS, completeDictation } from '@/lib/dictation/service';
import { trackAiAction } from '@/lib/ai-action-analytics';

 
export const maxDuration = 60;

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const requestSchema = z.object({
  requestId: z.string().uuid(),
  durationMs: z.number().int().min(0).max(300_000),
  transcript: z.string().max(20_000),
  cancel: z.boolean().optional(),
  action: z.enum(DICTATION_ACTIONS),
}).strict();

export async function POST(request: Request) {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_dictation' }, { status: 422, headers: NO_STORE });

  const outcome = await completeDictation(auth.user.id, { ...parsed.data, cancel: parsed.data.cancel ?? false });
  // A cancelled session settles without generating text, so it is not an AI action.
  if (!parsed.data.cancel) trackAiAction(request, auth.user.id, 'dictation', outcome.ok ? null : outcome.error);
  if (outcome.ok) return Response.json({ text: outcome.text, credits: outcome.credits }, { headers: NO_STORE });
  if (outcome.error === 'insufficient_credits') {
    return Response.json({ error: outcome.error, tier: outcome.tier, resetAt: outcome.resetAt, cta: outcome.cta },
      { status: 402, headers: NO_STORE });
  }
  if (outcome.error === 'session_closed') return Response.json({ error: outcome.error, credits: outcome.credits }, { status: 409, headers: NO_STORE });
  if (outcome.error === 'unavailable') return Response.json({ error: 'dictation_unavailable' }, { status: 503, headers: NO_STORE });
  return Response.json({ error: outcome.error }, { status: 422, headers: NO_STORE });
}
