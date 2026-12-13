import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { allocateAttachmentUpload, CHAT_ATTACHMENT_MAX_BYTES, CHAT_ATTACHMENT_MEDIA } from '@/lib/chat/attachments';
import { rateLimit, RATE_LIMITS, rateLimitIdentifier, tooManyRequestsResponse } from '@/lib/rate-limit';

 
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const requestSchema = z.object({
  mediaType: z.enum(CHAT_ATTACHMENT_MEDIA),
  bytes: z.number().int().positive().max(CHAT_ATTACHMENT_MAX_BYTES),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const limit = await rateLimit(RATE_LIMITS.chatAttachmentUpload, rateLimitIdentifier(request, auth.user.id));
  if (!limit.success) return tooManyRequestsResponse(limit);
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_attachment' }, { status: 422, headers: NO_STORE });
  try {
    const upload = await allocateAttachmentUpload(auth.user.id, parsed.data.mediaType);
    return Response.json({ ...upload, mediaType: parsed.data.mediaType }, { headers: NO_STORE });
  } catch {
    return Response.json({ error: 'attachment_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
