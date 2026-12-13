/** POST /api/composer/drafts/:id/publish - {previewId}: one claim + publish-core run; sent with permalink or failed with the X error. */

import { confirmRequestSchema } from '@/lib/composer-drafts/contract';
import { publish } from '@/lib/composer-drafts/service';
import { composerErrorResponse, entryId, notFound, parseBody, resolveComposerScope } from '../../_lib';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = await entryId(params);
  if (!id) return notFound();
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  const body = await parseBody(request, confirmRequestSchema);
  if (body.response) return body.response;
  try {
    return Response.json(await publish(owner.scope, id, body.data.previewId));
  } catch (error) {
    return composerErrorResponse(error);
  }
}
