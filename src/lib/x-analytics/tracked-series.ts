

export interface DayStart { day: string; start: number }

export interface DeltaPair {
  /** Later snapshot instant (epoch ms). */
  observedAt: number;
  /** Previous snapshot instant (epoch ms). */
  prevObservedAt: number;
  /** Counter change between the two snapshots; null when either side is unknown. */
  delta: number | null;
}

export interface DailyTrackedPoint { day: string; from?: string; value: number | null }

/**
 * `ordered` lists the metric days of the read (ascending, `start` = the day's first instant); `periodDays` are the days the
 * caller returns; `window` (rolling periods only) admits later snapshots inside [start, end) and ignores the rest.
 */
export function attributeDeltasToDays(input: {
  deltas: readonly DeltaPair[];
  ordered: readonly DayStart[];
  periodDays: readonly string[];
  window: { start: number; end: number } | null;
}): DailyTrackedPoint[] {
  const { ordered, window } = input;
  const inPeriod = new Set(input.periodDays);
  const daily = new Map<string, { value: number; unknown: boolean; since: number }>();
  for (const pair of input.deltas) {
    if (window && (pair.observedAt < window.start || pair.observedAt >= window.end)) continue;
    let index = -1;
    for (let i = 0; i < ordered.length - 1; i += 1) if (ordered[i]!.start <= pair.observedAt) index = i;
    if (index >= 1 && pair.observedAt === ordered[index]!.start) index -= 1;
    const day = index >= 0 ? ordered[index]!.day : null;
    if (day === null || !inPeriod.has(day)) continue;
    const existing = daily.get(day);
    daily.set(day, {
      value: (existing?.value ?? 0) + (pair.delta ?? 0),
      unknown: (existing?.unknown ?? false) || pair.delta === null,
      since: Math.min(existing?.since ?? pair.prevObservedAt, pair.prevObservedAt),
    });
  }
  return input.periodDays.map((day) => {
    const bucket = daily.get(day);
    return bucket
      ? { day, from: new Date(bucket.since).toISOString(), value: bucket.unknown ? null : bucket.value }
      : { day, value: null };
  });
}
