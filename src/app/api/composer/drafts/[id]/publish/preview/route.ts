/** POST /api/composer/drafts/:id/publish/preview - the exact-consent preview: per-part weighted length and blockers. */

import { publishPreview } from '@/lib/composer-drafts/service';
import { composerErrorResponse, entryId, notFound, resolveComposerScope } from '../../../_lib';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = await entryId(params);
  if (!id) return notFound();
  const owner = await resolveComposerScope(_request);
  if (owner.response) return owner.response;
  try {
    return Response.json(await publishPreview(owner.scope, id));
  } catch (error) {
    return composerErrorResponse(error);
  }
}
