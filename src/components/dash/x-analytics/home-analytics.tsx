'use client';

import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import type { Known } from '@/lib/x-analytics/aggregates';
import type { HomeAnalyticsHistory } from '@/lib/x-analytics/types';
import { useDashNavigation, useOptionalDashNavigation } from '../dash-app-shell';
import type { LiveState, OverviewData } from './contracts';
import { useAnalyticsLiveState, useAnalyticsRead } from './use-analytics-read';
import { useHomeAnalytics } from './use-home-analytics';
import { HomeMetricStack, type MetricChip, type MetricId, type MetricModel } from './home-metric-stack';
import { ownPostAsEngagePost } from './own-post-card';
import { useComposerIdentity } from '../composer/composer-surface';
import styles from './home-analytics.module.css';
import sectionTitle from '../home/section-title.module.css';
import { TruncatedText } from '@/components/ui/truncated-text';
import { AirdropIcon } from '@/components/ui/airdrop-icon';
import { cn } from '@/lib/utils';
import { shiftInstant } from './calendar-window';
import { basisOf, countCaption, followerHistory, hasKnown, historyDay, totalChip, withBasisLabel } from './analytics-metric-models';
import type { SeriesBasis } from '@/lib/x-analytics/series-basis';

/** At least one observed number in the window (0 counts); a covered-but-empty aggregate 0 is not one. */
function hasObservedValue(normal: OverviewData): boolean {
  const latest = normal.summary.bestPost.post?.latest;
  return normal.followers.points.some((point) => point.followers !== null)
    || normal.summary.followers.current.value !== null
    || (normal.summary.counts.total > 0 && (normal.summary.views.sum.value !== null || normal.summary.publicInteractions.sum.value !== null))
    || (latest != null && [latest.views, latest.likes, latest.replies, latest.reposts, latest.quotes, latest.bookmarks].some((value) => value !== null));
}

type SeriesPoint = { day: string | null; value: number | null };

/** Points of one series response; a response without points is no series. */
function seriesPoints(data: unknown): SeriesPoint[] | null {
  const points = (data as { points?: unknown } | null | undefined)?.points;
  return Array.isArray(points) ? points.map((point: SeriesPoint) => ({ day: point.day, value: point.value })) : null;
}

/** Follower points of the follower series: the value of each day (null = gap). */
function followerValues(data: unknown): (number | null)[] | null {
  const points = (data as { points?: unknown } | null | undefined)?.points;
  return Array.isArray(points) ? points.map((point: { followers: number | null }) => point.followers) : null;
}

/** Stable no-op: a failed sparkline or previous-window read stays silent (no toast); the card simply draws less. */
const ignoreSparklineFailure = () => {};

/** The block's title row: the loaded block and its skeleton share this heading (UXR-16). */
function HomeAnalyticsTitle() {
  const t = useTranslations('xAnalytics');
  return <h2 className={cn(sectionTitle.title, sectionTitle.titleRow)} data-home-metrics-title>
    <TruncatedText as="span" text={t('homeTitle')} className={sectionTitle.titleText}>{t('homeTitle')}</TruncatedText>
    <AirdropIcon size={20} className={cn(sectionTitle.titleIcon, styles.metricsIcon)} />
  </h2>;
}

/** The four loading cards: the loaded block's cards with their real labels and icons, values null (shimmer). */
function useLoadingMetrics(): MetricModel[] {
  const t = useTranslations('xAnalytics');
  const home = useTranslations('dashboard.home.analytics');
  return [
    { id: 'followers', label: home('followers'), ariaLabel: t('weeklyFollowers'), value: null },
    { id: 'impressions', label: home('impressions'), ariaLabel: t('metrics.views'), value: null },
    { id: 'topPost', label: home('topPost'), ariaLabel: t('bestPost'), value: null },
    { id: 'engagements', label: home('engagements'), ariaLabel: t('publicInteractions'), value: null },
  ];
}

/** The analytics block on the first frame, before its first read (UXR-16): the title row and the loading cards. Details opens Analytics, as the loaded block does. */
export function HomeAnalyticsSkeleton() {
  const navigation = useOptionalDashNavigation();
  const home = useTranslations('dashboard.home.analytics');
  const cards = useLoadingMetrics();
  return <div className={styles.metricsBlock} data-home-analytics-skeleton aria-busy="true">
    <HomeAnalyticsTitle />
    <HomeMetricStack metrics={cards} detailsLabel={home('details')} openLabel={home('openOnX')} onDetails={() => navigation?.selectNavItem('analytics')} onPrewarm={() => {}} />
  </div>;
}


/**
 * No page-level positioning. Home and Last 7 days consume the same server-resolved window.
 * Visible only with real same-scope data; a server-proven returning scope shows the skeleton
 * while its read is pending. Never an empty, error or connect state (founder 2026-10-07).
 */
export function HomeAnalytics({ authUserId, activeProjectId, asOf: initialAsOf, initialHistory, missions }: {
  authUserId: string | null; activeProjectId: string | null; asOf?: string; initialHistory: HomeAnalyticsHistory; missions?: ReactNode;
}) {
  const t = useTranslations('xAnalytics');
  const home = useTranslations('dashboard.home.analytics');
  const format = useFormatter();
  const identity = useComposerIdentity();
  const navigation = useDashNavigation();
  const bundle = useHomeAnalytics({ authUserId, activeProjectId, scopeKey: initialHistory?.scopeKey ?? null, asOf: initialAsOf });
  const response = bundle.result?.data;
  const overview = { ...bundle, result: bundle.result ? { ...bundle.result, data: response && 'overview' in response ? response.overview : response } : null };
  const data = overview.result?.data;
  const normal = data && !('state' in data && typeof data.state === 'string') ? data as OverviewData : null;
  const refresh = bundle.refresh;
  const state = useMemo<LiveState | null>(() => normal ? { ...normal.state, dataStamp: overview.result?.dataStamp ?? '' } : null,
    [normal, overview.result?.dataStamp]);
  // Called before any hidden return: a hidden first collection still settles into a refresh.
  useAnalyticsLiveState(state, 'home7d', refresh);
  // Current-window charts share the overview's captured window/stamp. Optional failures stay silent and draw less.
  const viewsSeries = response && 'overview' in response && response.views.status === 'ok' ? response.views.data : null;
  const interactionsSeries = response && 'overview' in response && response.publicInteractions.status === 'ok' ? response.publicInteractions.data : null;
  // The previous window (the same window ending one week earlier) is read only once a metric is prewarmed by hover, focus or
  // press. Usually it is ready when the card expands; until then the expanded chart shows a skeleton. Never read on every load.
  const [wanted, setWanted] = useState({ followers: false, views: false, interactions: false });
  const previousAsOf = overview.result?.asOf ? shiftInstant(overview.result.asOf, -7) : null;
  const previousUrl = (metric: string, source: 'auto' | 'tracked', on: boolean) => normal && previousAsOf && on
    ? `/api/x-analytics/series?period=7d&asOf=${encodeURIComponent(previousAsOf)}&source=${source}&metric=${metric}` : null;
  const previousViews = useAnalyticsRead<unknown>(previousUrl('views', 'auto', wanted.views), ignoreSparklineFailure);
  const previousInteractions = useAnalyticsRead<unknown>(previousUrl('publicInteractions', 'auto', wanted.interactions), ignoreSparklineFailure);
  const previousFollowers = useAnalyticsRead<unknown>(previousUrl('followers', 'tracked', wanted.followers), ignoreSparklineFailure);
  const onPrewarm = useCallback((id: MetricId) => {
    const key = id === 'followers' ? 'followers' : id === 'impressions' ? 'views' : id === 'engagements' ? 'interactions' : null;
    if (key) setWanted((previous) => previous[key] ? previous : { ...previous, [key]: true });
  }, []);
  // A trusted Page snapshot owns the scope; without one (no account at SSR) the first API scope is adopted.
  const [adoptedScope, setAdoptedScope] = useState<string | null>(null);
  if (initialHistory === null && adoptedScope === null && normal) setAdoptedScope(normal.analyticsHistory.scopeKey);
  const scopeKey = initialHistory ? initialHistory.scopeKey : adoptedScope ?? normal?.analyticsHistory.scopeKey;
  const loaded = normal !== null && normal.analyticsHistory.scopeKey === scopeKey && normal.analyticsHistory.hasData && hasObservedValue(normal) ? normal : null;
  // The missions card keeps one tree position in every analytics state (first cell of the grid); its wrapper stays empty (and hidden) when the card renders nothing.
  const missionCell = <div className={styles.missionSlot} data-home-mission-slot>{missions}</div>;
  const loadingCards = useLoadingMetrics();
  const withMetrics = loaded !== null || overview.busy;
  const compact = (value: number) => format.number(value, { notation: 'compact', maximumFractionDigits: 1 }).toLowerCase();
  const known = (value: Known<number>, render: (value: number) => string) => value.value === null ? '—' : render(value.value);
  const summary = loaded?.summary;
  const growth = summary?.followers.netChange.value ?? null;
  const current = summary?.followers.current.value ?? null;
  const bestViews = summary?.bestPost.post?.latest?.views ?? null;
  const signed = (value: number) => format.number(value, { signDisplay: 'exceptZero' });
  // Percent chip: only when the server has the comparison; its title is the accessible name.
  const percentChip = (pct: Known<number>): MetricChip | null => pct.value === null ? null : {
    text: `${format.number(pct.value, { maximumFractionDigits: 0, signDisplay: 'exceptZero' })}%`, negative: pct.value < 0, title: home('vsPreviousWeek'),
  };
  const bestKey = summary?.bestPost.label === 'best' || !summary ? 'bestPost' : 'bestLoaded';
  const viewsPoints = seriesPoints(viewsSeries);
  const interactionsPoints = seriesPoints(interactionsSeries);
  const dayOf = (points: SeriesPoint[] | null) => (points ?? []).map((point) => point.day ?? '');
  const valuesOf = (points: SeriesPoint[] | null) => (points ?? []).map((point) => point.value);
  const chartLabels = { current: home('chartLast7'), previous: home('chartPrevious7') };
  // Top Post: our own stored top post as the bare post card (text, date, latest counters; no X call).
  const topPost = summary?.bestPost.post ?? null;
  const topPostModel = topPost && summary?.coverage.asOf ? { post: ownPostAsEngagePost(topPost, identity, normal?.topPostMedia ?? []), now: Date.parse(summary.coverage.asOf), avatarUrl: identity?.avatarUrl ?? null, href: `https://x.com/i/web/status/${topPost.postId}` } : null;
  const byPublishDate = t('byPublishDate');
   
  // window is compared only on the current window's basis.
  const viewsBasis = basisOf(viewsSeries);
  const interactionsBasis = basisOf(interactionsSeries);
  const previousOn = (read: unknown, basis: SeriesBasis | null): (number | null)[] | null => {
    const points = basisOf(read) === basis ? seriesPoints(read) : null;
    return points ? valuesOf(points) : null;
  };
  const history = followerHistory(loaded?.followers.points ?? []);
  const historyText = history.start !== null ? t('followersHistoryStarts', { date: historyDay(history.start) }) : null;
  const metrics: MetricModel[] = summary ? [
    // Followers: the count is the value; the 7-day net change is the chip (no % for followers, it is growth of growth).
    // With the count unknown the net change is the value instead, and no chip repeats it.
    { id: 'followers', label: home('followers'), ariaLabel: t('weeklyFollowers'),
      value: current !== null ? format.number(current) : growth !== null ? signed(growth) : known(summary.followers.current, (value) => format.number(value)),
      chip: current !== null && growth !== null ? { text: signed(growth), negative: growth < 0, title: home('followersChange', { change: signed(growth) }) } : null,
      caption: home('followersExplain'),
      avatars: normal ? normal.followerAvatars : [],
      chartShowsFlat: history.trend,
      chartNote: history.trend ? null : historyText,
      chart: history.trend ? { days: loaded.followers.points.map((point) => point.day), current: loaded.followers.points.map((point) => point.followers),
        previous: followerValues(previousFollowers.result?.data), previousLoading: previousFollowers.busy, labels: chartLabels } : null },
    // Impressions: views include replies; the caption names both counts (posts = originals and quotes).
    { id: 'impressions', label: home('impressions'), ariaLabel: t('metrics.views'),
      value: known(summary.views.sum, compact), chip: totalChip(summary.views.sum, percentChip(summary.views.vsPrevious.pct), t),
      caption: countCaption(summary, t, (counts) => home('impressionsCaption', counts)),
      chartShowsFlat: hasKnown(viewsPoints ?? []),
      chart: withBasisLabel(viewsPoints ? { days: dayOf(viewsPoints), current: valuesOf(viewsPoints), previous: previousOn(previousViews.result?.data, viewsBasis),
        previousLoading: previousViews.busy, labels: chartLabels } : null, viewsBasis, byPublishDate) },
    // Top Post: the value is the post's views (top-right); the foot explains the number and opens the post on X.
    { id: 'topPost', label: home('topPost'), ariaLabel: t(bestKey),
      value: bestViews !== null ? home('views', { count: compact(bestViews) }) : '—', caption: home('topPostExplain'),
      post: topPostModel },
    { id: 'engagements', label: home('engagements'), ariaLabel: t('publicInteractions'),
      value: known(summary.publicInteractions.sum, compact), chip: totalChip(summary.publicInteractions.sum, percentChip(summary.publicInteractions.vsPrevious.pct), t),
      caption: summary.publicInteractions.sum.value !== null ? home('engagementsCaption') : undefined,
      chartShowsFlat: hasKnown(interactionsPoints ?? []),
      chart: withBasisLabel(interactionsPoints ? { days: dayOf(interactionsPoints), current: valuesOf(interactionsPoints), previous: previousOn(previousInteractions.result?.data, interactionsBasis),
        previousLoading: previousInteractions.busy, labels: chartLabels } : null, interactionsBasis, byPublishDate) },
  ] : loadingCards;
  return <section className={styles.analytics} data-home-analytics={withMetrics ? true : undefined} aria-label={withMetrics ? t('homeTitle') : undefined} aria-busy={withMetrics ? overview.busy : undefined}>
    <div className={styles.grid}>
      {missionCell}
      {withMetrics ? <div className={styles.metricsBlock}>
        <HomeAnalyticsTitle />
        <HomeMetricStack metrics={metrics} detailsLabel={home('details')} openLabel={home('openOnX')} onDetails={() => navigation.selectNavItem('analytics')}
          onPrewarm={onPrewarm} />
      </div> : null}
    </div>
  </section>;
}
