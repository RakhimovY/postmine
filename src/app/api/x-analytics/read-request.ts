import 'server-only';

import { getActivityState } from '@/lib/x-analytics/activity';
import { getAnalyticsContext, InvalidAggregateQuery, type AnalyticsContext, type Period } from '@/lib/x-analytics/aggregates';
import { resolveSessionXScope } from '@/lib/x-analytics/session-scope';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import type { XAnalyticsScope } from '@/lib/x-analytics/types';
import { PERIODS, type PeriodCode } from '@/components/dash/x-analytics/metric-map';
import { readWindowPending } from '@/lib/x-analytics/connect-windows';
import { localDateOf } from '@/lib/posts/schedule-time';
import { logWarn } from '@/lib/log';

export function shiftDay(day: string, delta: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

export function periodInput(code: PeriodCode, context: AnalyticsContext): Period | null {
  if (code === '7d') return { kind: 'rolling', days: 7, asOf: context.asOf };
  if (code === 'all') return context.historyStart ? { kind: 'range', from: context.historyStart, to: context.today } : null;
  const days = code === 'today' ? 1 : Number(code.slice(0, -1));
  return { kind: 'range', from: shiftDay(context.today, 1 - days), to: context.today };
}

/** Metric dates touched by the instant window; an exclusive midnight end excludes the next day. */
export function periodMetricDays(period: Period, context: AnalyticsContext): { from: string; to: string } {
  if (period.kind === 'range') return period;
  const end = Date.parse(context.asOf);
  return { from: localDateOf(end - 7 * 86_400_000, context.timezone)!, to: localDateOf(end - 1, context.timezone)! };
}

export interface AnalyticsReadRequest {
  scope: XAnalyticsScope; handle: string | null; params: URLSearchParams;
  code: PeriodCode; context: AnalyticsContext; period: Period;
}

/** Every new browser read resolves the identical session-only scope; client ids are ignored. */
export async function analyticsRead(request: Request, read: (input: AnalyticsReadRequest) => Promise<Response>): Promise<Response> {
  try {
    const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
    if (auth?.response) return auth.response;
    const session = await resolveSessionXScope(auth?.user ?? undefined);
    if (session.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (session.kind === 'no_account') return Response.json({ state: 'no_account' });
    const params = new URL(request.url).searchParams;
    const code = params.get('period');
    if (!PERIODS.some((period) => period === code)) throw new InvalidAggregateQuery('invalid period');
    const asOf = params.get('asOf') ?? undefined;
    if (asOf !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(asOf) || Number.isNaN(Date.parse(asOf)))) {
      throw new InvalidAggregateQuery('invalid asOf');
    }
    const context = await getAnalyticsContext(session.scope, asOf);
    const period = periodInput(code as PeriodCode, context);
    if (period === null) {
      const [activity, windowPending] = await Promise.all([getActivityState(session.scope.workspaceId), readWindowPending(session.scope)]);
      return Response.json({ state: 'empty_history', asOf: context.asOf, coverage: context.coverage,
        activity: activity.state, pendingReturnRefresh: activity.pendingReturnRefresh, windowPending, dataStamp: context.dataStamp });
    }
    const response = await read({ ...session, params, code: code as PeriodCode, context, period });
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Analytics-As-Of', context.asOf);
    const dates = periodMetricDays(period, context);
    response.headers.set('X-Analytics-Has-Csv', String(context.csvDates.some((day) => day >= dates.from && day <= dates.to)));
    return response;
  } catch (error) {
    if (error instanceof InvalidAggregateQuery) return Response.json({ error: 'invalid_query' }, { status: 400 });
    logWarn('x-analytics', 'read_failed', { route: new URL(request.url).pathname, error: error instanceof Error ? error.name : 'unknown' });
    return Response.json({ error: 'read_failed' }, { status: 500 });
  }
}
