import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requestStop } from '@/lib/chat/stop';

 
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const requestSchema = z.object({ turn_id: z.uuid() }).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_chat_turn' }, { status: 422, headers: NO_STORE });
  return Response.json(await requestStop(auth.user.id, parsed.data.turn_id), { headers: NO_STORE });
}
