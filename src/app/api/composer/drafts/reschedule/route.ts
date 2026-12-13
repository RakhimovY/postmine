/**
 * POST /api/composer/drafts/reschedule - bulk, all or nothing: `next` = consecutive free slots
 * in list order; `at` = the first at that wall clock, the rest in the following free slots.
 */

import { rescheduleRequestSchema } from '@/lib/composer-drafts/contract';
import { reschedule } from '@/lib/composer-drafts/service';
import { composerErrorResponse, parseBody, resolveComposerScope } from '../_lib';

export async function POST(request: Request): Promise<Response> {
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  const body = await parseBody(request, rescheduleRequestSchema);
  if (body.response) return body.response;
  try {
    return Response.json({ entries: await reschedule(owner.scope, body.data) });
  } catch (error) {
    return composerErrorResponse(error);
  }
}
