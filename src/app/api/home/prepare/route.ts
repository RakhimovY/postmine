import { homePrepareCommandSchema } from '@/lib/home/contract';
import { prepareHomeView } from '@/lib/home/service';
import { homeErrorResponse, homeResponseHeaders, resolveHomeScope } from '../_lib';

/** Explicit retries retain the existing after() invocation duration. ENTRY belongs to /api/home/enter. */
export const maxDuration = 300;

export async function POST(request: Request): Promise<Response> {
  try {
    const resolved = await resolveHomeScope(request);
    if (resolved.response) return resolved.response;
    const command = homePrepareCommandSchema.safeParse(await request.json().catch(() => null));
    if (!command.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: homeResponseHeaders });
    return Response.json(await prepareHomeView(resolved.scope, command.data), { headers: homeResponseHeaders });
  } catch (error) { return homeErrorResponse(error); }
}
