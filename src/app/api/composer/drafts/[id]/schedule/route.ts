/** POST /api/composer/drafts/:id/schedule - confirm {previewId} through the one schedule confirm; refused while a blocker exists. */

import { confirmRequestSchema } from '@/lib/composer-drafts/contract';
import { confirmSchedule } from '@/lib/composer-drafts/service';
import { trackServer } from '@/lib/analytics-server';
import { composerErrorResponse, entryId, notFound, parseBody, resolveComposerScope } from '../../_lib';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = await entryId(params);
  if (!id) return notFound();
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  const body = await parseBody(request, confirmRequestSchema);
  if (body.response) return body.response;
  try {
    const entry = await confirmSchedule(owner.scope, id, body.data.previewId);
    if (entry.scheduledAt) {
      const leadMin = Math.max(0, Math.round((Date.parse(entry.scheduledAt) - Date.now()) / 60_000));
      void trackServer('schedule_post', { userId: owner.user.id, props: { lead_time_min: leadMin } });
    }
    return Response.json(entry);
  } catch (error) {
    return composerErrorResponse(error);
  }
}
