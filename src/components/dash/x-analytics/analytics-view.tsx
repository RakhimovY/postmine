'use client';

import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { DashPageSlot } from '../dash-app-shell';
import { Download } from 'lucide-react';
import { PERIODS, type PeriodCode } from './metric-map';
import type { LiveState, OverviewResponse, PublishedFieldsSeries, SeriesResponse } from './contracts';
import { needsLiveRead, useAnalyticsFailures, useAnalyticsLiveState, useAnalyticsTabRead } from './use-analytics-read';
import { KpiTile } from './summary-blocks';
import { PostingCalendar, PostingCalendarSkeleton } from './posting-calendar';
import { dailyPoints } from './analytics-metric-models';
import { PERIOD_DAYS, shiftInstant } from './calendar-window';
import { AnalyticsMetricStack, PublicInteractions } from './analytics-metric-stack';
import { ChartSvg, EmptyChart, GainChart, GainChartSkeleton, type GainSelection } from './gain-chart';
import { DayDrawer, PostsList, PostsListSkeleton, TopPosts, TopPostsSkeleton } from './posts-list';
import { CsvImportButton } from './csv-import-button';
import { ExportCsvButton } from './export-csv-button';
import styles from './x-analytics.module.css';
import { Button } from '@/components/ui/button';
import { useTabMemory } from '../tab-memory';


const PERIOD_EVENT = 'x-analytics-period';
const subscribePeriod = (notify: () => void) => {
  window.addEventListener('popstate', notify); window.addEventListener(PERIOD_EVENT, notify);
  return () => { window.removeEventListener('popstate', notify); window.removeEventListener(PERIOD_EVENT, notify); };
};
const readPeriod = (): PeriodCode => {
  const value = new URLSearchParams(window.location.search).get('period');
  return PERIODS.find((period) => period === value) ?? '30d';
};

export function AnalyticsView() {
  const t = useTranslations('xAnalytics');
  const memory = useTabMemory();
  const period = useSyncExternalStore(subscribePeriod, readPeriod, () => '30d' as PeriodCode);
  const [selectedDay, setDay] = useState<{ period: PeriodCode; day: string } | null>(null);
  if (selectedDay && selectedDay.period !== period) setDay(null);
  const day = selectedDay?.period === period ? selectedDay.day : null;
  const [gain, setGain] = useState<GainSelection>({ metric: 'views' });
  const failures = useAnalyticsFailures(period);
  const reporter = failures.reporter;
  const [refresh, setRefresh] = useState<{ period: PeriodCode; revision: number } | null>(null);
  const overviewQuery = `period=${period}&calendar=year${refresh?.period === period ? `&refresh=1&revision=${refresh.revision}` : ''}`;
  const overview = useAnalyticsTabRead<OverviewResponse>(`/api/x-analytics/overview?${overviewQuery}`, reporter);
  const data = overview.result?.data;
  const normal = data && typeof data.state !== 'string' ? data as Exclude<OverviewResponse, { state: string }> : null;
  const calendarScroll = useRef({ yearEnd: normal?.yearCalendar?.to, left: null as number | null });
  const empty = data && 'state' in data && data.state === 'empty_history' ? data : null;
  const noAccount = data && 'state' in data && data.state === 'no_account';
  const asOf = overview.result?.asOf ?? empty?.asOf;
  const refreshBlocks = useCallback(() => {
    memory?.invalidate('analytics');
    setRefresh((previous) => ({ period, revision: (previous?.revision ?? 0) + 1 }));
  }, [period, memory]);
  const initial = useMemo<LiveState | null>(() => normal ? { ...normal.state, dataStamp: overview.result?.dataStamp ?? '' }
    : empty ? { activity: empty.activity, pendingReturnRefresh: empty.pendingReturnRefresh, coverage: empty.coverage, windowPending: empty.windowPending, dataStamp: empty.dataStamp } : null,
  [normal, empty, overview.result?.dataStamp]);
  const live = useAnalyticsLiveState(initial, period, refreshBlocks, reporter);
  const settled = initial === null || !needsLiveRead(initial);
  const selectedQuery = `period=${period}${asOf ? `&asOf=${encodeURIComponent(asOf)}` : ''}`;
  const seriesQuery = normal && asOf ? `/api/x-analytics/series?${selectedQuery}` : null;
   
  // The calendar's day tooltip states each day's observed change (the tracked series), so a gap elsewhere never hides a measured day.
  const views = useAnalyticsTabRead<SeriesResponse>(seriesQuery ? `${seriesQuery}&source=auto&metric=views` : null, reporter, settled);
  const interactions = useAnalyticsTabRead<SeriesResponse>(seriesQuery ? `${seriesQuery}&source=auto&metric=publicInteractions` : null, reporter, settled);
  const calendarViews = useAnalyticsTabRead<SeriesResponse>(seriesQuery ? `${seriesQuery}&source=tracked&metric=views` : null, reporter, settled);
  const calendarInteractions = useAnalyticsTabRead<SeriesResponse>(seriesQuery ? `${seriesQuery}&source=tracked&metric=publicInteractions` : null, reporter, settled);
  // Fixed hook count. The Daily history and the Public interactions' two published reads (this Period, and the previous window of the same length) start with the primary pair, in parallel.
  const gainRead = useAnalyticsTabRead<SeriesResponse>(seriesQuery ? `${seriesQuery}&source=merged&metric=${gain.metric}` : null, reporter, settled);
  const previousAsOf = normal && asOf && PERIOD_DAYS[period] ? shiftInstant(asOf, -PERIOD_DAYS[period]!) : null;
  const fieldsRead = useAnalyticsTabRead<PublishedFieldsSeries>(seriesQuery ? `${seriesQuery}&source=published&metric=publicInteractionFields` : null, reporter, settled);
  const previousFieldsRead = useAnalyticsTabRead<PublishedFieldsSeries>(previousAsOf ? `/api/x-analytics/series?period=${period}&asOf=${encodeURIComponent(previousAsOf)}&source=published&metric=publicInteractionFields` : null, reporter, settled);
  const interactionSeries = fieldsRead.result?.data.fields ?? {};
  const interactionPrevious = previousFieldsRead.result?.data.fields ?? {};
  const postsQuery = `/api/x-analytics/posts?period=${period}`;
  const openDay = (value: string) => setDay({ period, day: value });
  const selectPeriod = (value: PeriodCode) => {
    const url = new URL(window.location.href); url.searchParams.set('period', value);
    window.history.pushState(window.history.state, '', url); window.dispatchEvent(new Event(PERIOD_EVENT)); setDay(null);
  };
  return <div className={styles.view}>
    <DashPageSlot name="headerEnd"><div className={styles.actions}>
      {!noAccount ? <CsvImportButton disabled={!normal && !empty} onChanged={refreshBlocks} /> : null}
      {normal ? <ExportCsvButton query={selectedQuery} onRefresh={refreshBlocks} /> : !data && !failures.failed ? <Button type="button" variant="secondary" size="S" disabled><Download size={16} aria-hidden="true" />{t('export')}</Button> : null}
      <select className="select" aria-label={t('period')} value={period} onChange={(event) => selectPeriod(event.target.value as PeriodCode)}>
        {PERIODS.map((code) => <option key={code} value={code}>{t(`analyticsPresentation.periods.${code}`)}</option>)}
      </select>
    </div></DashPageSlot>
      <div className={styles.content} aria-busy={overview.busy}>
        {!data && !failures.failed ? <AnalyticsLoadingBody period={period} /> : null}
        {failures.failed && day === null ? <Button variant="secondary" size="S" className={styles.retry} onClick={reporter.retry}
          disabled={failures.retrying} aria-busy={failures.retrying}>{t('retry')}</Button> : null}
        {noAccount ? <div className={styles.emptyChart}><h2>{t('connectX')}</h2></div> : null}
        {normal ? <div className={styles.topRow}>
          <PostingCalendar calendar={normal.calendar} year={normal.yearCalendar} period={period} scrollRef={calendarScroll} onDay={openDay}
            daily={{ views: dailyPoints(calendarViews.result?.data), engagements: dailyPoints(calendarInteractions.result?.data) }} />
          <AnalyticsMetricStack normal={normal} period={period} views={views.result?.data ?? null} interactions={interactions.result?.data ?? null} />
        </div> : null}
        {empty ? <>
          <div className={styles.kpis}>{([
            ['metrics.followers', 'followers'], ['publications', 'posts'],
            ['metrics.views', 'impressions'], ['publicInteractions', 'engagements'],
          ] as const).map(([label, heading]) => <KpiTile key={label} label={t(label)}
            heading={t(`analyticsPresentation.${heading}`)} value={{ value: null, reason: 'no_coverage' }} compact
            spark={(facts) => <ChartSvg mini presentation="analytics" label={t(label)} points={[]} mode="line" timezone="UTC"
              resetKey={label} tooltipContent={facts} />} />)}</div>
          <section className={styles.panel}><EmptyChart collectionStart={empty.coverage.from} /></section>
        </> : null}
        {normal ? <>
        <div className={styles.pairRow}>
          <PublicInteractions engagement={normal.engagement} series={interactionSeries} previous={interactionPrevious} period={period} />
          <GainChart data={normal} baseQuery={`/api/x-analytics/series?${selectedQuery}`}
            collectionStart={live?.coverage.from ?? null} onDay={openDay}
            selection={gain} onSelection={setGain} reads={gainRead} reporter={reporter} />
        </div>
          <TopPosts baseQuery={postsQuery} latestAsOf={asOf} timezone={normal.summary.coverage.timezone} spotlight={normal.summary.bestPost} reporter={reporter} memorySettled={settled} />
          <PostsList baseQuery={postsQuery} latestAsOf={asOf} liveStamp={live?.dataStamp} timezone={normal.summary.coverage.timezone} reporter={reporter} memorySettled={settled} />
          <DayDrawer day={day} baseQuery={day && !normal.calendar.days.some((entry) => entry.day === day) ? '/api/x-analytics/posts?period=all' : postsQuery}
            latestAsOf={asOf} timezone={normal.summary.coverage.timezone} onClose={() => setDay(null)} reporter={reporter} failed={failures.failed} retrying={failures.retrying} memorySettled={settled} />
        </> : null}
      </div>
  </div>;
}

 
function AnalyticsLoadingBody({ period }: { period: PeriodCode }) {
  return <>
    <div className={styles.topRow}>
      <PostingCalendarSkeleton period={period} />
      <AnalyticsMetricStack normal={null} period={period} views={null} interactions={null} />
    </div>
    <div className={styles.pairRow}>
      <PublicInteractions engagement={null} series={{}} previous={{}} period={period} />
      <GainChartSkeleton />
    </div>
    <TopPostsSkeleton />
    <PostsListSkeleton />
  </>;
}
