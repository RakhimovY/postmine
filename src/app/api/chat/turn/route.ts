import { createUIMessageStreamResponse } from 'ai';
import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { CHAT_DEFAULT_MODEL_ID, CHAT_MODELS, chatModelById } from '@/lib/chat/models';
import { CHAT_MAX_IMAGES, CHAT_USER_MESSAGE_BYTES } from '@/lib/chat/bounds';
import { CHAT_ATTACHMENT_MEDIA } from '@/lib/chat/attachments';
import { CHAT_TURN_LEASE_SEC, startChatTurn } from '@/lib/chat/turn';
import { rateLimit, RATE_LIMITS, rateLimitIdentifier, tooManyRequestsResponse } from '@/lib/rate-limit';



export const maxDuration = 300;

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const requestSchema = z.object({
  thread_id: z.uuid().optional(),
  message: z.string().trim().min(1).refine((text) => Buffer.byteLength(text, 'utf8') <= CHAT_USER_MESSAGE_BYTES, 'message_too_long'),
  model: z.enum(CHAT_MODELS.map((model) => model.id)).default(CHAT_DEFAULT_MODEL_ID),
  timezone: z.string().max(64).optional(),
  attachments: z.array(z.object({
    path: z.string().min(1).max(200),
    mediaType: z.enum(CHAT_ATTACHMENT_MEDIA),
  }).strict()).max(CHAT_MAX_IMAGES).default([]),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const tooLong = parsed.error.issues.some((issue) => issue.path[0] === 'message' && issue.message === 'message_too_long');
    return Response.json({ error: tooLong ? 'message_too_long' : 'invalid_chat_turn' }, { status: 422, headers: NO_STORE });
  }
  const model = chatModelById(parsed.data.model);
  if (!model) return Response.json({ error: 'invalid_chat_turn' }, { status: 422, headers: NO_STORE });
  const minute = await rateLimit(RATE_LIMITS.chatTurn, rateLimitIdentifier(request, auth.user.id));
  if (!minute.success) return tooManyRequestsResponse(minute);

  const outcome = await startChatTurn({
    userId: auth.user.id, origin: new URL(request.url).origin, threadId: parsed.data.thread_id,
    message: parsed.data.message, model, attachments: parsed.data.attachments, timeZone: parsed.data.timezone,
    authorization: request.headers.get('authorization') ?? undefined,
  });
  if (outcome.ok) {
    return createUIMessageStreamResponse({ stream: outcome.stream, headers: { ...NO_STORE, 'X-Chat-Thread-Id': outcome.threadId } });
  }
  if (outcome.error === 'insufficient_credits') {
    return Response.json({ error: outcome.error, tier: outcome.tier, resetAt: outcome.resetAt, cta: outcome.cta },
      { status: 402, headers: NO_STORE });
  }
  if (outcome.error === 'rate_limited') {
    return tooManyRequestsResponse({ success: false, limit: 1, remaining: 0, reset: Date.now() + CHAT_TURN_LEASE_SEC * 1000 });
  }
  if (outcome.error === 'thread_not_found') return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  if (outcome.error === 'invalid_attachment') return Response.json({ error: 'invalid_attachment' }, { status: 422, headers: NO_STORE });
  return Response.json({ error: 'chat_unavailable' }, { status: 503, headers: NO_STORE });
}
