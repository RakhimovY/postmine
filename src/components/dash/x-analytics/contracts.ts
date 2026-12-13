import { z } from 'zod';

import type { AccountSummary, Coverage, EngagementBreakdown, FollowerSeries, HomeChartPart, PeriodPostsResult, SeriesPoint, Streak } from '@/lib/x-analytics/aggregates';
import type { AnalyticsHistory, OwnPostsCoverage } from '@/lib/x-analytics/types';
import type { FollowerAvatar } from '@/lib/x-analytics/follower-avatars';

export interface NoAccount { state: 'no_account' }
export interface LiveState {
  activity: 'active' | 'paused' | 'resuming'; pendingReturnRefresh: boolean;
  coverage: OwnPostsCoverage; dataStamp: string;
   
  windowPending: boolean;
}
export interface EmptyHistory extends LiveState { state: 'empty_history'; asOf: string }
export interface OverviewData {
  summary: AccountSummary; followers: FollowerSeries;
  calendar: { days: { day: string; posts: number | null; replies: number | null }[]; streak: Streak; coverage: Coverage };
  yearCalendar?: { from: string; to: string; days: OverviewData['calendar']['days'] };
  engagement: EngagementBreakdown;
  state: Omit<LiveState, 'dataStamp'>;
  analyticsHistory: AnalyticsHistory;
  followerAvatars: FollowerAvatar[];
  topPostViews: { observedAt: string; views: number }[];
  /** CHANGE 68: image URLs of our top post, stored by the collector (empty: no images shown). */
  topPostMedia: string[];
  /** The connected account's handle (without @), for our own Top Post card; null when no handle is known. */
  accountHandle: string | null;
}
export type OverviewResponse = OverviewData | NoAccount | EmptyHistory;
export interface HomeBundle {
  overview: OverviewData;
  views: HomeChartPart;
  publicInteractions: HomeChartPart;
}
export type HomeBundleResponse = HomeBundle | NoAccount | EmptyHistory;
export interface DailySeries { points: SeriesPoint[]; coverage: Coverage }
/** The published per-field daily series of one Period: the Public interactions' four cards from one response. */
export interface PublishedFieldsSeries { fields: Partial<Record<'likes' | 'reposts' | 'replies' | 'bookmarks', SeriesPoint[]>> }
export type SeriesResponse = DailySeries | FollowerSeries | NoAccount | EmptyHistory;
export type PostsResponse = PeriodPostsResult | NoAccount | EmptyHistory;
export type ExportJsonResponse = NoAccount | EmptyHistory | { error: 'unauthorized' | 'invalid_query' | 'read_failed' };

export interface ReadResult<T> { data: T; asOf: string | null; dataStamp: string | null; hasCsv: boolean }

// Validate the network boundary before any component dereferences an aggregate.
// Unknown fields are left intact; validation never substitutes zeros or empty history.
const instant = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const day = instant;
const timezone = z.string().refine((value) => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
});
const known = z.union([
  z.object({ value: z.number(), complete: z.boolean() }),
  z.object({ value: z.null(), reason: z.enum(['unknown', 'no_base', 'incomplete_base', 'no_coverage', 'empty_sample']) }),
]);
const comparison = z.object({ previous: known, absoluteChange: known, pct: known });
const coverage = z.object({ from: z.string(), to: z.string(), timezone, partialToday: z.boolean() });
const ownCoverage = z.object({ status: z.string(), from: instant.nullable(), to: instant.nullable(),
  storedCount: z.number(), corpusVersion: z.number(), refreshedAt: instant.nullable(), code: z.string().nullable() });
const state = z.object({ activity: z.enum(['active', 'paused', 'resuming']), pendingReturnRefresh: z.boolean(), coverage: ownCoverage });
const noAccount = z.object({ state: z.literal('no_account') });
const emptyHistory = state.extend({ state: z.literal('empty_history'), asOf: instant, dataStamp: z.string() });
const followerPoint = z.object({ day, followers: z.number().nullable(), netChange: z.number().nullable(), carried: z.boolean() });
const counters = z.object({ views: z.number().nullable(), likes: z.number().nullable(), reposts: z.number().nullable(),
  replies: z.number().nullable(), bookmarks: z.number().nullable(), quotes: z.number().nullable() });
const post = z.object({ postId: z.string(), text: z.string(), createdAt: instant, latest: counters.nullable() });
const overview = z.object({
  summary: z.object({
    followers: z.object({ current: known, netChange: known, vsPrevious: comparison }),
    counts: z.object({ total: z.number(), postsAndQuotes: z.number(), replies: z.number() }),
    views: z.object({ sum: known, vsPrevious: comparison }),
    publicInteractions: z.object({ sum: known, vsPrevious: comparison }),
    engagementRate: z.object({ rate: known }),
    bestPost: z.object({ post: post.nullable(), label: z.enum(['best', 'best_among_loaded']) }),
    coverage,
  }),
  followers: z.object({ points: z.array(followerPoint) }),
  calendar: z.object({ days: z.array(z.object({ day, posts: z.number().nullable(), replies: z.number().nullable() })),
    streak: z.object({ days: z.number(), atLeast: z.boolean() }) }),
  engagement: z.object({ likes: known, reposts: known, replies: known, bookmarks: known,
    shares: z.object({ likes: z.number().nullable(), reposts: z.number().nullable(), replies: z.number().nullable(), bookmarks: z.number().nullable() }),
    vsPrevious: z.object({ likes: comparison, reposts: comparison, replies: comparison, bookmarks: comparison }) }),
  state,
  analyticsHistory: z.object({ scopeKey: z.string().min(1), hasData: z.boolean() }),
});
const seriesPoint = z.object({ day, from: instant.optional(), value: z.number().nullable(), source: z.enum(['csv', 'tracked']).nullable().optional() });
const series = z.object({ points: z.array(z.union([seriesPoint, followerPoint])), basis: z.enum(['observed', 'publish_date']).optional() });
const publishedFields = z.object({ fields: z.object({ likes: z.array(seriesPoint), reposts: z.array(seriesPoint), replies: z.array(seriesPoint), bookmarks: z.array(seriesPoint) }).partial() });
const overviewResponse = z.union([noAccount, emptyHistory, overview]);
const seriesResponse = z.union([noAccount, emptyHistory, series, publishedFields]);
const homeChartPart = z.union([
  z.object({ status: z.literal('ok'), data: z.object({ points: z.array(seriesPoint), coverage, basis: z.enum(['observed', 'publish_date']) }) }),
  z.object({ status: z.literal('error') }),
]);
const homeBundleResponse = z.union([noAccount, emptyHistory,
  z.object({ overview: overview.extend({ state: state.extend({ windowPending: z.boolean() }) }), views: homeChartPart, publicInteractions: homeChartPart })]);

export function validHomeBundleResponse(value: unknown): value is HomeBundleResponse {
  return homeBundleResponse.safeParse(value).success;
}

export function validOverviewResponse(value: unknown): value is OverviewResponse {
  return overviewResponse.safeParse(value).success;
}

/** Requested year projection is anchored to the response clock, never coverage's exclusive end. */
export function validYearCalendar(value: OverviewData, asOf: string | null): boolean {
  if (asOf === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(asOf)
    || !Number.isFinite(Date.parse(asOf))) return false;
  const zone = value.summary.coverage.timezone;
  let today: string;
  try {
    const parts = new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(asOf));
    today = `${parts.find((entry) => entry.type === 'year')!.value}-${parts.find((entry) => entry.type === 'month')!.value}-${parts.find((entry) => entry.type === 'day')!.value}`;
  } catch { return false; }
  const year = value.yearCalendar;
  if (!year || year.from !== `${today.slice(0, 4)}-01-01` || year.to !== today || !Array.isArray(year.days)) return false;
  const start = Date.parse(`${year.from}T00:00:00Z`);
  const count = (Date.parse(`${today}T00:00:00Z`) - start) / 86_400_000 + 1;
  if (count < 1 || count > 366 || year.days.length !== count) return false;
  return year.days.every((entry, index) => entry !== null && typeof entry === 'object'
    && entry.day === new Date(start + index * 86_400_000).toISOString().slice(0, 10)
    && (entry.posts === null || Number.isInteger(entry.posts) && entry.posts >= 0)
    && (entry.replies === null || Number.isInteger(entry.replies) && entry.replies >= 0));
}

export function validSeriesResponse(value: unknown): value is SeriesResponse | PublishedFieldsSeries {
  return seriesResponse.safeParse(value).success;
}
