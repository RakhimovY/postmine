/**
 * Deterministic, IO-free proposal selection for one account's automatic schedule.
 * Callers provide the clock, already-authorized occupancy, and entropy seed.
 */

export type SlotPlannerInput = {
  nowUtc: string;
  localDates: string[];
  windowStart: string;
  windowEnd: string;
  gapMinutes: number;
  timezone: string;
  authorizedBookedInstants: string[];
  randomSeed: number;
};

export type SlotPlannerResult = { instantUtc: string } | { code: 'NO_FIT' };

export type LocalDate = { year: number; month: number; day: number };
type LocalTime = { hour: number; minute: number };
type ClosedInterval = { start: number; end: number };

const MINIMUM_AUTO_GAP_MINUTES = 30;
const MILLISECONDS_PER_SECOND = 1_000;
const MILLISECONDS_PER_MINUTE = 60 * MILLISECONDS_PER_SECOND;



export function planSlot(input: SlotPlannerInput): SlotPlannerResult {
  const nowMs = Date.parse(input.nowUtc);
  const localDate = parseLocalDate(input.localDates);
  const startTime = parseLocalTime(input.windowStart);
  const endTime = parseLocalTime(input.windowEnd);

  if (
    !Number.isFinite(nowMs) ||
    !localDate ||
    !startTime ||
    !endTime ||
    !Number.isFinite(input.randomSeed) ||
    !Number.isInteger(input.gapMinutes) ||
    input.gapMinutes < MINIMUM_AUTO_GAP_MINUTES ||
    !isValidTimeZone(input.timezone) ||
    // A date already behind the user's local day has no honest future slot.
    compareLocalDates(localDate, localDateParts(input.timezone, nowMs)) < 0
  ) {
    return noFit();
  }

  // The accepted wire contract makes this the next local midnight. Treating any
  // other end as a valid window could select tomorrow or a second local date.
  if (endTime.hour !== 0 || endTime.minute !== 0) return noFit();

  const startMs = startTime.hour === 0 && startTime.minute === 0
    ? firstInstantOfLocalDate(input.timezone, localDate)
    : localDateTimeToUtcMs(input.timezone, localDate, startTime);
  const endMs = firstInstantOfLocalDate(input.timezone, addOneDay(localDate));
  if (startMs === null || endMs === null || startMs >= endMs) return noFit();

  const firstFutureSecond = Math.floor(nowMs / MILLISECONDS_PER_SECOND) * MILLISECONDS_PER_SECOND + MILLISECONDS_PER_SECOND;
  const firstWindowSecond = Math.ceil(startMs / MILLISECONDS_PER_SECOND) * MILLISECONDS_PER_SECOND;
  const lastWindowSecond = Math.ceil(endMs / MILLISECONDS_PER_SECOND) * MILLISECONDS_PER_SECOND - MILLISECONDS_PER_SECOND;
  const firstCandidate = Math.max(firstFutureSecond, firstWindowSecond);
  if (firstCandidate > lastWindowSecond) return noFit();

  const gapMs = input.gapMinutes * MILLISECONDS_PER_MINUTE;
  const blocked = blockedSeconds(input.authorizedBookedInstants, gapMs);
  if (!blocked) return noFit();

  const freeIntervals = subtractBlockedSeconds(firstCandidate, lastWindowSecond, blocked);
  const selected = selectSeededSecond(freeIntervals, input.randomSeed);
  return selected === null ? noFit() : { instantUtc: new Date(selected).toISOString() };
}

function noFit(): SlotPlannerResult {
  return { code: 'NO_FIT' };
}

function parseLocalDate(localDates: string[]): LocalDate | null {
  if (localDates.length !== 1) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDates[0]);
  if (!match) return null;

  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  const check = new Date(Date.UTC(date.year, date.month - 1, date.day));
  return check.getUTCFullYear() === date.year && check.getUTCMonth() === date.month - 1 && check.getUTCDate() === date.day
    ? date
    : null;
}

function parseLocalTime(value: string): LocalTime | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const time = { hour: Number(match[1]), minute: Number(match[2]) };
  return time.hour < 24 && time.minute < 60 ? time : null;
}

export function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the lower UTC bound of a local date. A midnight DST jump may mean 00:00
 * never occurs; the first instant that belongs to the date is still its boundary.
 */
export function firstInstantOfLocalDate(timezone: string, date: LocalDate): number | null {
  const approximateUtcMs = Date.UTC(date.year, date.month - 1, date.day);
  let before = approximateUtcMs - 48 * 60 * MILLISECONDS_PER_MINUTE;
  let after = approximateUtcMs + 48 * 60 * MILLISECONDS_PER_MINUTE;

  if (compareLocalDates(localDateParts(timezone, before), date) >= 0 || compareLocalDates(localDateParts(timezone, after), date) < 0) {
    return null;
  }

  while (after - before > 1) {
    const candidate = before + Math.floor((after - before) / 2);
    if (compareLocalDates(localDateParts(timezone, candidate), date) < 0) {
      before = candidate;
    } else {
      after = candidate;
    }
  }

  return compareLocalDates(localDateParts(timezone, after), date) === 0 ? after : null;
}

function compareLocalDates(left: LocalDate, right: LocalDate): number {
  if (left.year !== right.year) return left.year - right.year;
  if (left.month !== right.month) return left.month - right.month;
  return left.day - right.day;
}

function localDateTimeToUtcMs(timezone: string, date: LocalDate, time: LocalTime): number | null {
  const naiveUtcMs = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute);
  let candidate = naiveUtcMs;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    candidate = naiveUtcMs - timezoneOffsetMs(timezone, candidate);
  }

  const resolved = localDateTimeParts(timezone, candidate);
  return resolved.year === date.year &&
    resolved.month === date.month &&
    resolved.day === date.day &&
    resolved.hour === time.hour &&
    resolved.minute === time.minute
    ? candidate
    : null;
}

function timezoneOffsetMs(timezone: string, utcMs: number): number {
  const parts = localDateTimeParts(timezone, utcMs);
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return localAsUtc - utcMs;
}

export function localDateParts(timezone: string, utcMs: number): LocalDate {
  const { year, month, day } = localDateTimeParts(timezone, utcMs);
  return { year, month, day };
}

function localDateTimeParts(timezone: string, utcMs: number): LocalDate & LocalTime & { second: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);

  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour') % 24,
    minute: value('minute'),
    second: value('second'),
  };
}

function addOneDay(date: LocalDate): LocalDate {
  const next = new Date(Date.UTC(date.year, date.month - 1, date.day + 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function blockedSeconds(bookedInstants: string[], gapMs: number): ClosedInterval[] | null {
  const blocked: ClosedInterval[] = [];

  for (const instant of bookedInstants) {
    const bookedMs = Date.parse(instant);
    if (!Number.isFinite(bookedMs)) return null;

    // Exact gap boundaries remain valid; exclude only discrete seconds strictly inside.
    const start = (Math.floor((bookedMs - gapMs) / MILLISECONDS_PER_SECOND) + 1) * MILLISECONDS_PER_SECOND;
    const end = (Math.ceil((bookedMs + gapMs) / MILLISECONDS_PER_SECOND) - 1) * MILLISECONDS_PER_SECOND;
    if (start <= end) blocked.push({ start, end });
  }

  return blocked.sort((left, right) => left.start - right.start);
}

function subtractBlockedSeconds(first: number, last: number, blocked: ClosedInterval[]): ClosedInterval[] {
  const free: ClosedInterval[] = [];
  let cursor = first;

  for (const interval of blocked) {
    if (interval.end < cursor) continue;
    if (interval.start > last) break;
    if (interval.start > cursor) free.push({ start: cursor, end: Math.min(last, interval.start - MILLISECONDS_PER_SECOND) });
    cursor = Math.max(cursor, interval.end + MILLISECONDS_PER_SECOND);
    if (cursor > last) return free;
  }

  if (cursor <= last) free.push({ start: cursor, end: last });
  return free;
}

function selectSeededSecond(intervals: ClosedInterval[], seed: number): number | null {
  const totalSeconds = intervals.reduce((total, interval) => total + (interval.end - interval.start) / MILLISECONDS_PER_SECOND + 1, 0);
  if (!Number.isSafeInteger(totalSeconds) || totalSeconds < 1) return null;

  let target = Math.floor(seededUnit(seed) * totalSeconds);
  for (const interval of intervals) {
    const seconds = (interval.end - interval.start) / MILLISECONDS_PER_SECOND + 1;
    if (target < seconds) return interval.start + target * MILLISECONDS_PER_SECOND;
    target -= seconds;
  }

  return null;
}

function seededUnit(seed: number): number {
  const float = new Float64Array([seed, Number.NaN]);
  const bits = new DataView(float.buffer);
  let high = bits.getUint32(0, true) ^ bits.getUint32(8, true);
  let low = bits.getUint32(4, true) ^ bits.getUint32(12, true);

  const left13High = ((high << 13) | (low >>> 19)) >>> 0;
  const left13Low = (low << 13) >>> 0;
  high = (high ^ left13High) >>> 0;
  low = (low ^ left13Low) >>> 0;

  const right7High = high >>> 7;
  const right7Low = ((low >>> 7) | (high << 25)) >>> 0;
  high = (high ^ right7High) >>> 0;
  low = (low ^ right7Low) >>> 0;

  const left17High = ((high << 17) | (low >>> 15)) >>> 0;
  const left17Low = (low << 17) >>> 0;
  high = (high ^ left17High) >>> 0;
  low = (low ^ left17Low) >>> 0;

  return (high * 2_097_152 + (low >>> 11)) / 9_007_199_254_740_992;
}
