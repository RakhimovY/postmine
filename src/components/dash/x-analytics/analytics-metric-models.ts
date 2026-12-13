import type { MetricChart, MetricChip, MetricModel } from './home-metric-stack';
import type { OverviewData } from './contracts';
import type { PeriodCode } from './metric-map';
import { PERIOD_DAYS } from './calendar-window';
import type { SeriesBasis } from '@/lib/x-analytics/series-basis';
import type { Known } from '@/lib/x-analytics/aggregates';

export type SeriesPoint = { day?: string; value: number | null };

/** Daily points of a loaded series response; the follower shape has no `value` and yields null. */
export function dailyPoints(data: unknown): SeriesPoint[] | null {
  const points = (data as { points?: unknown } | null | undefined)?.points;
  return Array.isArray(points) ? points.map((point: { day?: string; value?: number | null }) => ({ day: point.day, value: point.value ?? null })) : null;
}

 
export function basisOf(data: unknown): SeriesBasis | null {
  const basis = typeof data === 'object' && data !== null && 'basis' in data ? data.basis : null;
  return basis === 'observed' || basis === 'publish_date' ? basis : null;
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

 
export function withBasisLabel(chart: MetricChart | null, basis: SeriesBasis | null, label: string): MetricChart | null {
  return chart && basis === 'publish_date' ? { ...chart, basisLabel: label } : chart;
}

 
export function hasKnown(points: readonly { value: number | null }[]): boolean {
  return points.some((point) => point.value !== null);
}

 
export function historyDay(day: string): string {
  return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

export interface FollowerHistory { trend: boolean; start: string | null }



export function followerHistory(points: readonly { day: string; followers: number | null; carried: boolean }[]): FollowerHistory {
  const observed = points.filter((point) => point.followers !== null && !point.carried);
  return { trend: observed.length >= 2, start: observed[0]?.day ?? null };
}

/** The four number renderings the cards use; the caller builds them with the locale formatter. */
export type NumberFormats = {
  plain(value: number): string;
  compact(value: number): string;
  signed(value: number): string;
  percent(value: number): string;
};


/** Chart grain (A2): daily up to 90 days; weekly above 90 days and for All time. */
export function chartGrain(period: PeriodCode): 'daily' | 'weekly' {
  const days = PERIOD_DAYS[period];
  return days === null || days > 90 ? 'weekly' : 'daily';
}

/** The delta chip's title: the comparison window of the Period. All time has no previous window, so no chip. */
export function deltaTitle(period: PeriodCode, t: Translate): string | null {
  if (period === 'all') return null;
  if (period === 'today') return t('vsYesterday');
  return t('vsPreviousDays', { count: PERIOD_DAYS[period] ?? 0 });
}

const mondayOf = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  return new Date(date.getTime() - ((date.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
};

/**
 * Buckets a daily series for the chart grain. Weekly buckets start on Monday. `sum` adds the known days (a bucket with no
 * known day is null); `last` keeps the last known value (a snapshot such as the follower count).
 */
export function bucketSeries(days: readonly string[], values: readonly (number | null)[], grain: 'daily' | 'weekly', how: 'sum' | 'last'): { days: string[]; values: (number | null)[] } {
  if (grain === 'daily') return { days: [...days], values: [...values] };
  const order: string[] = [];
  const buckets = new Map<string, number | null>();
  days.forEach((day, index) => {
    const key = mondayOf(day);
    if (!buckets.has(key)) { order.push(key); buckets.set(key, null); }
    const value = values[index] ?? null;
    if (value === null) return;
    const current = buckets.get(key)!;
    buckets.set(key, how === 'sum' ? (current ?? 0) + value : value);
  });
  return { days: order, values: order.map((key) => buckets.get(key)!) };
}

function chartOf(days: readonly string[], values: readonly (number | null)[], period: PeriodCode, how: 'sum' | 'last', label: string): MetricChart | null {
  if (!days.length) return null;
  const bucketed = bucketSeries(days, values, chartGrain(period), how);
  return { days: bucketed.days, current: bucketed.values, previous: null, previousLoading: false, labels: { current: label, previous: '' } };
}

const percentChip = (pct: { value: number | null }, title: string | null, numbers: NumberFormats): MetricChip | null =>
  pct.value === null || title === null ? null : { text: `${numbers.percent(pct.value)}%`, negative: pct.value < 0, title };

const partialChip = (t: Translate): MetricChip => ({ text: t('partialTotal'), title: t('partialHint'), negative: false });

/** A total can lack individual measurements even when the post list is complete. */
export function totalChip(sum: Known<number>, comparison: MetricChip | null, t: Translate): MetricChip | null {
  if (sum.value === null) return null;
  return sum.complete ? comparison : partialChip(t);
}

export function countCaption(summary: OverviewData['summary'], t: Translate, covered: (counts: { posts: number; replies: number }) => string): string {
  const { status } = summary.coverage;
  if (status === 'none') return t('postBreakdown', { posts: '—', replies: '—' });
  const counts = { posts: summary.counts.postsAndQuotes, replies: summary.counts.replies };
  return status === 'partial' ? t('partialBreakdown', counts) : covered(counts);
}

export type AnalyticsStackInput = {
  summary: OverviewData['summary'] | null;
  followers: OverviewData['followers']['points'] | null;
  calendar: OverviewData['calendar']['days'] | null;
  views: SeriesPoint[] | null;
  viewsBasis: SeriesBasis | null;
  interactions: SeriesPoint[] | null;
  interactionsBasis: SeriesBasis | null;
  avatars: OverviewData['followerAvatars'];
  period: PeriodCode;
  t: Translate;
  numbers: NumberFormats;
  chartLabel: string;
};

/**
 * The four Analytics cards (A2): Followers, Impressions, Engagements, Posts. Values are the Period's own summary; the chip is
 * the vsPrevious percentage with the Period's comparison title; charts come from the reads that already exist for the Period.
 * No summary yet: the same four cards with null values (the loading shape).
 */
export function analyticsMetricModels(input: AnalyticsStackInput): MetricModel[] {
  const { summary, period, t, numbers } = input;
  const title = deltaTitle(period, t);
  if (!summary) return [
    { id: 'followers', label: t('analyticsPresentation.followers'), ariaLabel: t('metrics.followers'), value: null },
    { id: 'impressions', label: t('analyticsPresentation.impressions'), ariaLabel: t('metrics.views'), value: null },
    { id: 'engagements', label: t('analyticsPresentation.engagements'), ariaLabel: t('publicInteractions'), value: null },
    { id: 'posts', label: t('analyticsPresentation.posts'), ariaLabel: t('publications'), value: null },
  ];
  const followerRows = input.followers ?? [];
  const firstKnownFollower = followerRows.findIndex((point) => point.followers !== null);
  const followerPoints = firstKnownFollower < 0 ? [] : followerRows.slice(firstKnownFollower);
  const history = followerHistory(followerRows);
  const historyText = history.start !== null ? t('followersHistoryStarts', { date: historyDay(history.start) }) : null;
  const calendarDays = input.calendar ?? [];
  const followersNet = summary.followers.netChange.value;
  const status = summary.coverage.status;
  return [
    { id: 'followers', label: t('analyticsPresentation.followers'), ariaLabel: t('metrics.followers'),
      value: summary.followers.current.value === null ? '—' : numbers.plain(summary.followers.current.value),
      chip: percentChip(summary.followers.vsPrevious.pct, title, numbers),
      caption: history.trend && followersNet !== null ? t('followersPeriodCaption', { change: numbers.signed(followersNet) }) : undefined,
      avatars: input.avatars.length ? input.avatars : undefined,
      avatarsLabel: t('latestFollowers'),
      chartShowsFlat: history.trend,
      chartNote: history.trend ? null : historyText ?? t('followersEmpty'),
      chart: history.trend ? chartOf(followerPoints.map((point) => point.day), followerPoints.map((point) => point.followers), period, 'last', input.chartLabel) : null },
    { id: 'impressions', label: t('analyticsPresentation.impressions'), ariaLabel: t('metrics.views'),
      value: summary.views.sum.value === null ? '—' : numbers.compact(summary.views.sum.value),
      chip: totalChip(summary.views.sum, percentChip(summary.views.vsPrevious.pct, title, numbers), t),
      caption: countCaption(summary, t, (counts) => t('viewsCaption', counts)),
      chartShowsFlat: hasKnown(input.views ?? []),
      chart: withBasisLabel(chartOf((input.views ?? []).map((point) => point.day ?? ''), (input.views ?? []).map((point) => point.value), period, 'sum', input.chartLabel), input.viewsBasis, t('byPublishDate')) },
    { id: 'engagements', label: t('analyticsPresentation.engagements'), ariaLabel: t('publicInteractions'),
      value: summary.publicInteractions.sum.value === null ? '—' : numbers.compact(summary.publicInteractions.sum.value),
      chip: totalChip(summary.publicInteractions.sum, percentChip(summary.publicInteractions.vsPrevious.pct, title, numbers), t),
      caption: t('engagementsPeriodCaption'),
      chartShowsFlat: hasKnown(input.interactions ?? []),
      chart: withBasisLabel(chartOf((input.interactions ?? []).map((point) => point.day ?? ''), (input.interactions ?? []).map((point) => point.value), period, 'sum', input.chartLabel), input.interactionsBasis, t('byPublishDate')) },
    { id: 'posts', label: t('analyticsPresentation.posts'), ariaLabel: t('publications'),
      value: status === 'none' ? '—' : numbers.plain(summary.counts.total),
      chip: status === 'partial' ? partialChip(t) : null,
      caption: countCaption(summary, t, (counts) => t('postBreakdown', counts)),
      chart: chartOf(calendarDays.map((entry) => entry.day), calendarDays.map((entry) => entry.posts === null || entry.replies === null ? null : entry.posts + entry.replies), period, 'sum', input.chartLabel) },
  ];
}

export const INTERACTION_FIELDS = ['likes', 'reposts', 'replies', 'bookmarks'] as const;
export type InteractionField = (typeof INTERACTION_FIELDS)[number];

export type InteractionsInput = {
  engagement: OverviewData['engagement'] | null;
  /** The Period's daily published series per field (counts on the posts published in the window). */
  series: Partial<Record<InteractionField, readonly SeriesPoint[] | null>>;
  /** The previous window of the same length, per field; null when the Period has no comparison (all time) or it is loading. */
  previous: Partial<Record<InteractionField, readonly SeriesPoint[] | null>>;
  period: PeriodCode;
  t: Translate;
  numbers: NumberFormats;
  chartLabel: string;
};

/** The public interaction cards: the Home Impressions card (value, delta chip vs the previous window, the comparison chart with its legend, the share caption). `engagement` null is the loading shape. */
export function analyticsInteractionModels(input: InteractionsInput): MetricModel[] {
  const { engagement, period, t, numbers } = input;
  const title = deltaTitle(period, t);
  const sharesKnown = engagement && INTERACTION_FIELDS.every((field) => engagement[field].value !== null && engagement[field].complete);
  return INTERACTION_FIELDS.map((field) => {
    const label = t(`metrics.${field}`);
    if (!engagement) return { id: field, label, ariaLabel: label, value: null };
    const total = engagement[field];
    const share = sharesKnown ? engagement.shares[field] : null;
    const points = input.series[field] ?? [];
    const previous = input.previous[field] ?? null;
    const current = points.some((point) => point.value !== null)
      ? chartOf(points.map((point) => point.day ?? ''), points.map((point) => point.value), period, 'sum', input.chartLabel) : null;
    const before = previous && previous.some((point) => point.value !== null)
      ? chartOf(previous.map((point) => point.day ?? ''), previous.map((point) => point.value), period, 'sum', title ?? '') : null;
    return {
      id: field, label, ariaLabel: label,
      value: total.value === null ? '—' : numbers.compact(total.value),
      chip: totalChip(total, percentChip(engagement.vsPrevious[field].pct, title, numbers), t),
      caption: share === null ? undefined : t('interactionShare', { percent: numbers.plain(Math.round(share * 100)) }),
      chartShowsFlat: true,
      chart: current ? { ...current, previous: before?.current ?? null, labels: { current: input.chartLabel, previous: title ?? '' } } : null,
    };
  });
}
