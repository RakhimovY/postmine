/**
 * GET    /api/composer/drafts/:id - the owner's entry (deep link); 404 foreign/deleted/unknown.
 * PATCH  /api/composer/drafts/:id - edit under `expectedRevision` (409 stale_revision + entry).
 * DELETE /api/composer/drafts/:id - 204; a scheduled entry's plan is cancelled first.
 */

import { updateEntryRequestSchema } from '@/lib/composer-drafts/contract';
import { deleteEntry, getEntry, updateEntry } from '@/lib/composer-drafts/service';
import { composerErrorResponse, entryId, notFound, parseBody, resolveComposerScope } from '../_lib';

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context): Promise<Response> {
  const id = await entryId(params);
  if (!id) return notFound();
  const owner = await resolveComposerScope(_request);
  if (owner.response) return owner.response;
  try {
    return Response.json(await getEntry(owner.scope, id), { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return composerErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params }: Context): Promise<Response> {
  const id = await entryId(params);
  if (!id) return notFound();
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  const body = await parseBody(request, updateEntryRequestSchema);
  if (body.response) return body.response;
  try {
    return Response.json(await updateEntry(owner.scope, id, body.data));
  } catch (error) {
    return composerErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const id = await entryId(params);
  if (!id) return notFound();
  const owner = await resolveComposerScope(_request);
  if (owner.response) return owner.response;
  try {
    await deleteEntry(owner.scope, id);
    return new Response(null, { status: 204 });
  } catch (error) {
    return composerErrorResponse(error);
  }
}
