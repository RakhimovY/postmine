


import { autoWindow } from '@/lib/posts/schedule-time';

/** Spec §5: the batch minimum. Dense batches may land on exactly this gap, never below it. */
export const BATCH_MIN_GAP_SECONDS = 900;

const MS_PER_SECOND = 1_000;

/**
 * A half-open UTC range `[fromUtc, toUtc)`. `toUtc` is the first instant of the NEXT local
 * day, so a remaining-today window is never inverted and never includes tomorrow.
 */
export type UtcWindow = { fromUtc: string; toUtc: string };

export type BatchWindowAllocationInput = {
  /** The caller's clock. Every produced instant is strictly after it. */
  nowMs: number;
  /** IANA zone of the user. "Today" is that zone's calendar date, never a fixed demo date. */
  timeZone: string;
  /** How many automatic instants are needed. `0` is a valid, empty allocation. */
  count: number;
   
  bookedInstants: string[];
  /** Entropy source in `[0, 1)`; injected so tests are deterministic. */
  random: () => number;
  /** Defaults to {@link BATCH_MIN_GAP_SECONDS}. A caller may widen the gap, never lower it. */
  minGapSeconds?: number;
  /**
   * Inclusive clamps INSIDE the remaining day, used by the segmented reroll in
   * `batch-plan.ts`: a retained manual row bounds the automatic rows on either side of it, so
   * an earlier ordinal can never receive a later instant. Omitted means "the whole remaining
   * day"; the reported `remainingWindow` always describes that whole day, not the clamp.
   */
  notBeforeMs?: number;
  notAfterMs?: number;
};

export type BatchWindowAllocation =
  | { ok: true; instants: string[]; remainingWindow: UtcWindow }
  /** `fits` is the MAXIMUM this window can hold under the same policy: 0..count-1. */
  | { ok: false; remainingWindow: UtcWindow; needed: number; fits: number };

/**
 * A caller contract violation, never a product answer: an unsupported zone, a non-integer
 * count, a gap below the batch minimum, or unparseable occupancy. Returning `no_fit` for
 * these would tell the user "today is full" when the real cause is a broken input, which
 * spec §5 forbids ("no ... claiming an overflowing plan is valid").
 */
export class BatchPlanInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BatchPlanInputError';
  }
}

/** Closed interval of whole seconds, both bounds inclusive and ms-aligned to a second. */
type Interval = { start: number; end: number };



export function remainingTodayWindow(nowMs: number, timeZone: string): UtcWindow | null {
  if (!Number.isFinite(nowMs)) return null;
  const window = autoWindow(nowMs, timeZone);
  return window ? { fromUtc: window.windowStart, toUtc: window.windowEnd } : null;
}

/**
 * The batch gap policy in ONE place: the caller may widen it, never lower it below the
 * 15-minute minimum (spec §5), and a non-integer is a broken input rather than a rounding
 * request. Exported because `batch-plan.ts` must apply the same rule at its PUBLIC entry: an
 * all-manual plan enumerates no automatic segment, so the allocator below is never reached
 * and would leave an out-of-policy gap unchecked.
 */
export function resolveBatchGapMs(minGapSeconds: number | undefined): number {
  const seconds = minGapSeconds ?? BATCH_MIN_GAP_SECONDS;
  if (!Number.isSafeInteger(seconds) || seconds < BATCH_MIN_GAP_SECONDS) {
    throw new BatchPlanInputError(`the batch gap may be widened but never lowered below ${BATCH_MIN_GAP_SECONDS}s, received ${String(minGapSeconds)}`);
  }
  return seconds * MS_PER_SECOND;
}

/**
 * Places `count` instants in ascending order inside the remaining local today, keeping at
 * least the gap between neighbours AND around every booked instant.
 *
 * Spare room is SPREAD rather than packed: each slot may consume up to its fair share of the
 * slack (the room left divided by the slots left) and samples a random second inside that
 * share, so a small batch in an empty afternoon lands far apart with random slack while a
 * dense batch degrades to exactly the minimum gap. The upper bound of every pick is the
 * LATEST feasible instant for that position, so a pick can never strand a later slot -
 * partial plans and silent drops are impossible by construction.
 */
export function allocateTodayInstants(input: BatchWindowAllocationInput): BatchWindowAllocation {
  const count = input.count;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new BatchPlanInputError(`slot count must be a non-negative integer, received ${String(input.count)}`);
  }
  const gapMs = resolveBatchGapMs(input.minGapSeconds);
  const remainingWindow = remainingTodayWindow(input.nowMs, input.timeZone);
  if (!remainingWindow) {
    throw new BatchPlanInputError(`no local today window for time zone ${JSON.stringify(input.timeZone)}`);
  }
  if (count === 0) return { ok: true, instants: [], remainingWindow };

  // Mirrors the single-post guard: the first candidate is the next WHOLE second after now,
  // and the last is the final whole second that still belongs to today. A segment clamp can
  // only narrow that range, never reach outside the remaining local day.
  let firstSecond = Math.floor(input.nowMs / MS_PER_SECOND) * MS_PER_SECOND + MS_PER_SECOND;
  let lastSecond = Math.ceil(Date.parse(remainingWindow.toUtc) / MS_PER_SECOND) * MS_PER_SECOND - MS_PER_SECOND;
  if (input.notBeforeMs !== undefined) {
    if (!Number.isFinite(input.notBeforeMs)) {
      throw new BatchPlanInputError(`notBeforeMs must be finite, received ${String(input.notBeforeMs)}`);
    }
    firstSecond = Math.max(firstSecond, Math.ceil(input.notBeforeMs / MS_PER_SECOND) * MS_PER_SECOND);
  }
  if (input.notAfterMs !== undefined) {
    if (!Number.isFinite(input.notAfterMs)) {
      throw new BatchPlanInputError(`notAfterMs must be finite, received ${String(input.notAfterMs)}`);
    }
    lastSecond = Math.min(lastSecond, Math.floor(input.notAfterMs / MS_PER_SECOND) * MS_PER_SECOND);
  }
  const free = freeIntervals(firstSecond, lastSecond, blockedIntervals(parseOccupancy(input.bookedInstants), gapMs));

  // Both greedy passes are optimal for "how many fit", so they agree; taking the minimum
  // keeps the refusal on the safe side instead of trusting one of them.
  const earliest = packEarliest(free, count, gapMs);
  const latest = packLatest(free, count, gapMs);
  const fits = Math.min(earliest.length, latest.length);
  if (fits < count) return { ok: false, remainingWindow, needed: count, fits };

  const instants: string[] = [];
  let lowerBound = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < count; index += 1) {
    const low = firstFreeAtOrAfter(free, lowerBound);
    if (low === null) throw new BatchPlanInputError('batch allocation lost a feasible second');
    const slotsLeft = count - index;
    const share = Math.floor((latest[index] - low) / slotsLeft / MS_PER_SECOND) * MS_PER_SECOND;
    // Spare room is CONSUMED before the random pick, never merely offered to it: half of this
    // slot's fair share is spread unconditionally and the rest is the random slack. Without
    // this, an entropy source at its zero boundary would pack a roomy day at exactly the
    // minimum gap, which spec §5 reserves for dense batches. A dense slot has share 0 and
    // therefore still lands on the minimum.
    const spread = Math.floor(share / 2 / MS_PER_SECOND) * MS_PER_SECOND;
    // Occupancy can fragment the shifted range away entirely; `low` itself is always free.
    const shifted = clampIntervals(free, low + spread, low + share);
    const chosen = pickSecond(shifted.length > 0 ? shifted : clampIntervals(free, low, low + share), input.random());
    if (chosen === null) throw new BatchPlanInputError('batch allocation lost a feasible second');
    instants.push(new Date(chosen).toISOString());
    lowerBound = chosen + gapMs;
  }
  return { ok: true, instants, remainingWindow };
}

function parseOccupancy(bookedInstants: string[]): number[] {
  return bookedInstants.map((instant) => {
    const parsed = Date.parse(instant);
    if (!Number.isFinite(parsed)) {
      throw new BatchPlanInputError(`unparseable booked instant ${JSON.stringify(instant)}`);
    }
    return parsed;
  });
}

 
function blockedIntervals(booked: number[], gapMs: number): Interval[] {
  const blocked: Interval[] = [];
  for (const instant of booked) {
    const start = (Math.floor((instant - gapMs) / MS_PER_SECOND) + 1) * MS_PER_SECOND;
    const end = (Math.ceil((instant + gapMs) / MS_PER_SECOND) - 1) * MS_PER_SECOND;
    if (start <= end) blocked.push({ start, end });
  }
  return blocked.sort((left, right) => left.start - right.start);
}

function freeIntervals(first: number, last: number, blocked: Interval[]): Interval[] {
  const free: Interval[] = [];
  let cursor = first;
  for (const interval of blocked) {
    if (interval.end < cursor) continue;
    if (interval.start > last) break;
    if (interval.start > cursor) free.push({ start: cursor, end: Math.min(last, interval.start - MS_PER_SECOND) });
    cursor = Math.max(cursor, interval.end + MS_PER_SECOND);
    if (cursor > last) return free;
  }
  if (cursor <= last) free.push({ start: cursor, end: last });
  return free;
}

function firstFreeAtOrAfter(free: Interval[], bound: number): number | null {
  for (const interval of free) {
    if (interval.end >= bound) return Math.max(interval.start, bound);
  }
  return null;
}

function lastFreeAtOrBefore(free: Interval[], bound: number): number | null {
  for (let index = free.length - 1; index >= 0; index -= 1) {
    const interval = free[index];
    if (interval.start <= bound) return Math.min(interval.end, bound);
  }
  return null;
}

/** Earliest feasible schedule, ascending. A shorter result IS the window's capacity. */
function packEarliest(free: Interval[], count: number, gapMs: number): number[] {
  const placed: number[] = [];
  let bound = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < count; index += 1) {
    const next = firstFreeAtOrAfter(free, bound);
    if (next === null) break;
    placed.push(next);
    bound = next + gapMs;
  }
  return placed;
}

/** Latest feasible schedule, ascending: the per-position ceiling the spread must respect. */
function packLatest(free: Interval[], count: number, gapMs: number): number[] {
  const placed: number[] = [];
  let bound = Number.POSITIVE_INFINITY;
  for (let index = 0; index < count; index += 1) {
    const previous = lastFreeAtOrBefore(free, bound);
    if (previous === null) break;
    placed.push(previous);
    bound = previous - gapMs;
  }
  return placed.reverse();
}

function clampIntervals(free: Interval[], low: number, high: number): Interval[] {
  const clamped: Interval[] = [];
  for (const interval of free) {
    const start = Math.max(interval.start, low);
    const end = Math.min(interval.end, high);
    if (start <= end) clamped.push({ start, end });
  }
  return clamped;
}

/** Uniform pick over the free seconds of `intervals`. A hostile `random` cannot escape them. */
function pickSecond(intervals: Interval[], random: number): number | null {
  const total = intervals.reduce((seconds, interval) => seconds + (interval.end - interval.start) / MS_PER_SECOND + 1, 0);
  if (!Number.isSafeInteger(total) || total < 1) return null;

  const unit = Number.isFinite(random) ? Math.min(Math.max(random, 0), 1 - Number.EPSILON) : 0;
  let target = Math.min(Math.floor(unit * total), total - 1);
  for (const interval of intervals) {
    const seconds = (interval.end - interval.start) / MS_PER_SECOND + 1;
    if (target < seconds) return interval.start + target * MS_PER_SECOND;
    target -= seconds;
  }
  return null;
}
