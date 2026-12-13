'use client';

import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Smile } from 'lucide-react';
import { Hint } from '@/components/ui/tooltip';
import { HeatCell } from '@/components/ui/heat-cell';
import { ALL_TIME_DAY_GRID, calendarView, PERIOD_DAYS, periodWindow, weekColumns, type CalendarDay, type CalendarMonth } from './calendar-window';
import type { SeriesPoint } from './analytics-metric-models';
import type { OverviewData } from './contracts';
import type { PeriodCode } from './metric-map';
import styles from './x-analytics.module.css';
import cal from './posting-calendar.module.css';

/** Weekday rows that carry a label on the left: Mon, Wed, Fri (founder, A3d). Row 0 is Sunday. */
const LABELLED_ROWS = new Set([1, 3, 5]);
/** The month calendar's columns, Monday first (weekday index, 0 = Sunday). */
const MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0];
/** Shape by window length (A3e): up to 14 days the day strip, 15 to 31 days a month calendar, longer windows squares. */
export function streakShape(length: number): 'strip' | 'month' | 'squares' {
  return length <= 14 ? 'strip' : length <= 31 ? 'month' : 'squares';
}
/** The All-time month cell fills its slot: the column width and the year row's height (tokens for HeatCell). */
const MONTH_CELL = { '--heat-w': '100%', '--heat-h': '100%' } as CSSProperties;
 
const FILL_CELL = { '--heat-w': 'min(100%, calc(5 * var(--cell)))', '--heat-h': 'var(--cell)' } as CSSProperties;
/** The day strip's square cell (up to 14 days). */
const STRIP_CELL = { '--heat-w': 'var(--cell)', '--heat-h': 'var(--cell)' } as CSSProperties;
/** The month calendar's cell fills its slot (15 to 31 days). */
const DAY_BOX_CELL = { '--heat-w': '100%', '--heat-h': '100%' } as CSSProperties;

/** A3, All time with a history longer than ALL_TIME_DAY_GRID days: years are rows, the twelve columns are months, one cell per
 *  month; the rows fill the body. Months after the current month stay empty. */
function CalendarMonths({ months, current, loading }: { months: readonly CalendarMonth[]; current: string; loading: boolean }) {
  const t = useTranslations('xAnalytics');
  const max = Math.max(1, ...months.map((month) => (month.posts ?? 0) + (month.replies ?? 0)));
  const years = [...new Set(months.map((month) => month.year))];
  const names = Array.from({ length: 12 }, (_, index) => new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2000, index, 1))));
  return <div className={cal.monthsGrid} style={{ '--years': years.length } as CSSProperties}>
    <div className={cal.monthRow} aria-hidden><span />{names.map((name) => <span key={name} className={cal.monthName}>{name}</span>)}</div>
    <div className={cal.yearRows}>{years.map((year) => <div key={year} className={cal.monthRow}>
      <span className={cal.monthName}>{year}</span>
      {Array.from({ length: 12 }, (_, index) => {
        const month = months.find((entry) => entry.year === year && entry.month === index + 1);
        if (!month) return <HeatCell key={index} state="padding" style={MONTH_CELL} />;
        if (loading) return <HeatCell key={month.key} state="loading" style={MONTH_CELL} />;
        const future = month.key > current;
        const value = future || month.posts === null || month.replies === null ? null : month.posts + month.replies;
        const label = `${month.key}: ${value === null ? t('gap') : value}`;
        return <HeatCell key={month.key} as="span" role="img" style={MONTH_CELL}
          state={future ? 'future' : value === null ? 'gap' : value === 0 ? 'zero' : 'data'}
          strength={value !== null && value > 0 ? .3 + .7 * value / max : undefined} aria-label={label} title={label} />;
      })}
    </div>)}</div>
  </div>;
}



export function PostingCalendar({ calendar, year, period, onDay, scrollRef, loading = false, daily }: {
  calendar: OverviewData['calendar']; year?: OverviewData['yearCalendar']; period: PeriodCode; onDay: (day: string) => void; loading?: boolean;
  scrollRef?: RefObject<{ yearEnd: string | undefined; left: number | null }>;
  /** Views and engagements per day already loaded for the Period (tooltip detail only; no read of its own). */
  daily?: { views: readonly SeriesPoint[] | null; engagements: readonly SeriesPoint[] | null };
}) {
  const t = useTranslations('xAnalytics');
  const format = useFormatter();
  const view = calendarView(period, calendar, year);
  const days = view.mode === 'days' ? view.days : [];
  const shape = period === 'all' ? 'squares' : streakShape(days.length);
  const today = year?.to ?? null;
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (scrollRef && scrollRef.current.yearEnd !== year?.to) {
      scrollRef.current.yearEnd = year?.to; scrollRef.current.left = null;
    }
    const previousLeft = scrollRef?.current.left;
    let pending = true;
    const cancel = () => { pending = false; observer?.disconnect(); };
    const remember = () => { if (scrollRef) scrollRef.current.left = element.scrollLeft; };
    const onInput = () => { cancel(); remember(); };
    const measure = () => {
      // The first effect may precede the final responsive/visible layout. Wait for actual
      // overflow, not a zero-width or desktop-wide intermediate frame; never re-snap later.
      if (!pending || element.clientWidth === 0 || element.scrollWidth <= element.clientWidth) return;
      cancel();
      const target = Math.min(element.scrollWidth - element.clientWidth, previousLeft ?? element.scrollWidth - element.clientWidth);
      if (element.scrollLeft !== target) element.scrollLeft = target;
      remember();
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    const layout = element.firstElementChild;
    if (layout) observer?.observe(layout);
    element.addEventListener('pointerdown', onInput, { passive: true });
    element.addEventListener('wheel', onInput, { passive: true });
    element.addEventListener('keydown', onInput);
    element.addEventListener('scroll', onInput, { passive: true });
    measure();
    return () => {
      cancel();
      element.removeEventListener('pointerdown', onInput);
      element.removeEventListener('wheel', onInput);
      element.removeEventListener('keydown', onInput);
      element.removeEventListener('scroll', onInput);
    };
  }, [year?.to, scrollRef]);
  const streakTitle = calendar.streak.atLeast ? t('streakAtLeast', { count: calendar.streak.days }) : t('streak', { count: calendar.streak.days });
  const header = <div className={styles.sectionHeader}>
    <h2><Smile size={20} aria-hidden />{loading ? <span className={`${styles.titleSkeleton} skel pm-skeleton`} aria-hidden="true" /> : streakTitle}</h2>
  </div>;
  const legend = <div className={styles.legend}><span>{t('streakLess')}</span>
    {[0, 1, 2, 3, 4].map((level) => <i key={level} className={cal.swatch} data-level={level} aria-hidden />)}
    <span>{t('streakMore')}</span>
  </div>;
  // All time keeps one body height on a phone whatever its shape, so the skeleton's day grid and the loaded months share a box.
  const reserved = period === 'all' ? cal.reserved : '';
  if (view.mode === 'months') return <section className={`${styles.panel} ${styles.calendarPanel}`} data-streak-mode="months" aria-hidden={loading || undefined}>
    {header}
    <div className={`${cal.yearBody} ${reserved}`}>
      <CalendarMonths months={view.months} current={(today ?? '9999-12').slice(0, 7)} loading={loading} />
    </div>
    {legend}
  </section>;

  let maximum: number | null = null;
  for (const day of days) {
    if (day.posts === null || day.replies === null) continue;
    const count = day.posts + day.replies;
    maximum = maximum === null ? count : Math.max(maximum, count);
  }
  const max = Math.max(1, maximum ?? 0);
  const offset = days.length ? new Date(`${days[0]!.day}T00:00:00Z`).getUTCDay() : 0;
  const weeks = weekColumns(days);
  // 60 to 180 days: the fewest week columns the window can take (it starts on a Sunday); phones reserve that grid's height.
  const fixedLength = shape === 'squares' && period !== 'all' ? PERIOD_DAYS[period] : null;
  // Monday-first offset for the month calendar.
  const mondayOffset = (offset + 6) % 7;
  const rows = Math.max(1, Math.ceil((mondayOffset + days.length) / 7));
  // Today: the ring marks today's cell inside the current week.
  const todayAt = period === 'today' && today ? days.findIndex((entry) => entry.day === today) : -1;
  const months = days.filter((entry, index) => index === 0 || entry.day.slice(8) === '01').map((entry) => ({
    day: entry.day, week: Math.floor((offset + days.findIndex((day) => day.day === entry.day)) / 7),
    label: new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' }).format(new Date(`${entry.day}T00:00:00Z`)),
  })).reduce((kept, month) => kept.length === 0 || month.week - kept[kept.length - 1]!.week >= 3 ? [...kept, month] : kept, [] as { day: string; week: number; label: string }[]);
  const views = new Map((daily?.views ?? []).map((point) => [point.day ?? '', point.value] as const));
  const engagements = new Map((daily?.engagements ?? []).map((point) => [point.day ?? '', point.value] as const));
  const dateLabel = (day: string) => format.dateTime(new Date(`${day}T00:00:00Z`), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  // Tooltip: the date and what the page has for that day (posts, replies, and views/engagements already loaded for the Period).
  const tip = (day: CalendarDay, future: boolean) => {
    const date = dateLabel(day.day);
    if (future) return date;
    if (day.posts === null || day.replies === null) return `${date}: ${t('gap')}`;
    const parts = [t('streakTipPosts', { count: day.posts }), t('streakTipReplies', { count: day.replies })];
    const viewed = views.get(day.day);
    if (viewed !== undefined && viewed !== null) parts.push(t('streakTipViews', { count: viewed }));
    const engaged = engagements.get(day.day);
    if (engaged !== undefined && engaged !== null) parts.push(t('streakTipEngagements', { count: engaged }));
    return `${date} · ${parts.join(' · ')}`;
  };
  const cell = (day: CalendarDay | undefined, index: number, numbered: boolean) => {
    // The month shape and the fill grid fill their slot; the strip uses the panel's --cell square.
    const size = numbered ? DAY_BOX_CELL : shape === 'squares' ? FILL_CELL : STRIP_CELL;
    if (!day) return <HeatCell key={`padding-${index}`} state="padding" month={numbered} reveal={!loading} index={index} style={size} />;
    if (loading) return <HeatCell key={`loading-${day.day}`} state="loading" month={numbered} style={size} />;
    const future = today !== null && day.day > today;
    const value = day.posts === null || day.replies === null ? null : day.posts + day.replies;
    const label = `${day.day}: ${value === null ? t('gap') : value}`;
    const number = numbered ? <span className={cal.dayNumber}>{Number(day.day.slice(8))}</span> : null;
    const state = future ? 'future' : value === null ? 'gap' : value === 0 ? 'zero' : 'data';
    return <Hint key={day.day} label={tip(day, future)}>
      <HeatCell state={state} month={numbered} reveal={!loading} index={index} style={size} aria-label={label}
        strength={value !== null && value > 0 ? .3 + .7 * value / max : undefined}
        aria-disabled={future || value === null || undefined} onClick={future ? undefined : () => { if (value !== null) onDay(day.day); }}>{number}</HeatCell>
    </Hint>;
  };
  // D-c: the fill grid's skeleton shows its labels; the strip's and the month calendar's stay hidden while loading.
  const hiddenLabels = loading && shape === 'strip' ? cal.placeholder : '';
  const body = shape === 'month'
    ? <div key={period} className={cal.month} style={{ '--rows': rows } as CSSProperties}>
      {MONDAY_FIRST.map((weekday) => <span key={weekday} className={`${cal.monthHead} ${loading ? cal.placeholder : ''}`}>{t(`weekdays.${weekday}`)}</span>)}
      {Array.from({ length: rows * 7 }, (_, index) => cell(days[index - mondayOffset], index, true))}
    </div>
    : <div className={`${cal.layout} ${shape === 'squares' ? cal.fill : ''} ${fixedLength ? cal.fixedRange : ''}`}
      style={{ '--weeks': weeks, ...(fixedLength ? { '--weeks-min': Math.ceil(fixedLength / 7) } : {}) } as CSSProperties}>
      <div className={`${cal.months} ${hiddenLabels}`}>{months.map((month) => <span key={month.day} style={{ gridColumn: month.week + 1 }}>{month.label}</span>)}</div>
      <div className={`${cal.weekdays} ${hiddenLabels}`}>{Array.from({ length: 7 }, (_, weekday) => <span key={weekday}>{LABELLED_ROWS.has(weekday) ? t(`weekdays.${weekday}`) : ''}</span>)}</div>
      <div key={period} className={cal.calendar}>
        {Array.from({ length: weeks * 7 }, (_, index) => cell(days[index - offset], index, false))}
        {todayAt >= 0 ? <span className={cal.todayRing} aria-hidden style={{ '--ring-col': Math.floor((offset + todayAt) / 7) + 1, '--ring-row': (offset + todayAt) % 7 + 1 } as CSSProperties} /> : null}
      </div>
    </div>;
  return <section className={`${styles.panel} ${styles.calendarPanel}`} data-streak-mode="days" data-streak-shape={shape} aria-hidden={loading || undefined}>
    {header}
    <div ref={scroller} className={`${cal.scroll} ${reserved}`} tabIndex={0} role="region" aria-label={streakTitle}>
      {body}
    </div>
    {legend}
  </section>;
}



export function PostingCalendarSkeleton({ period }: { period: PeriodCode }) {
  const end = new Date().toISOString().slice(0, 10);
  const length = PERIOD_DAYS[period] ?? ALL_TIME_DAY_GRID;
  const days = periodWindow(Math.max(length, 14), end);
  return <PostingCalendar loading period={period} onDay={() => {}}
    calendar={{ days: days.slice(-length), streak: { days: 0, endsOn: null, atLeast: false } } as never}
    year={{ from: days[0]!.day, to: end, days: days.slice(-14) } as never} />;
}
