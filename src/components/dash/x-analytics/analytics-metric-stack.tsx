'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { InfoHint } from '@/components/ui/info-hint';
import { HomeMetricStack } from './home-metric-stack';
import { analyticsInteractionModels, analyticsMetricModels, basisOf, dailyPoints, type InteractionField, type NumberFormats, type SeriesPoint } from './analytics-metric-models';
import type { OverviewData } from './contracts';
import type { PeriodCode } from './metric-map';
import styles from './x-analytics.module.css';

/** The number formats the Analytics cards share (the Period cards and the public interaction cards). */
function useNumberFormats(): NumberFormats {
  const format = useFormatter();
  return {
    plain: (value) => format.number(value),
    compact: (value) => format.number(value, { notation: 'compact', maximumFractionDigits: 1 }).toLowerCase(),
    signed: (value) => format.number(value, { signDisplay: 'exceptZero' }),
    percent: (value) => format.number(value, { maximumFractionDigits: 0, signDisplay: 'exceptZero' }),
  };
}

/** The Analytics top row's metric cards (A2): the Period's four cards beside the streak. `normal` null is the loading shape. */
export function AnalyticsMetricStack({ normal, period, views, interactions }: {
  normal: OverviewData | null; period: PeriodCode; views: unknown; interactions: unknown;
}) {
  const t = useTranslations('xAnalytics');
  const numbers = useNumberFormats();
  const metrics = analyticsMetricModels({
    summary: normal?.summary ?? null,
    followers: normal?.followers.points ?? null,
    calendar: normal?.calendar.days ?? null,
    views: dailyPoints(views),
    viewsBasis: basisOf(views),
    interactions: dailyPoints(interactions),
    interactionsBasis: basisOf(interactions),
    avatars: normal?.followerAvatars ?? [],
    period,
    t: (key, values) => t(key as never, values as never),
    numbers,
    chartLabel: t(`analyticsPresentation.periods.${period}` as never),
  });
  return <HomeMetricStack metrics={metrics} scope="analytics-top" />;
}

/** The public interactions block: one heading (its meaning in the hint), then the four square cards. `engagement` null is the loading shape of the same block. */
export function PublicInteractions({ engagement, series, previous, period }: {
  engagement: OverviewData['engagement'] | null; series: Partial<Record<InteractionField, readonly SeriesPoint[] | null>>;
  previous: Partial<Record<InteractionField, readonly SeriesPoint[] | null>>; period: PeriodCode;
}) {
  const t = useTranslations('xAnalytics');
  const numbers = useNumberFormats();
  const metrics = analyticsInteractionModels({
    engagement, series, previous, period, numbers,
    t: (key, values) => t(key as never, values as never),
    chartLabel: t(`analyticsPresentation.periods.${period}` as never),
  });
  return <section className={styles.interactions} aria-hidden={engagement ? undefined : true}>
    <div className={styles.sectionHeader}>
      <h2>{t('publicInteractions')}<InfoHint label={t('engagementTotalsCaption')} /></h2>
    </div>
    <HomeMetricStack metrics={metrics} scope="analytics-interactions" />
  </section>;
}
