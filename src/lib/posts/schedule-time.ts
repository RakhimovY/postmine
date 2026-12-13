


import type { DstCandidate } from '@/lib/posts/schedule-wire';

export type WallClockInput = {
  /** `YYYY-MM-DD` in `timeZone`. */
  localDate: string;
  /** `HH:mm` in `timeZone`. */
  localTime: string;
  /** IANA zone id, e.g. `America/New_York`. */
  timeZone: string;
  /** Signed minutes (local minus UTC) chosen by the user for an ambiguous time. */
  selectedOffsetMinutes?: number;
};

export type WallClockResolution =
  | { outcome: 'resolved'; instantUtc: string; offsetMinutes: number }
  | { outcome: 'invalid' }
  | { outcome: 'ambiguous'; candidates: DstCandidate[] };

const MINUTE_MS = 60_000;

const partsFormatterCache = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = partsFormatterCache.get(timeZone);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    // An unknown/invalid IANA id: the caller maps this to INVALID_TIME.
    return null;
  }
  partsFormatterCache.set(timeZone, formatter);
  return formatter;
}

type WallParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

/** The wall-clock fields an instant shows in `timeZone`. */
function wallPartsOf(instantMs: number, timeZone: string): WallParts | null {
  const formatter = partsFormatter(timeZone);
  if (!formatter) return null;
  const parts = formatter.formatToParts(new Date(instantMs));
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const value = parts.find((part) => part.type === type)?.value ?? '';
    return Number.parseInt(value, 10);
  };
  const wall = {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  };
  return Object.values(wall).some((value) => Number.isNaN(value)) ? null : wall;
}

/**
 * The signed offset (local minus UTC, in minutes) that `timeZone` is on AT `instantMs`.
 * New York returns -240 in EDT and -300 in EST. `null` for an unknown zone.
 */
export function zoneOffsetMinutes(instantMs: number, timeZone: string): number | null {
  const wall = wallPartsOf(instantMs, timeZone);
  if (!wall) return null;
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  // Milliseconds are not part of the projection; the instant carries them, the wall clock does not.
  return Math.round((asUtc - (instantMs - (instantMs % 1_000))) / MINUTE_MS);
}

/** The `YYYY-MM-DD` local date of an instant in `timeZone`. */
export function localDateOf(instantMs: number, timeZone: string): string | null {
  const wall = wallPartsOf(instantMs, timeZone);
  if (!wall) return null;
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}`;
}



export function localWallTime(instantMs: number, timeZone: string): string {
  const wall = wallPartsOf(instantMs, timeZone);
  if (!wall) throw new Error(`unknown time zone: ${timeZone}`);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(wall.hour)}:${pad(wall.minute)}`;
}

function parseWallInput(input: WallClockInput): { asUtc: number } | null {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.localDate);
  const time = /^(\d{2}):(\d{2})$/.exec(input.localTime);
  if (!date || !time) return null;
  const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
  const [hour, minute] = [Number(time[1]), Number(time[2])];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Reject a non-calendar date (2026-02-30) instead of letting Date.UTC roll it over.
  const rolled = new Date(asUtc);
  if (rolled.getUTCFullYear() !== year || rolled.getUTCMonth() !== month - 1 || rolled.getUTCDate() !== day) {
    return null;
  }
  return { asUtc };
}

/**
 * Every UTC instant whose wall clock in `timeZone` is exactly the requested local
 * date+time: 0 (nonexistent), 1 (normal) or 2 (ambiguous) candidates, ordered by
 * instant. Each candidate's `offsetMinutes` is the offset actually in force there.
 */
export function wallClockCandidates(input: Omit<WallClockInput, 'selectedOffsetMinutes'>): DstCandidate[] {
  const parsed = parseWallInput({ ...input });
  if (!parsed) return [];
  const { asUtc } = parsed;
  const seenInstants = new Set<number>();
  const candidates: DstCandidate[] = [];
  // Probe the offsets in force a day either side of the naive instant: that spans any
  // single transition, so BOTH offsets of an ambiguous local time are considered (a
  // one-sided probe would silently drop the second, later candidate).
  const DAY_MS = 24 * 60 * MINUTE_MS;
  for (const probe of [asUtc - DAY_MS, asUtc, asUtc + DAY_MS]) {
    const offsetAtProbe = zoneOffsetMinutes(probe, input.timeZone);
    if (offsetAtProbe === null) return [];
    const instant = asUtc - offsetAtProbe * MINUTE_MS;
    if (seenInstants.has(instant)) continue;
    seenInstants.add(instant);
    // Accept only when the instant really shows the requested wall clock: this is what
    // makes a spring-forward gap resolve to zero candidates instead of a shifted time,
    // and what rejects an offset that is not actually in force at that instant.
    const wall = wallPartsOf(instant, input.timeZone);
    if (!wall) return [];
    const shows = wall.year === Number(input.localDate.slice(0, 4))
      && wall.month === Number(input.localDate.slice(5, 7))
      && wall.day === Number(input.localDate.slice(8, 10))
      && wall.hour === Number(input.localTime.slice(0, 2))
      && wall.minute === Number(input.localTime.slice(3, 5));
    if (shows) candidates.push({ offsetMinutes: offsetAtProbe, instantUtc: new Date(instant).toISOString() });
  }
  return candidates.sort((a, b) => Date.parse(a.instantUtc) - Date.parse(b.instantUtc));
}

 
export function resolveWallClock(input: WallClockInput): WallClockResolution {
  const candidates = wallClockCandidates(input);
  if (candidates.length === 0) return { outcome: 'invalid' };
  if (input.selectedOffsetMinutes !== undefined) {
    const chosen = candidates.find((candidate) => candidate.offsetMinutes === input.selectedOffsetMinutes);
    // A foreign offset is rejected even when the local time is unique.
    if (!chosen) return { outcome: 'invalid' };
    return { outcome: 'resolved', instantUtc: chosen.instantUtc, offsetMinutes: chosen.offsetMinutes };
  }
  if (candidates.length > 1) return { outcome: 'ambiguous', candidates };
  return { outcome: 'resolved', instantUtc: candidates[0].instantUtc, offsetMinutes: candidates[0].offsetMinutes };
}

/**
 * The FIRST UTC instant that belongs to `localDate` in `timeZone`.
 *
 * Not the same as "the instant whose wall clock is 00:00": a zone that jumps at midnight
 * has no 00:00 at all (Santiago goes from 2026-09-05 23:59:59 straight to
 * 2026-09-06 01:00:00), and a zone that falls back has two. Both plausible offsets are
 * probed and the EARLIEST instant that actually reads as `localDate` wins, so the day
 * boundary is the transition moment itself rather than the next day's midnight.
 */
export function firstInstantOfLocalDate(localDate: string, timeZone: string): string | null {
  const parsed = parseWallInput({ localDate, localTime: '00:00', timeZone });
  if (!parsed) return null;
  const { asUtc } = parsed;
  const HOUR_MS = 60 * 60_000;
  const instants: number[] = [];
  // IANA offsets span -12:00..+14:00 and a transition can sit a whole day away from the
  // naive instant (Samoa 2011 skipped a calendar day). Probing +/-26 hours as well as
  // +/-12 keeps both sides of any real transition in view for extreme-offset zones.
  for (const probe of [asUtc - 26 * HOUR_MS, asUtc - 12 * HOUR_MS, asUtc, asUtc + 12 * HOUR_MS, asUtc + 26 * HOUR_MS]) {
    const offset = zoneOffsetMinutes(probe, timeZone);
    if (offset === null) return null;
    const instant = asUtc - offset * MINUTE_MS;
    if (localDateOf(instant, timeZone) === localDate) instants.push(instant);
  }
  if (instants.length === 0) return null;
  return new Date(Math.min(...instants)).toISOString();
}

/**
 * The instants one LOCAL calendar date spans in `timeZone`: its own first instant, and the
 * first instant of the next date that actually EXISTS.
 *
 * A calendar date can be skipped ENTIRELY (Samoa jumped from 2011-12-29 to 2011-12-31, so
 * 12-30 has no instants at all). "This day ends when the next one starts" then means the
 * first instant of the next existing date, so the window is closed rather than refused - a
 * refusal would make auto scheduling impossible for that whole local day. Returns null for
 * an unknown zone or a date that has no instants of its own.
 */
export function localDayWindow(localDate: string, timeZone: string): { windowStart: string; windowEnd: string } | null {
  const windowStart = firstInstantOfLocalDate(localDate, timeZone);
  if (!windowStart) return null;
  const [year, month, day] = localDate.split('-').map(Number);
  // A skipped date is a single missing day in practice; three probes cover it with room.
  for (let addDays = 1; addDays <= 3; addDays += 1) {
    const next = new Date(Date.UTC(year, month - 1, day + addDays));
    const nextDate = `${String(next.getUTCFullYear()).padStart(4, '0')}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
    const windowEnd = firstInstantOfLocalDate(nextDate, timeZone);
    if (windowEnd) return { windowStart, windowEnd };
  }
  return null;
}

/**
 * The auto window (G-S3): from `now` until the start of the NEXT local day in `timeZone`,
 * computed from the local calendar date - never `now + 24h`, and never the day after next
 * when the next day begins with a DST gap. Returns null for an unknown zone or a local day
 * that has already ended.
 */
export function autoWindow(nowMs: number, timeZone: string): { localDate: string; windowStart: string; windowEnd: string } | null {
  const localDate = localDateOf(nowMs, timeZone);
  if (!localDate) return null;
  const window = localDayWindow(localDate, timeZone);
  if (!window || Date.parse(window.windowEnd) <= nowMs) return null;
  return { localDate, windowStart: new Date(nowMs).toISOString(), windowEnd: window.windowEnd };
}



export function autoSearchLocalDates(nowMs: number, timeZone: string, days: number): string[] | null {
  const today = localDateOf(nowMs, timeZone);
  if (!today || days < 1) return null;
  const [year, month, day] = today.split('-').map(Number);
  const dates: string[] = [];
  for (let addDays = 0; addDays < days; addDays += 1) {
    const walked = new Date(Date.UTC(year, month - 1, day + addDays));
    const candidate = `${String(walked.getUTCFullYear()).padStart(4, '0')}-${String(walked.getUTCMonth() + 1).padStart(2, '0')}-${String(walked.getUTCDate()).padStart(2, '0')}`;
    if (firstInstantOfLocalDate(candidate, timeZone)) dates.push(candidate);
  }
  return dates;
}
