import { homeDraftPatchSchema, homeIdSchema } from '@/lib/home/contract';
import { readHomeDraft, patchHomeDraft } from '@/lib/home/drafts';
import { homeErrorResponse, homeResponseHeaders, resolveHomeScope } from '../../_lib';

type DraftRouteContext = { params: Promise<{ draftRefId: string }> };

export async function GET(request: Request, context: DraftRouteContext): Promise<Response> {
  try {
    const resolved = await resolveHomeScope(request);
    if (resolved.response) return resolved.response;
    const draftRefId = homeIdSchema.safeParse((await context.params).draftRefId);
    if (!draftRefId.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: homeResponseHeaders });
    return Response.json(await readHomeDraft(resolved.scope, draftRefId.data), { headers: homeResponseHeaders });
  } catch (error) { return homeErrorResponse(error); }
}

export async function PATCH(request: Request, context: DraftRouteContext): Promise<Response> {
  try {
    const resolved = await resolveHomeScope(request);
    if (resolved.response) return resolved.response;
    const draftRefId = homeIdSchema.safeParse((await context.params).draftRefId);
    const command = homeDraftPatchSchema.safeParse(await request.json().catch(() => null));
    if (!draftRefId.success || !command.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: homeResponseHeaders });
    return Response.json(await patchHomeDraft(resolved.scope, draftRefId.data, command.data), { headers: homeResponseHeaders });
  } catch (error) { return homeErrorResponse(error); }
}
