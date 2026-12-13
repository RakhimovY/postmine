import { localDateOf } from '@/lib/posts/schedule-time';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { getActivityHeatmap, InvalidAggregateQuery } from '@/lib/x-analytics/aggregates';
import { resolveSessionXScope } from '@/lib/x-analytics/session-scope';
import { logError } from '@/lib/log';

const headers = { 'Cache-Control': 'private, no-store' };

/** Queue consumes the shared publish-time aggregate, never a second hourly SQL reader. */
export async function GET(request: Request) {
  try {
    const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
    if (auth?.response) return auth.response;
    const session = await resolveSessionXScope(auth?.user ?? undefined);
    if (session.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401, headers });
    if (session.kind === 'no_account') return Response.json({ hours: [], coverage: null }, { headers });
    const timeZone = new URL(request.url).searchParams.get('timeZone');
    if (!timeZone) throw new InvalidAggregateQuery('timezone required');
    const today = localDateOf(Date.now(), timeZone);
    if (!today) throw new InvalidAggregateQuery('invalid timezone');
    const from = new Date(Date.parse(`${today}T00:00:00Z`) - 90 * 86_400_000).toISOString().slice(0, 10);
    const result = await getActivityHeatmap({ ...session.scope, period: { kind: 'range', from, to: today }, timeZone });
    const hours = Array.from({ length: 24 }, (_, hour) => {
      const cells = result.cells.filter((cell) => cell.hour === hour);
      return {
        hour,
        posts: cells.reduce((sum, cell) => sum + cell.posts, 0),
        views: cells.some((cell) => cell.views === null) ? null : cells.reduce((sum, cell) => sum + cell.views!, 0),
        complete: cells.every((cell) => cell.complete),
      };
    });
    return Response.json({ hours, coverage: result.coverage }, { headers });
  } catch (error) {
    if (error instanceof InvalidAggregateQuery || error instanceof RangeError) {
      return Response.json({ error: 'invalid_query' }, { status: 400, headers });
    }
    logError('queue-activity', 'read_failed', error);
    return Response.json({ error: 'queue_activity_unavailable' }, { status: 500, headers });
  }
}
