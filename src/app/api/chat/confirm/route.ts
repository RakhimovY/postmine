import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { CHAT_CONFIRM_TOOLS } from '@/lib/chat/catalog';
import { confirmChatPreview } from '@/lib/chat/confirm';
import { CONFIRM_TOKEN_MAX_LENGTH } from '@/lib/mcp/confirm-token';



const NO_STORE = { 'Cache-Control': 'private, no-store' };
const requestSchema = z.object({
  thread_id: z.uuid(),
  tool: z.enum(CHAT_CONFIRM_TOOLS),
  token: z.string().min(1).max(CONFIRM_TOKEN_MAX_LENGTH),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_chat_confirm' }, { status: 422, headers: NO_STORE });
  const outcome = await confirmChatPreview({
    userId: auth.user.id, origin: new URL(request.url).origin, threadId: parsed.data.thread_id,
    tool: parsed.data.tool, token: parsed.data.token, authorization: request.headers.get('authorization') ?? undefined,
  });
  if (outcome.ok) return Response.json({ result: outcome.result }, { headers: NO_STORE });
  return Response.json(outcome.body, { status: outcome.status, headers: NO_STORE });
}
