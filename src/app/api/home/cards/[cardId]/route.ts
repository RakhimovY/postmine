import { homeCardCommandSchema, homeIdSchema } from '@/lib/home/contract';
import { mutateHomeCard } from '@/lib/home/service';
import { homeErrorResponse, homeResponseHeaders, resolveHomeScope } from '../../_lib';

export async function PATCH(request: Request, context: { params: Promise<{ cardId: string }> }): Promise<Response> {
  try {
    const resolved = await resolveHomeScope(request);
    if (resolved.response) return resolved.response;
    const cardId = homeIdSchema.safeParse((await context.params).cardId);
    const command = homeCardCommandSchema.safeParse(await request.json().catch(() => null));
    if (!cardId.success || !command.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: homeResponseHeaders });
    return Response.json(await mutateHomeCard(resolved.scope, cardId.data, command.data), { headers: homeResponseHeaders });
  } catch (error) { return homeErrorResponse(error); }
}
