import { generateFeedReply, generateReplyBodySchema, generateXPostReply } from '@/lib/feeds/reply-ai';
import { resolveExtensionRepliesAccount, resolveRepliesAccount } from '@/lib/replies/server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { trackAiAction } from '@/lib/ai-action-analytics';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
export const maxDuration = 120;

export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = auth ? await resolveExtensionRepliesAccount(auth.user) : await resolveRepliesAccount(undefined);
  if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  if (resolution.kind === 'unavailable') return Response.json({ error: 'account_unavailable' }, { status: 503, headers: NO_STORE });
  if (resolution.kind !== 'connected') return Response.json({ error: resolution.kind }, { status: 403, headers: NO_STORE });
  const parsed = generateReplyBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  const result = parsed.data.surface === 'x_post'
    ? await generateXPostReply(resolution.account, parsed.data)
    : await generateFeedReply(resolution.account, parsed.data);
  trackAiAction(request, resolution.account.userId, 'reply_generate', result.ok ? null : result.error, { has_thoughts: Boolean(parsed.data.thoughts?.trim()) });
  if (result.ok) return Response.json({ text: result.text, requestId: result.requestId }, { headers: NO_STORE });
  if (result.error === 'insufficient_credits') return Response.json(
    { error: result.error, tier: result.tier, resetAt: result.resetAt, cta: result.cta },
    { status: 402, headers: NO_STORE },
  );
  if (result.error === 'reply_target_unavailable') return Response.json({ error: result.error }, { status: 404, headers: NO_STORE });
  if (result.error === 'reply_chain_invalid') return Response.json({ error: result.error }, { status: 422, headers: NO_STORE });
  if (result.error === 'no_product') return Response.json({ error: result.error }, { status: 409, headers: NO_STORE });
  return Response.json({ error: result.error }, { status: 503, headers: NO_STORE });
}
