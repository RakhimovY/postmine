import { homeEnterCommandSchema } from '@/lib/home/contract';
import { prepareHomeEntry } from '@/lib/home/service';
import { resolveOwnedProject } from '@/lib/projects/resolve';
import { homeErrorResponse, homeResponseHeaders, resolveHomeScope } from '../_lib';

/** ENTRY after() work may wait for the admitted day's Mentions prewarm before preparing cards. */
export const maxDuration = 300;

/** A Bearer caller names its project explicitly (`?projectId=`), ownership-validated; the website cookie path keeps the active project. */
export async function POST(request: Request): Promise<Response> {
  try {
    const resolved = await resolveHomeScope(request);
    if (resolved.response) return resolved.response;
    const command = homeEnterCommandSchema.safeParse(await request.json().catch(() => null));
    if (!command.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: homeResponseHeaders });
    const project = request.headers.has('authorization')
      ? await resolveOwnedProject(resolved.scope.userId, new URL(request.url).searchParams.get('projectId') ?? '')
      : undefined;
    const entry = await prepareHomeEntry(resolved.scope, command.data, undefined, project);
    return Response.json(entry.view, { headers: homeResponseHeaders });
  } catch (error) { return homeErrorResponse(error); }
}
