'use client';

import { useCallback, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import type { SeriesPoint } from '@/lib/x-analytics/aggregates';
import type { DailySeries, OverviewData, SeriesResponse } from './contracts';
import { GAIN_METRICS, type GainMetric } from './metric-map';
import { basisOf } from './analytics-metric-models';
import { filledPath, isolatedIndexes, linePath } from './chart-values';
import { useAnalyticsRead, type AnalyticsReadReporter, type AnalyticsSeriesRead } from './use-analytics-read';
import { Skeleton } from '@/components/ui/skeleton';
import { localDateOf } from '@/lib/posts/schedule-time';
import { ChartNoAxesColumn, ChartSpline } from 'lucide-react';
import { Hint } from '@/components/ui/tooltip';
import { notify } from '@/lib/toast';
import styles from './x-analytics.module.css';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { Button } from '@/components/ui/button';

export interface ChartPoint extends SeriesPoint { carried?: boolean }

function adjacentDaily(left: ChartPoint | undefined, right: ChartPoint): boolean {
  return left?.value != null && Math.abs(Date.parse(right.day) - Date.parse(left.day)) === 86_400_000;
}

export function EmptyChart({ collectionStart }: { collectionStart?: string | null }) {
  const t = useTranslations('xAnalytics');
  return <div className={styles.emptyChart}><p>{t('emptyHistory')}</p>
    {collectionStart ? <small>{t('collectionStart', { date: collectionStart.slice(0, 10) })}</small> : null}
  </div>;
}

interface ChartSvgProps {
  points: ChartPoint[]; mode: 'line' | 'bar'; timezone: string; calendar?: OverviewData['calendar'];
  onDay?: (day: string) => void; resetKey: string; mini?: boolean; label?: string; presentation?: 'analytics';
  showObservedArea?: boolean; fullBleed?: boolean; tooltipContent?: ReactNode;
  /** Home card: the same series one window earlier, aligned by index. Routes to WindowPlot; the Analytics chart never sets it. */
  window?: WindowSeries;
}

export function ChartSvg(props: ChartSvgProps) {
  if (props.window) return <WindowPlot points={props.points} window={props.window} mini={props.mini} />;
  return props.mini && props.tooltipContent == null ? <ChartPlot {...props} /> : <InteractiveChart {...props} />;
}

/** Only the interactive renderer owns tooltip state and the single dismiss subscription set. */
function InteractiveChart(props: ChartSvgProps) {
  const t = useTranslations('xAnalytics');
  const format = useFormatter();
  const [tip, setTip] = useState<ChartPoint | 'facts' | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const hasFacts = props.tooltipContent != null;
  const tooltipId = useId();
  const point = tip !== 'facts' ? tip : null;
  useEffect(() => {
    const close = (event?: Event) => {
      if (hasFacts && event?.target instanceof Element && frame.current?.contains(event.target)
        && event.target.closest('[role="tooltip"]')) return;
      setTip(null);
    };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    const outside = (event: PointerEvent) => { if (!frame.current?.contains(event.target as Node)) close(); };
    window.addEventListener('scroll', close, true);
    window.addEventListener('wheel', close, { passive: true, capture: true });
    window.addEventListener('touchmove', close, { passive: true, capture: true });
    window.addEventListener('keydown', key);
    if (hasFacts) window.addEventListener('pointerdown', outside, true);
    return () => {
      window.removeEventListener('scroll', close, true); window.removeEventListener('wheel', close, true);
      window.removeEventListener('touchmove', close, true); window.removeEventListener('keydown', key);
      if (hasFacts) window.removeEventListener('pointerdown', outside, true);
    };
  }, [hasFacts]);
  // A new resetKey clears the open tip during render (no effect): the same render that sees the key cannot show a stale tip.
  const [tipResetKey, setTipResetKey] = useState(props.resetKey);
  if (tipResetKey !== props.resetKey) { setTipResetKey(props.resetKey); setTip(null); }
  const count = point?.day ? props.calendar?.days.find((day) => day.day === point.day) : undefined;
  const postCount = count?.posts != null && count?.replies != null ? count.posts + count.replies : null;
  return <div ref={frame} className={props.mini ? styles.miniChartFrame : styles.chartFrame}
    onPointerLeave={(event) => { if (!hasFacts || event.pointerType !== 'touch') setTip(null); }}
    onBlur={hasFacts ? (event) => { if (!event.currentTarget.contains(event.relatedTarget)) setTip(null); } : undefined}>
    <ChartPlot {...props} onTip={setTip} onFacts={hasFacts ? () => setTip('facts') : undefined}
      tooltipId={hasFacts && tip !== null ? tooltipId : undefined} />
    {tip !== null ? <div role="tooltip" id={hasFacts ? tooltipId : undefined} className={styles.chartTooltip}>
      {point ? <>
        <strong>{point.day}</strong>
        {point.source ? <small>{t(`dailySources.${point.source}`)}</small> : null}
        {point.from ? <small>{t('since', { time: format.dateTime(new Date(point.from), { dateStyle: 'medium', timeStyle: 'short', timeZone: props.timezone }) })}</small> : null}
        <span>{point.value === null ? '—' : format.number(point.value)}</span>
        {point.carried ? <small>{t('carried')}</small> : null}
        {props.onDay ? <Button variant="secondary" size="S" onClick={() => { props.onDay!(point.day); setTip(null); }}>{postCount === null ? t('dayPosts') : t('dayPostsCount', { count: postCount })}</Button> : null}
      </> : null}
      {props.tooltipContent}
    </div> : null}
  </div>;
}

/** One geometry for detail and passive minis: actual date spacing, no interpolation of intervals. */
function ChartPlot({ points, mode, timezone, mini = false, label, onTip, onFacts, tooltipId, presentation, showObservedArea = false, fullBleed = false }: ChartSvgProps & {
  onTip?: (point: ChartPoint) => void; onFacts?: () => void; tooltipId?: string;
}) {
  const t = useTranslations('xAnalytics');
  const format = useFormatter();
  const id = useId();
  const svg = useRef<SVGSVGElement>(null);
  const [plotWidth, setPlotWidth] = useState(900);
  useEffect(() => {
    const element = svg.current;
    if (!element || mini || presentation !== 'analytics') return;
    const measure = () => { if (element.clientWidth > 0) setPlotWidth(element.clientWidth); };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [mini, presentation]);
  const days = [...new Set(points.map((point) => point.day))].sort();
  const first = Date.parse(days[0] ?? '1970-01-01'), last = Date.parse(days.at(-1) ?? '1970-01-01');
  const span = Math.max(1, (last - first) / 86_400_000 + 1);
  const values = points.map((point) => point.value).filter((value): value is number => value !== null);
  const min = Math.min(0, ...values), max = Math.max(1, ...values);
  const width = mini ? 300 : presentation === 'analytics' ? plotWidth : 900, height = mini ? 80 : presentation === 'analytics' ? 218 : 250;
  const leftEdge = mini ? presentation === 'analytics' ? 0 : 4 : 50;
  const rightEdge = mini ? presentation === 'analytics' ? 300 : 296 : width - 30;
  const top = mini ? 5 : 30, bottom = mini ? presentation === 'analytics' ? 80 : 74 : 210;
  const step = (rightEdge - leftEdge) / span;
  const dailyLineStep = fullBleed && mini && presentation === 'analytics' && mode === 'line' && !onFacts
    ? (rightEdge - leftEdge) / Math.max(1, span - 1) : null;
  const y = (value: number) => bottom - (bottom - top) * (value - min) / (max - min);
  const x = (point: ChartPoint) => {
    const dayOffset = (Date.parse(point.day) - first) / 86_400_000;
    return leftEdge + (dailyLineStep !== null
      ? span === 1 ? (rightEdge - leftEdge) / 2 : dayOffset * dailyLineStep
      : (dayOffset + .5) * step);
  };
  // Line and area run through measured days only: a null day breaks the run, nothing is carried forward, interpolated or drawn
   
  const lineLayer = () => {
    if (presentation !== 'analytics' && !showObservedArea) return <path d={linePath(points, x, y)} fill="none" className={styles.chartLine} />;
    return <g>
      <path d={filledPath(points, x, y, y(0))} fill={`url(#${id}-fill)`} pointerEvents="none" />
      <path d={linePath(points, x, y)} fill="none" className={styles.chartLine} />
    </g>;
  };
  const observed = points.filter((point) => point.value !== null);
  const latest = observed.reduce<ChartPoint | undefined>((latest, point) => (!latest || point.day >= latest.day ? point : latest), undefined);
  const missing = points.filter((point) => point.value === null).length
    + Math.max(0, span - new Set(points.map((point) => point.day)).size);
  const summary = t('miniSummary', { from: days[0] ?? '—', to: days.at(-1) ?? '—',
    last: latest ? `${latest.day}: ${format.number(latest.value!)}` : '—',
    gaps: missing, carried: points.filter((point) => point.carried).length });
  return <svg ref={svg} className={mini ? styles.miniChart : undefined} viewBox={`0 0 ${width} ${height}`}
    role={onFacts ? 'button' : 'img'} tabIndex={onFacts ? 0 : undefined}
    aria-expanded={onFacts ? tooltipId !== undefined : undefined}
    onFocus={onFacts} onPointerEnter={onFacts ? (event) => { if (event.pointerType !== 'touch') onFacts(); } : undefined} onClick={onFacts}
    onKeyDown={onFacts ? (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onFacts(); } } : undefined}
    preserveAspectRatio={presentation === 'analytics' ? 'none' : undefined}
    aria-label={label ?? t('gain')} aria-describedby={mini ? `${id}-description${tooltipId ? ` ${tooltipId}` : ''}` : tooltipId}>
    {(presentation === 'analytics' || showObservedArea) && mode === 'line' ? <defs><linearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
      <stop className={styles.chartFade} stopColor={showObservedArea ? 'var(--info)' : undefined} offset="0" stopOpacity=".4" />
      <stop className={styles.chartFade} stopColor={showObservedArea ? 'var(--info)' : undefined} offset="1" stopOpacity="0" />
    </linearGradient></defs> : null}
    {mini ? <><title>{label}</title><desc id={`${id}-description`}>{summary}</desc></> : null}
    {mini && !observed.length ? <text x={width / 2} y={height / 2} textAnchor="middle" className={styles.miniNoData}>{t('gap')}</text> : null}
    {!mini ? [min, (max + min) / 2, max].map((value) => <g key={value}><line x1={leftEdge} x2={rightEdge} y1={y(value)} y2={y(value)} className={styles.gridLine} /><text x={3} y={y(value) + 4}>{format.number(value, { notation: 'compact', maximumFractionDigits: 1 })}</text></g>) : null}
    {mode === 'line' ? lineLayer() : null}
    {points.map((point, index) => {
      const value = point.value;
      if (value === null) return null;
      const isolated = mini && presentation === 'analytics' && !point.carried
        && !adjacentDaily(points[index - 1], point) && !adjacentDaily(points[index + 1], point);
      const center = x(point);
      const right = center + step * .25;
      const left = center - step * .25;
      const pointLabel = point.day;
      const handlers = onTip && !mini ? { role: 'button', tabIndex: 0, 'aria-label': `${pointLabel}: ${value}`,
        onFocus: () => onTip(point), onPointerEnter: () => onTip(point), onClick: () => onTip(point),
        onKeyDown: (event: React.KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onTip(point); } } } : {};
      return <g key={`${point.day}:${index}`} data-carried={point.carried} {...handlers}>
        {mode === 'bar' ? <rect className={styles.chartBar}
          x={left} y={Math.min(y(0), y(value))} width={Math.max(2, right - left)} height={Math.max(1, Math.abs(y(value) - y(0)))} />
          : <circle cx={center} cy={y(value)} r={mini && presentation === 'analytics' && !point.carried ? 1 : point.carried ? 4 : 3}
            data-isolated={isolated || undefined} className={point.carried ? styles.carried : styles.chartDot} />}
        {onTip ? <rect x={left} y={top} width={Math.max(2, right - left)} height={bottom - top} fill="transparent" /> : null}
      </g>;
    })}
    {!mini && days.length && presentation !== 'analytics' ? <><text x={leftEdge} y={246}>{days[0]}</text><text x={rightEdge} y={246} textAnchor="end">{days.at(-1)}</text></> : null}
  </svg>;
}

/** Line and area paths of one series: a null breaks the line; a run of one point draws no segment (the dot layer shows it). */
export function windowPaths(xs: readonly number[], values: readonly (number | null)[], y: (value: number) => number, baseline: number): { line: string; area: string } {
  let line = '';
  let area = '';
  let run: { x: number; y: number }[] = [];
  const flush = () => {
    if (run.length >= 2) {
      const points = run.map((point) => `${point.x.toFixed(2)} ${point.y.toFixed(2)}`);
      line += `M${points.join('L')}`;
      area += `M${run[0]!.x.toFixed(2)} ${baseline}L${points.join('L')}L${run[run.length - 1]!.x.toFixed(2)} ${baseline}Z`;
    }
    run = [];
  };
  values.forEach((value, index) => {
    if (value === null) {
      flush();
      return;
    }
    run.push({ x: xs[index]!, y: y(value) });
  });
  flush();
  return { line, area };
}
/** The comparison of the window: the current series and the same series one window earlier, aligned by index. */
export interface WindowSeries { previous: ChartPoint[] | null; labels: { current: string; previous: string } }

/**
 * Card-sized window comparison: fills its parent, with gridlines, day labels, legend, hover guide, dots and a tooltip
 * (date and both values). Reached through ChartSvg whenever a `window` prop is given; the Analytics chart never passes one.
 */
function WindowPlot({ points, window, mini = false }: { points: ChartPoint[]; window: WindowSeries; mini?: boolean }) {
  const format = useFormatter();
  const frame = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, []);
  const { width, height } = size;
  const days = points.map((point) => point.day ?? '');
  const current = points.map((point) => point.value);
  const previous = window.previous ? window.previous.map((point) => point.value) : null;
  const n = days.length;
  const left = mini ? 0 : 34, right = Math.max(left + 1, width - (mini ? 0 : 6)), top = mini ? 4 : 22, bottom = Math.max(top + 1, height - (mini ? 2 : 16));
  const step = n > 1 ? (right - left) / (n - 1) : 0;
  const xs = days.map((_, index) => left + index * step);
  const all = [...current, ...(previous ?? [])].filter((value): value is number => value !== null);
  const scale = niceScale(Math.max(0, ...all));
  const min = 0, max = scale.top;
  const y = (value: number) => bottom - (bottom - top) * (value - min) / (max - min);
  const currentPaths = width > 0 ? windowPaths(xs, current, y, bottom) : null;
  const previousPaths = width > 0 && previous ? windowPaths(xs, previous, y, bottom) : null;
  const labelEvery = Math.max(1, Math.ceil(56 / Math.max(step, 1)));
  const formatValue = (value: number) => format.number(value);
  const formatTick = (value: number) => format.number(value, { notation: 'compact', maximumFractionDigits: 1 }).toLowerCase();
  const formatDay = (day: string) => format.dateTime(new Date(`${day}T00:00:00Z`), { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const formatAxisDay = (day: string) => {
    const date = new Date(`${day}T00:00:00Z`);
    return `${format.dateTime(date, { weekday: 'short', timeZone: 'UTC' })} ${format.dateTime(date, { day: 'numeric', timeZone: 'UTC' })}`;
  };
  const onMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (n === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const index = n === 1 ? 0 : Math.round((event.clientX - rect.left - left) / step);
    setHover(Math.min(n - 1, Math.max(0, index)));
  };
  const hovered = hover !== null && hover < n ? hover : null;
  const alignRight = hovered !== null && hovered >= n / 2;
  return <div ref={frame} className={styles.compareFrame} data-window-chart>
    {width > 0 ? <svg className={styles.compareSvg} width={width} height={height} viewBox={`0 0 ${width} ${height}`}
      role={mini ? undefined : 'img'} aria-hidden={mini || undefined}
      aria-label={mini ? undefined : `${window.labels.current}: ${current.filter((value) => value !== null).map((value) => formatValue(value!)).at(-1) ?? '—'}`}
      onPointerMove={mini ? undefined : onMove} onPointerDown={mini ? undefined : onMove} onPointerLeave={mini ? undefined : () => setHover(null)}>
      {!mini ? scale.ticks.map((value) => <g key={value}>
        <line x1={left} x2={right} y1={y(value)} y2={y(value)} className={styles.compareGrid} />
        <text x={0} y={y(value) + 4} className={styles.compareTick}>{formatTick(value)}</text>
      </g>) : null}
      {currentPaths?.area ? <path d={currentPaths.area} className={styles.compareArea} /> : null}
      {previousPaths?.line ? <path d={previousPaths.line} pathLength={1} className={styles.comparePrevious} /> : null}
      {currentPaths?.line ? <path d={currentPaths.line} pathLength={1} className={styles.compareCurrent} /> : null}
      {isolatedIndexes(current).map((index) => <circle key={`c${index}`} cx={xs[index]} cy={y(current[index]!)} r={3} className={styles.compareDotCurrent} data-measured-point />)}
      {previous ? isolatedIndexes(previous).map((index) => <circle key={`p${index}`} cx={xs[index]} cy={y(previous[index]!)} r={3} className={styles.compareDotPrevious} data-measured-point />) : null}
      {!mini ? days.map((day, index) => (index === n - 1 || (index % labelEvery === 0 && n - 1 - index >= labelEvery)) ? <text key={day}
        x={xs[index]} y={height - 2} textAnchor={index === 0 ? 'start' : index === n - 1 ? 'end' : 'middle'} className={styles.compareAxis}>{formatAxisDay(day)}</text> : null) : null}
      {hovered !== null ? <g>
        <line x1={xs[hovered]} x2={xs[hovered]} y1={top} y2={bottom} className={styles.compareGuide} />
        {current[hovered] != null ? <circle cx={xs[hovered]} cy={y(current[hovered]!)} r={3.5} className={styles.compareDotCurrent} /> : null}
        {previous?.[hovered] != null ? <circle cx={xs[hovered]} cy={y(previous[hovered]!)} r={3.5} className={styles.compareDotPrevious} /> : null}
      </g> : null}
    </svg> : <Skeleton className={styles.compareSkeleton} />}
    {width > 0 && !mini ? <div className={styles.compareLegend} aria-hidden="true">
      <span><i className={styles.compareSwatchCurrent} />{window.labels.current}</span>
      {previous ? <span><i className={styles.compareSwatchPrevious} />{window.labels.previous}</span> : null}
    </div> : null}
    {hovered !== null ? <div role="status" className={styles.compareTooltip} data-window-tooltip
      style={{ left: xs[hovered], transform: alignRight ? 'translateX(calc(-100% - 8px))' : 'translateX(8px)' }}>
      <strong>{formatDay(days[hovered]!)}</strong>
      <span><i className={styles.compareSwatchCurrent} />{window.labels.current} {current[hovered] == null ? '—' : formatValue(current[hovered]!)}</span>
      {previous ? <span><i className={styles.compareSwatchPrevious} />{window.labels.previous} {previous[hovered] == null ? '—' : formatValue(previous[hovered]!)}</span> : null}
    </div> : null}
  </div>;
}

/** Y-axis ticks in whole units: 0 up to a top that is a multiple of a 1, 2, 2.5 or 5 step (never 100.5). */
export function niceScale(max: number): { top: number; ticks: number[] } {
  if (!(max > 0)) return { top: 1, ticks: [0, 1] };
  const raw = Math.max(1, Math.ceil(max / 3));
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((factor) => Math.ceil(factor * magnitude)).find((candidate) => candidate >= raw) ?? raw;
  const top = Math.ceil(max / step) * step;
  return { top, ticks: Array.from({ length: top / step + 1 }, (_, index) => index * step) };
}

export interface GainSelection { metric: GainMetric }

export function GainChart({ data, baseQuery, collectionStart, onDay, selection, onSelection, reads, reporter }: {
  data: OverviewData; baseQuery: string; collectionStart: string | null;
  onDay: (day: string) => void;
  selection?: GainSelection; onSelection?: (selection: GainSelection) => void;
  reads?: AnalyticsSeriesRead<SeriesResponse>;
  reporter?: AnalyticsReadReporter;
}) {
  const t = useTranslations('xAnalytics');
  const [localSelection, setLocalSelection] = useState<GainSelection>({ metric: 'views' });
  const { metric } = selection ?? localSelection;
  const setSelection = onSelection ?? setLocalSelection;
  const [mode, setMode] = useState<'line' | 'bar'>('line');
  const chartFailure = useRef(false);
  const reportFailure = useCallback(() => {
    if (!chartFailure.current) {
      chartFailure.current = true;
      notify({ type: 'error', title: t('readFailed') });
    }
  }, [t]);
  useEffect(() => { chartFailure.current = false; }, [baseQuery, metric]);
  // One Daily history per metric: the server merges the export and the tracked posts day by day (founder rule A).
  const local = useAnalyticsRead<SeriesResponse>(reads ? null : `${baseQuery}&source=merged&metric=${metric}`, reportFailure, reporter);
  const primary = reads ?? local;
  const seriesPoints = (response: SeriesResponse | undefined): SeriesPoint[] => response && !('state' in response) && response.points.every((point) => 'value' in point)
    ? (response as DailySeries).points : [];
  const points = seriesPoints(primary.result?.data);
  const csv = points.some((point) => point.source === 'csv');
  const tracked = points.some((point) => point.source === 'tracked');
  const source = csv && tracked ? 'mixed' : csv ? 'csv' : tracked ? 'tracked' : null;
   
  const basis = basisOf(primary.result?.data);
  const loading = primary.busy;
  const failed = primary.failed;
  useEffect(() => { if (!loading && !failed) chartFailure.current = false; }, [loading, failed]);
  const ready = primary.result !== null;
  // The last loaded series stays on screen, dimmed, while a metric switch loads; the chart-shaped skeleton is for the first load only.
  const [held, setHeld] = useState<SeriesPoint[] | null>(null);
  if (ready && !loading && points.length && points !== held) setHeld(points);
  const holding = !ready && loading ? held : null;
  return <section className={styles.gainSection} aria-busy={loading}>
    <div className={styles.sectionHeader}>
      <div className={styles.gainHeading}>
        <h2>{t('gain')}</h2>
      </div>
      <div className={styles.actions}>
        <select className="select select-s" aria-label={t('metric')} value={metric} onChange={(event) => setSelection({ metric: event.target.value as GainMetric })}>
          {GAIN_METRICS.map((entry) => <option key={entry.metric} value={entry.metric}>{t(`metrics.${entry.metric}`)}</option>)}
        </select>
        <SegmentedToggle
          variant="accent"
          size="M"
          ariaLabel={`${t('line')} / ${t('bars')}`}
          value={mode}
          onChange={setMode}
          options={[
            { value: 'line', label: <Hint label={t('line')}><span><ChartSpline size={18} /></span></Hint>, ariaLabel: t('line') },
            { value: 'bar', label: <Hint label={t('bars')}><span><ChartNoAxesColumn size={18} /></span></Hint>, ariaLabel: t('bars') },
          ]}
        />
      </div>
    </div>
    <div className={`${styles.panel} ${styles.gainBody}`} aria-live={source ? 'polite' : undefined}>
      {source ? <span className={styles.caption} data-series-source>{t(`dailySources.${source}`)}</span> : null}
      {basis === 'publish_date' ? <span className={styles.caption} data-series-basis>{t('byPublishDate')}</span> : null}
      {!ready && loading && !holding ? <ChartShapeSkeleton />
        : holding ? <div className={styles.gainHolding} aria-hidden="true"><ChartSvg presentation="analytics" points={holding} mode={mode}
          timezone={data.summary.coverage.timezone} calendar={data.calendar} onDay={() => {}} resetKey={`${baseQuery}:${metric}:held`} /></div>
        : points.some((point) => point.value !== null) ? <ChartSvg presentation="analytics" points={points} mode={mode}
          timezone={data.summary.coverage.timezone} calendar={data.calendar} onDay={onDay} resetKey={`${baseQuery}:${metric}`} />
          : ready && !failed ? <EmptyChart collectionStart={collectionStart} /> : null}
      {failed && !reporter ? <Button variant="secondary" size="S" onClick={() => { chartFailure.current = false; primary.retry(); }}>{t('retry')}</Button> : null}
    </div>
  </section>;
}

/** The chart's loading shape: axis, grid and a soft line silhouette in the chart's own geometry, so the first frame already has the chart's form. */
export function ChartShapeSkeleton() {
  const wave = Array.from({ length: 13 }, (_, index) => `${index * 50},${110 - Math.round(Math.sin(index * 0.7) * 28 + index * 2)}`).join(' ');
  return <svg className={styles.shapeSkeleton} viewBox="0 0 600 218" preserveAspectRatio="none" aria-hidden="true">
    {[0.2, 0.4, 0.6, 0.8].map((fraction) => <line key={fraction} x1="0" x2="600" y1={218 * fraction} y2={218 * fraction} className={styles.shapeGrid} />)}
    <line x1="0" x2="0" y1="0" y2="218" className={styles.shapeAxis} />
    <line x1="0" x2="600" y1="217" y2="217" className={styles.shapeAxis} />
    <polyline points={wave} className={styles.shapeLine} />
  </svg>;
}

 
export function GainChartSkeleton() {
  const t = useTranslations('xAnalytics');
  return <section className={styles.gainSection} aria-hidden="true">
    <div className={styles.sectionHeader}>
      <div className={styles.gainHeading}>
        <h2>{t('gain')}</h2>
      </div>
      <div className={styles.actions}>
        <Skeleton className={styles.selectSkeleton} />
        <Button variant="ghost" size="S" tabIndex={-1} disabled><ChartSpline size={18} /></Button>
        <Button variant="ghost" size="S" tabIndex={-1} disabled><ChartNoAxesColumn size={18} /></Button>
      </div>
    </div>
    <div className={`${styles.panel} ${styles.gainBody}`}><ChartShapeSkeleton /></div>
  </section>;
}
