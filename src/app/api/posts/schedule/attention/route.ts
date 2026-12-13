/**
 * GET /api/posts/schedule/attention - every NeedsAttention plan of this owner/project,
 * oldest first, across ALL dates. A past-date failure is never hidden from the banner.
 */

import { parseAttentionCursor, readAttention } from '@/lib/posts/schedule-service';
import { readAttentionQuerySchema } from '@/lib/posts/schedule-wire';
import { resolveScheduleScope, scheduleErrorResponse } from '../_lib';

export async function GET(request: Request): Promise<Response> {
  const parsed = readAttentionQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return Response.json({ error: 'invalid_query' }, { status: 400 });
  // The cursor is the server's own opaque `(instant, planId)` keyset, echoed back verbatim.
  if (parsed.data.cursor && !parseAttentionCursor(parsed.data.cursor)) {
    return Response.json({ error: 'invalid_query' }, { status: 400 });
  }
  const owner = await resolveScheduleScope(parsed.data.projectId);
  if (owner.response) return owner.response;
  try {
    return Response.json(await readAttention(owner.scope, parsed.data));
  } catch (error) {
    return scheduleErrorResponse(error);
  }
}
