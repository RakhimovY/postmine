'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { type CSSProperties, type ReactNode } from 'react';
import type { Comparison, Known } from '@/lib/x-analytics/aggregates';
import type { DailySeries, OverviewData, SeriesResponse } from './contracts';
import { Skeleton } from '@/components/ui/skeleton';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { ChartSvg } from './gain-chart';
import type { AnalyticsSeriesRead } from './use-analytics-read';
import { ColumnTabs } from '@/components/ui/column-tabs';
import styles from './x-analytics.module.css';

/** The approved mock abbreviates five-digit and larger tile figures with a lowercase suffix (44k); exact values stay in the facts. */
const COMPACT_FROM = 10_000;

export function KnownValue({ value, percent = false, kpi = false, signDisplay, abbreviate = false, rowChars = 0 }: {
  value: Known<number>; percent?: boolean; kpi?: boolean; signDisplay?: Intl.NumberFormatOptions['signDisplay'];
  /** Compact-tile primary: abbreviated figure and the inline delta's share of the row width. */
  abbreviate?: boolean; rowChars?: number;
}) {
  const t = useTranslations('xAnalytics');
  const format = useFormatter();
  const compactFigure = abbreviate && value.value !== null && Math.abs(value.value) >= COMPACT_FROM;
  // Only a compact suffix has letters; lowercase it as the mock does (44k).
  const formatted = value.value === null ? '—'
    : `${format.number(value.value, { maximumFractionDigits: percent ? 1 : 0, signDisplay,
      ...(compactFigure ? { notation: 'compact' } : {}) }).toLowerCase()}${percent ? '%' : ''}`;
  const content = value.value === null ? <><span>{formatted}</span><small>{t(`reasons.${value.reason}`)}</small></>
    : <span>{formatted}</span>;
  return kpi ? <div className={styles.number} style={{ '--chars': formatted.length + rowChars } as CSSProperties}>{content}</div> : content;
}

export function KpiTile({ label, heading, value, children, comparison, compact = false, spark, signDisplay }: {
  label: string; heading?: string; value: Known<number>; children?: ReactNode; comparison?: Comparison;
  compact?: boolean; spark?: (facts: ReactNode) => ReactNode; signDisplay?: Intl.NumberFormatOptions['signDisplay'];
}) {
  const t = useTranslations('xAnalytics');
  const format = useFormatter();
  const change = comparison?.absoluteChange.value ?? null;
  const deltaText = compact && comparison ? change === null ? '—' : Math.abs(change) >= COMPACT_FROM
    ? format.number(Math.abs(change), { notation: 'compact' }).toLowerCase() : format.number(Math.abs(change)) : undefined;
  const inlineDelta = !!comparison && value.value !== null;
  // The smaller inline delta (arrow, gap, digits) takes roughly half a primary glyph per character.
  const deltaChars = inlineDelta && deltaText ? Math.ceil(deltaText.length / 2) + 1 : 0;
  const deltaLabel = compact && comparison ? `${label}: ${t('netChange')} ${comparison.absoluteChange.value === null
    ? `${deltaText} ${t(`reasons.${comparison.absoluteChange.reason}`)}`
    : format.number(comparison.absoluteChange.value, { signDisplay: 'always' })}` : undefined;
  if (compact) return <section className={`${styles.kpi} ${styles.analyticsKpi}`} aria-label={label}>
    <h3>{heading ?? label}</h3>
    <div className={styles.primaryRow}>
      <KnownValue value={value} kpi abbreviate rowChars={deltaChars} />
      {/* An unknown primary is one dash; its comparison stays only in the tooltip facts. */}
      {inlineDelta ? <span className={styles.inlineDelta} role="img" aria-label={deltaLabel}
        data-negative={change !== null && change < 0}>
        {change === null ? deltaText : <>
          {change < 0 ? <ArrowDown size={14} aria-hidden /> : <ArrowUp size={14} aria-hidden />}
          {deltaText}
        </>}
      </span> : null}
    </div>
    {spark?.(<>
      <strong>{label}</strong><KnownValue value={value} kpi />
      {children}
      {comparison ? <div className={styles.comparison}>
        <span><KnownValue value={comparison.previous} /></span>
        <span><KnownValue value={comparison.pct} percent /> {t('vsPrevious')}</span>
        <span role="img" aria-label={deltaLabel}>{comparison.absoluteChange.value === null
          ? <KnownValue value={comparison.absoluteChange} />
          : format.number(comparison.absoluteChange.value, { signDisplay: 'always' })}</span>
      </div> : null}
    </>)}
  </section>;
  return <section className={styles.kpi} aria-label={label}>
    <h3>{label}</h3><KnownValue value={value} kpi signDisplay={signDisplay} />
    {children}
    {comparison ? <div className={styles.comparison}>
      {comparison.absoluteChange.value !== null ? <span>{format.number(comparison.absoluteChange.value, { signDisplay: 'always' })}</span> : null}
      <span><KnownValue value={comparison.pct} percent /> {t('vsPrevious')}</span>
    </div> : null}
  </section>;
}

