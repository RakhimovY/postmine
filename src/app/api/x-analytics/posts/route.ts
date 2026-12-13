import { InvalidAggregateQuery, listPeriodPosts, pinnedRangePeriod, type PostSort } from '@/lib/x-analytics/aggregates';
import type { OwnPostKind } from '@/lib/x-analytics/types';
import { analyticsRead, periodMetricDays } from '../read-request';

const SORTS: Record<PostSort, true> = { recent: true, views: true, likes: true, reposts: true, replies: true, bookmarks: true, interactions: true };
const KINDS: Record<OwnPostKind, true> = { original: true, quote: true, reply: true };

export async function GET(request: Request) {
  return analyticsRead(request, async ({ scope, period, params, context, code }) => {
    const day = params.get('day');
    const cursor = params.get('cursor') ?? undefined;
    if (code === 'all' && cursor && day === null) period = pinnedRangePeriod(cursor);
    if (day !== null) {
      const { from, to } = periodMetricDays(period, context);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < from || day > to
        || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new InvalidAggregateQuery('invalid day');
      period = { kind: 'range', from: day, to: day };
    }
    const sort = params.get('sort') ?? 'recent';
    if (!Object.hasOwn(SORTS, sort)) throw new InvalidAggregateQuery('invalid sort');
    const kinds = params.has('kinds') ? params.get('kinds')!.split(',') : undefined;
    if (kinds && kinds.some((kind) => !Object.hasOwn(KINDS, kind))) throw new InvalidAggregateQuery('invalid kinds');
    const limit = params.has('limit') ? Number(params.get('limit')) : 50;
    const headers = new Headers();
    const result = await listPeriodPosts({ ...scope, period, kinds: kinds as OwnPostKind[] | undefined, sort: sort as PostSort,
      q: params.get('q') ?? undefined, cursor, pin: true, limit,
      onRead: ({ dataStamp, cutoff }) => { headers.set('X-Analytics-Data-Stamp', dataStamp); if (cutoff) headers.set('X-Analytics-Cutoff', cutoff); },
    });
    return Response.json(result, { headers });
  });
}
