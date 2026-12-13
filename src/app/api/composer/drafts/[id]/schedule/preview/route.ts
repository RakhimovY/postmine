/** POST /api/composer/drafts/:id/schedule/preview - `next` slot or an `at` wall clock (never a UTC instant); blockers listed, DST refusals named. */

import { scheduleTargetSchema } from '@/lib/composer-drafts/contract';
import { schedulePreview } from '@/lib/composer-drafts/service';
import { composerErrorResponse, entryId, notFound, parseBody, resolveComposerScope } from '../../../_lib';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = await entryId(params);
  if (!id) return notFound();
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  const body = await parseBody(request, scheduleTargetSchema);
  if (body.response) return body.response;
  try {
    return Response.json(await schedulePreview(owner.scope, id, body.data));
  } catch (error) {
    return composerErrorResponse(error);
  }
}
