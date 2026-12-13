


import { planSlot } from '@/lib/posts/schedule-plan';
import { createSchedulePreview } from '@/lib/posts/schedule-service';
import { schedulePreviewRequestSchema } from '@/lib/posts/schedule-wire';
import { resolveScheduleScope, scheduleErrorResponse } from '../_lib';

export async function POST(request: Request): Promise<Response> {
  const parsed = schedulePreviewRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const owner = await resolveScheduleScope(parsed.data.projectId);
  if (owner.response) return owner.response;
  try {
    return Response.json(await createSchedulePreview(owner.scope, parsed.data, { planSlot }));
  } catch (error) {
    return scheduleErrorResponse(error);
  }
}
