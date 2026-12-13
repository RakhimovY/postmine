import { composerErrorResponse } from '@/app/api/composer/drafts/_lib';
import { resolveQueueScope } from '../_lib';
import { connectedAccountId } from '@/lib/composer-drafts/service';
import { putQueueScheduleRequestSchema } from '@/lib/queue/contract';
import { QueueScheduleError } from '@/lib/queue/schedule-model';
import { putQueueSchedule, queueSeed, readQueueSchedule } from '@/lib/queue/schedule-service';
import { trackServer } from '@/lib/analytics-server';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request): Promise<Response> {
  try {
    const resolved = await resolveQueueScope(request);
    if (resolved.response) {
      resolved.response.headers.set('Cache-Control', headers['Cache-Control']);
      return resolved.response;
    }
    const accountId = await connectedAccountId(resolved.scope);
    const schedule = await readQueueSchedule(resolved.scope, accountId);
     
    return Response.json(schedule ? { schedule } : { schedule, seed: queueSeed(accountId) }, { headers });
  } catch (error) {
    const response = composerErrorResponse(error);
    response.headers.set('Cache-Control', headers['Cache-Control']);
    return response;
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const resolved = await resolveQueueScope(request);
    if (resolved.response) {
      resolved.response.headers.set('Cache-Control', headers['Cache-Control']);
      return resolved.response;
    }
    const parsed = putQueueScheduleRequestSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      const days = parsed.error.issues.some((issue) => issue.path.includes('days'));
      return Response.json({ error: days ? 'schedule_invalid_days' : 'invalid_body' }, { status: 400, headers });
    }
    const accountId = await connectedAccountId(resolved.scope);
    const saved = await putQueueSchedule(resolved.scope, accountId, parsed.data);
    void trackServer('queue_schedule_saved', { userId: resolved.scope.userId, props: { slots: parsed.data.rows.length } });
    return Response.json(saved, { headers });
  } catch (error) {
    if (error instanceof QueueScheduleError) return Response.json({ error: error.code }, { status: error.status, headers });
    const response = composerErrorResponse(error);
    response.headers.set('Cache-Control', headers['Cache-Control']);
    return response;
  }
}
