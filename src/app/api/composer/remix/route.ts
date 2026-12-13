import { z } from 'zod';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { REMIX_MODES } from '@/lib/composer-remix/rules';
import { remixComposerPost } from '@/lib/composer-remix/service';
import { trackAiAction } from '@/lib/ai-action-analytics';

/**
 * `POST /api/composer/remix`: a new composer draft written from one of the caller's own posts, in
 * "continue" or "rephrase" mode. The source is re-read server-side; the request text must match it.
 * Returns `{ text }`, the accepted English draft. Refusals: 400 bad body, 402 credits, 404 not the
 * caller's post, 409 the post text changed, 503 unavailable (including a failed output guard).
 */
const requestSchema = z.object({
  postId: z.string().regex(/^\d{1,20}$/),
  text: z.string().min(1).max(25_000),
  mode: z.enum(REMIX_MODES),
}).strict();

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function POST(request: Request) {
  const auth = await requirePermanentUser();
  if (auth.response) return auth.response;

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_remix_request' }, { status: 400, headers: NO_STORE });

  const result = await remixComposerPost({ userId: auth.user.id, ...parsed.data });
  trackAiAction(request, auth.user.id, 'remix', result.ok ? null : result.error);
  if (result.ok) return Response.json({ text: result.text }, { headers: NO_STORE });
  if (result.error === 'insufficient_credits') {
    return Response.json(
      { error: result.error, tier: result.tier, resetAt: result.resetAt, cta: result.cta },
      { status: 402, headers: NO_STORE },
    );
  }
  if (result.error === 'source_not_found') return Response.json({ error: result.error }, { status: 404, headers: NO_STORE });
  if (result.error === 'source_changed') return Response.json({ error: result.error }, { status: 409, headers: NO_STORE });
  return Response.json({ error: result.error }, { status: 503, headers: NO_STORE });
}
