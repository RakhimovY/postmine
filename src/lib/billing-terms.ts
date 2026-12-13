


export const TERM_SLICE_COUNT = 12;

export interface TermSlice {
  index: number; // 1..12
  startsAt: Date;
  endsAt: Date;
}

/** Postgres `ts at time zone 'UTC' + make_interval(months => n)`: the day clamps to the target month's last day. */
export function addMonthsClamped(instant: Date, months: number): Date {
  const monthIndex = instant.getUTCMonth() + months;
  const year = instant.getUTCFullYear() + Math.floor(monthIndex / 12);
  const month = ((monthIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(
    year,
    month,
    Math.min(instant.getUTCDate(), lastDay),
    instant.getUTCHours(),
    instant.getUTCMinutes(),
    instant.getUTCSeconds(),
    instant.getUTCMilliseconds(),
  ));
}

/** The 12 slices of `[termStart, termEnd)`. Slice 12 ends at `termEnd`, never at `slice_start(12)`. */
export function termSlices(termStart: Date, termEnd: Date): TermSlice[] {
  return Array.from({ length: TERM_SLICE_COUNT }, (_, offset) => {
    const index = offset + 1;
    return {
      index,
      startsAt: addMonthsClamped(termStart, offset),
      endsAt: index === TERM_SLICE_COUNT ? termEnd : addMonthsClamped(termStart, index),
    };
  });
}
