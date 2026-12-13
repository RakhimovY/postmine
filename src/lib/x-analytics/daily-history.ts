import type { SeriesPoint } from './aggregates';

/** Per metric and day, independent of tracked collection coverage. */
export function dailySource(csv: number | null | undefined, tracked: number | null | undefined) {
  return csv != null ? 'csv' : tracked != null ? 'tracked' : null;
}

/**
 * The one Daily history (founder rule A): for each day, the export's account totals when the export covers that day (it has
 * a known value for it); otherwise the tracked-post value. A day never counts from both sources, and days outside the export
 * come from the tracked data. Pure: no I/O, so the rule is tested on its own.
 */
export function mergeDailyHistory(exported: readonly SeriesPoint[], tracked: readonly SeriesPoint[]): SeriesPoint[] {
  const covered = new Map(exported.filter((point) => point.value !== null).map((point) => [point.day, point] as const));
  const otherwise = new Map(tracked.map((point) => [point.day, point] as const));
  const days = [...new Set([...exported.map((point) => point.day), ...tracked.map((point) => point.day)])].sort();
  return days.map((day) => {
    const csv = covered.get(day);
    const post = otherwise.get(day);
    return { ...(csv ?? post ?? { day, value: null }), source: dailySource(csv?.value, post?.value) };
  });
}

