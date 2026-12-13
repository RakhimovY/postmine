/**
 * POST /api/composer/drafts/:id/publish/retry - resume a FAILED entry that reached X at least
 * partly: only the unfinished parts are posted. A failure that posted nothing becomes a draft.
 */

import { publishRetry } from '@/lib/composer-drafts/service';
import { composerErrorResponse, entryId, notFound, resolveComposerScope } from '../../../_lib';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = await entryId(params);
  if (!id) return notFound();
  const owner = await resolveComposerScope(_request);
  if (owner.response) return owner.response;
  try {
    return Response.json(await publishRetry(owner.scope, id));
  } catch (error) {
    return composerErrorResponse(error);
  }
}
