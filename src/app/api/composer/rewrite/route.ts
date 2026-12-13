import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { REWRITE_ACTIONS, REWRITE_DIRECTIVES } from '@/lib/composer-rewrite/prompts';
import { rewriteComposerText } from '@/lib/composer-rewrite/service';
import { trackAiAction } from '@/lib/ai-action-analytics';
import { REWRITE_CUSTOM_DIRECTIVE } from '@/lib/feeds/reply-instructions';



const selectionSchema = z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).strict();
const baseSchema = z.object({ text: z.string().min(1), selection: selectionSchema.optional() });
const requestSchema = z.union([
  baseSchema.extend({ action: z.enum(REWRITE_ACTIONS) }).strict(),
  baseSchema.extend({ instruction: z.string().trim().min(1) }).strict(),
]).refine(
  (body) => !body.selection || (body.selection.start < body.selection.end && body.selection.end <= body.text.length),
  'invalid selection',
);

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function POST(request: Request) {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_rewrite_request' }, { status: 400, headers: NO_STORE });
  const body = parsed.data;
  const directive = 'action' in body ? REWRITE_DIRECTIVES[body.action] : REWRITE_CUSTOM_DIRECTIVE;

  const result = await rewriteComposerText({
    userId: auth.user.id,
    text: body.text,
    selection: body.selection ?? null,
    action: 'action' in body ? body.action : null,
    directive,
    instruction: 'instruction' in body ? body.instruction : null,
  });
  trackAiAction(request, auth.user.id, 'rewrite', result.ok ? null : result.error);
  if (result.ok) return Response.json({ text: result.text }, { headers: NO_STORE });
  if (result.error === 'insufficient_credits') {
    return Response.json(
      { error: result.error, tier: result.tier, resetAt: result.resetAt, cta: result.cta },
      { status: 402, headers: NO_STORE },
    );
  }
  if (result.error === 'no_product') return Response.json({ error: result.error }, { status: 409, headers: NO_STORE });
  return Response.json({ error: result.error }, { status: 503, headers: NO_STORE });
}
