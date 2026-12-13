import 'server-only';

import { getActivityState } from '@/lib/x-analytics/activity';
import { getAccountSummary, getCalendar, getEngagementBreakdown, getFollowerSeries, InvalidAggregateQuery } from '@/lib/x-analytics/aggregates';
import { requestPeriodFreshness } from '@/lib/x-analytics/scheduler';
import { currentChatCall } from '@/lib/mcp/call-context';
import { readFollowerAvatars, readHomeAnalyticsHistory, readTopPostMedia, readTopPostViews } from '@/lib/x-analytics/store';
import { readWindowPending } from '@/lib/x-analytics/connect-windows';
import { firstInstantOfLocalDate } from '@/lib/posts/schedule-time';
import type { OverviewData } from '@/components/dash/x-analytics/contracts';
import { shiftDay, type AnalyticsReadRequest } from './read-request';

type OverviewAggregates = Pick<OverviewData, 'summary' | 'followers' | 'calendar' | 'engagement'>;

/** Shared response assembly; the caller owns the one authorized context and captured window. */
export async function readOverview({ scope, handle, period, context, params }: AnalyticsReadRequest,
  aggregates?: OverviewAggregates): Promise<OverviewData> {
  const requestedCalendar = params.get('calendar');
  if (requestedCalendar !== null && requestedCalendar !== 'year') throw new InvalidAggregateQuery('invalid calendar');
  const input = { ...scope, period };
  const [figures, activityState, analyticsHistory, followerAvatars, windowPending] = await Promise.all([
    aggregates ?? Promise.all([getAccountSummary(input), getFollowerSeries(input), getCalendar(input), getEngagementBreakdown(input)])
      .then(([summary, followers, calendar, engagement]) => ({ summary, followers, calendar, engagement })),
    getActivityState(scope.workspaceId), readHomeAnalyticsHistory(scope), readFollowerAvatars(scope), readWindowPending(scope),
  ]);
  const { summary, followers, calendar, engagement } = figures;
  const topPostViews = await readTopPostViews(scope, summary.bestPost.post?.postId ?? null);
  const topPostMedia = await readTopPostMedia(scope, summary.bestPost.post?.postId ?? null);
  const yearFrom = `${context.today.slice(0, 4)}-01-01`;
  const yearCalendar = requestedCalendar === 'year' ? {
    from: yearFrom, to: context.today,
    days: (await getCalendar({ ...scope, period: { kind: 'range', from: yearFrom, to: context.today } })).days,
  } : undefined;
  // Settlement/import reads advance the server clock without requesting freshness again. A chat read answers from stored
   
  if (params.get('refresh') !== '1' && !params.has('asOf') && !currentChatCall() && summary.coverage.from < shiftDay(context.today, -28)) {
    requestPeriodFreshness({ ...scope,
      from: firstInstantOfLocalDate(summary.coverage.from, context.timezone)!,
      to: firstInstantOfLocalDate(shiftDay(summary.coverage.to, 1), context.timezone)!,
    });
  }
  return { summary, followers, calendar, engagement, followerAvatars, topPostViews, topPostMedia, accountHandle: handle,
    ...(yearCalendar ? { yearCalendar } : {}),
    state: { activity: activityState.state, pendingReturnRefresh: activityState.pendingReturnRefresh, coverage: context.coverage, windowPending }, analyticsHistory };
}
