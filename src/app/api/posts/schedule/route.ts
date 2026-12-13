


import {
  confirmSchedulePlan,
  readCalendar,
} from '@/lib/posts/schedule-service';
import { confirmScheduleRequestSchema, readCalendarQuerySchema } from '@/lib/posts/schedule-wire';
import { resolveScheduleScope, scheduleErrorResponse } from './_lib';

export async function GET(request: Request): Promise<Response> {
  const parsed = readCalendarQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return Response.json({ error: 'invalid_query' }, { status: 400 });
  if (Number.isNaN(Date.parse(parsed.data.fromUtc)) || Number.isNaN(Date.parse(parsed.data.toUtc))) {
    return Response.json({ error: 'invalid_query' }, { status: 400 });
  }
  const owner = await resolveScheduleScope(parsed.data.projectId);
  if (owner.response) return owner.response;
  try {
    return Response.json(await readCalendar(owner.scope, parsed.data));
  } catch (error) {
    return scheduleErrorResponse(error);
  }
}

export async function POST(request: Request): Promise<Response> {
  const parsed = confirmScheduleRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const owner = await resolveScheduleScope(parsed.data.projectId);
  if (owner.response) return owner.response;
  try {
    return Response.json(await confirmSchedulePlan(owner.scope, parsed.data));
  } catch (error) {
    return scheduleErrorResponse(error);
  }
}
