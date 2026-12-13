import type { PeriodCode } from './metric-map';

/** One day of the posting calendar: posts and replies on that day (null = not known yet). */
export type CalendarDay = { day: string; posts: number | null; replies: number | null };

/** One month of the all-time grid: the summed posts and replies of that month (null when no day of it is known). */
export type CalendarMonth = { key: string; year: string; month: number; posts: number | null; replies: number | null };

/**
 * What the streak shows for a Period (A3):
 * - `days`: the exact window as day cells, weeks as columns (Today: the current week of 7 days; 7d..180d: that window; All time
 *   while its history is at most ALL_TIME_DAY_GRID days);
 * - `months`: All time with a longer history, a year × month grid (rows are years, one cell per month).
 */
export type CalendarView = { mode: 'days'; days: CalendarDay[] } | { mode: 'months'; months: CalendarMonth[] };

/** Length of each Period in days; All time has no fixed length (null). The one source for chart grain, chip titles and skeletons. */
export const PERIOD_DAYS: Record<PeriodCode, number | null> = { today: 1, '7d': 7, '14d': 14, '30d': 30, '60d': 60, '90d': 90, '180d': 180, all: null };
 
export const ALL_TIME_DAY_GRID = 180;
/** An instant shifted by whole days (UTC arithmetic on the instant itself; the server resolves the window). */
export function shiftInstant(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}
/** The day `by` days from `day` (UTC date strings). */
const shiftDay = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);

/** The `length` days ending on `today`, every value unknown: a fixed-length Period's window (the server's range rule), as the skeleton draws it. */
export function periodWindow(length: number, today: string): CalendarDay[] {
  return Array.from({ length }, (_, index) => ({ day: shiftDay(today, index + 1 - length), posts: null, replies: null }));
}

/** Sunday-first week columns of a day window: the first day's weekday plus the day count, in whole weeks (at least one). */
export function weekColumns(days: readonly CalendarDay[]): number {
  const offset = days.length ? new Date(`${days[0]!.day}T00:00:00Z`).getUTCDay() : 0;
  return Math.max(1, Math.ceil((offset + days.length) / 7));
}

/**
 * The window rule. `calendar` is the overview's calendar for the selected period; `yearCalendar` (present on the Analytics
 * request) runs from the first day of the year to today. Today is the calendar week (Sunday to Saturday) containing today;
 * days after today have no data yet and are returned as empty entries (the streak marks them future).
 */
export function calendarView(period: PeriodCode, calendar: { days: readonly CalendarDay[] },
  yearCalendar?: { days: readonly CalendarDay[]; to: string }): CalendarView {
  if (period === 'all') {
    return calendar.days.length <= ALL_TIME_DAY_GRID ? { mode: 'days', days: [...calendar.days] } : { mode: 'months', months: monthsOf(calendar.days) };
  }
  if (period === 'today') {
    const source = yearCalendar?.days ?? calendar.days;
    const today = yearCalendar?.to ?? source.at(-1)?.day;
    if (!today) return { mode: 'days', days: [] };
    const start = shiftDay(today, -new Date(`${today}T00:00:00Z`).getUTCDay());
    const byDay = new Map(source.map((entry) => [entry.day, entry] as const));
    return { mode: 'days', days: Array.from({ length: 7 }, (_, index) => {
      const day = shiftDay(start, index);
      return byDay.get(day) ?? { day, posts: null, replies: null };
    }) };
  }
  return { mode: 'days', days: [...calendar.days] };
}

/** Sums the days of each calendar month. A month is null only when none of its days has a known value. */
export function monthsOf(days: readonly CalendarDay[]): CalendarMonth[] {
  const byKey = new Map<string, CalendarMonth>();
  for (const entry of days) {
    const key = entry.day.slice(0, 7);
    const existing = byKey.get(key) ?? { key, year: entry.day.slice(0, 4), month: Number(entry.day.slice(5, 7)), posts: null, replies: null };
    if (entry.posts !== null) existing.posts = (existing.posts ?? 0) + entry.posts;
    if (entry.replies !== null) existing.replies = (existing.replies ?? 0) + entry.replies;
    byKey.set(key, existing);
  }
  return [...byKey.values()];
}
