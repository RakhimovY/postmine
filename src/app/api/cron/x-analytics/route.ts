


import { cronAuth } from '@/lib/cron/auth';
import { logError } from '@/lib/log';
import { purgeExpiredAnalytics } from '@/lib/x-analytics/purge';
import { runSchedulerTick } from '@/lib/x-analytics/scheduler';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;
  const [purge, schedule] = await Promise.allSettled([purgeExpiredAnalytics(), runSchedulerTick()]);
  if (purge.status === 'rejected') logError('x-analytics', 'purge_tick_failed', purge.reason);
  if (schedule.status === 'rejected') logError('x-analytics', 'schedule_tick_failed', schedule.reason);
  const failed = purge.status === 'rejected' || schedule.status === 'rejected';
  return Response.json({
    purge: purge.status === 'fulfilled' ? purge.value : null,
    schedule: schedule.status === 'fulfilled' ? schedule.value : null,
  }, { status: failed ? 500 : 200 });
}
