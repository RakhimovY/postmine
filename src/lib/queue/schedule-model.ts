import { SCHEDULE_AUTO_GAP_MINUTES } from '@/lib/posts/schedule-wire';
import { localDateOf, wallClockCandidates } from '@/lib/posts/schedule-time';
import type { QueueSchedule, QueueScheduleRow } from './contract';

const DAY_MS = 86_400_000;
const WEEK_MINUTES = 7 * 1440;
const GAP_MS = SCHEDULE_AUTO_GAP_MINUTES * 60_000;
const pad = (value: number) => String(value).padStart(2, '0');
const timeOf = (minute: number) => `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
const minuteOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

export class QueueScheduleError extends Error {
  constructor(public readonly code: string, public readonly status = 400) {
    super(code);
    this.name = 'QueueScheduleError';
  }
}

/** Persisted JSONB key order is not a schedule change. Rows are normalized by time. */
export function scheduleRowsEqual(left: readonly QueueScheduleRow[], right: readonly QueueScheduleRow[]): boolean {
  return left.length === right.length && left.every((row, index) => row.time === right[index].time
    && row.days.length === right[index].days.length && row.days.every((day, weekday) => day === right[index].days[weekday]));
}

/** Normalize the persisted shape; disabled rows have no scheduling meaning. */
export function validateSchedule(rows: readonly QueueScheduleRow[], timeZone: string): QueueScheduleRow[] {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new QueueScheduleError('schedule_invalid_timezone');
  }
  const seen = new Set<string>();
  const minutes: number[] = [];
  const active: QueueScheduleRow[] = [];
  for (const row of rows) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(row.time)) throw new QueueScheduleError('schedule_invalid_time');
    if (seen.has(row.time)) throw new QueueScheduleError('schedule_duplicate_time');
    seen.add(row.time);
    if (row.days.length !== 7 || row.days.some((day) => typeof day !== 'boolean')) {
      throw new QueueScheduleError('schedule_invalid_days');
    }
    if (!row.days.some(Boolean)) continue;
    active.push({ time: row.time, days: [...row.days] });
    row.days.forEach((enabled, day) => { if (enabled) minutes.push(day * 1440 + minuteOf(row.time)); });
  }
  minutes.sort((a, b) => a - b);
  for (let index = 0; index < minutes.length; index++) {
    const next = index + 1 < minutes.length ? minutes[index + 1] : minutes[0] + WEEK_MINUTES;
    if (next - minutes[index] < SCHEDULE_AUTO_GAP_MINUTES) throw new QueueScheduleError('schedule_gap');
  }
  return active.sort((a, b) => a.time.localeCompare(b.time));
}

/** Half-open upper bound, exclusive lower bound; DST gaps skip, overlaps choose earlier. */
export function expandSlots(
  rows: readonly QueueScheduleRow[], timeZone: string, afterUtc: string | Date, beforeUtc: string | Date,
): string[] {
  const after = new Date(afterUtc).getTime();
  const before = new Date(beforeUtc).getTime();
  const first = localDateOf(after, timeZone);
  const last = localDateOf(before, timeZone);
  if (!first || !last || !Number.isFinite(after) || !Number.isFinite(before)) {
    throw new QueueScheduleError('schedule_invalid_time');
  }
  if (before <= after || rows.length === 0) return [];
  const slots: number[] = [];
  for (let date = Date.parse(`${first}T00:00:00Z`), end = Date.parse(`${last}T00:00:00Z`); date <= end; date += DAY_MS) {
    const calendarDate = new Date(date);
    const day = calendarDate.getUTCDay();
    const localDate = calendarDate.toISOString().slice(0, 10);
    for (const row of rows) {
      if (!row.days[day]) continue;
      const candidate = wallClockCandidates({ localDate, localTime: row.time, timeZone })[0];
      if (!candidate) continue;
      const instant = Date.parse(candidate.instantUtc);
      if (instant > after && instant < before) slots.push(instant);
    }
  }
  return [...new Set(slots)].sort((a, b) => a - b).map((instant) => new Date(instant).toISOString());
}

/** Approved mock's fallback hours and peak weighting; candidates are not persisted. */
export function generateSchedule(hourStats: { hour: number; posts: number; views: number | null }[], count: number): QueueScheduleRow[] {
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new QueueScheduleError('schedule_invalid_count');
  const ranked = hourStats.filter((point) => point.posts > 0).sort((a, b) => b.posts - a.posts || a.hour - b.hour);
  if (ranked.length === 0) {
    const hours = [9, 18, 8, 17, 12, 19, 7, 13, 16, 20];
    const size = count <= 7 ? Math.max(2, Math.ceil(count / 3)) : count <= 14 ? Math.max(3, Math.ceil(count / 4)) : Math.ceil(count / 3);
    const selected = hours.slice(0, size);
    let weekday = 0;
    return selected.map((hour, index) => {
      const days = Array<boolean>(7).fill(false);
      const quota = Math.floor(count / selected.length) + (index < count % selected.length ? 1 : 0);
      for (let slot = 0; slot < quota; slot++) days[weekday++ % 7] = true;
      return { time: timeOf(hour * 60), days };
    }).filter((row) => row.days.some(Boolean)).sort((a, b) => a.time.localeCompare(b.time));
  }
  const peaks: typeof ranked = [];
  for (const point of ranked) {
    if (peaks.length >= Math.min(count, 7)) break;
    if (peaks.every((peak) => Math.min(Math.abs(peak.hour - point.hour), 24 - Math.abs(peak.hour - point.hour)) >= 3)) peaks.push(point);
  }
  const total = peaks.reduce((sum, peak) => sum + peak.posts, 0);
  const quotas = peaks.map((peak) => Math.max(1, Math.round(count * peak.posts / total)));
  let difference = count - quotas.reduce((sum, quota) => sum + quota, 0);
  while (difference < 0) {
    const index = quotas.findLastIndex((quota) => quota > 1);
    if (index < 0) break;
    quotas[index]--;
    difference++;
  }
  if (difference > 0) quotas[0] += difference;
  return peaks.map((peak, index) => ({
    time: timeOf(peak.hour * 60),
    days: Array.from({ length: 7 }, (_, day) => (day - index + 7) % 7 < Math.min(7, quotas[index])),
  })).sort((a, b) => a.time.localeCompare(b.time));
}



export function initialQueueSchedule(seed: string): QueueScheduleRow[] {
  let state = 2166136261;
  for (const char of seed) state = Math.imul(state ^ char.charCodeAt(0), 16777619) >>> 0;
  const random = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const count = random() < 0.5 ? 4 : 5;
  const chosen = [8 + Math.floor(random() * 2)];
  while (chosen.length < count) chosen.push(chosen[chosen.length - 1] + (random() < 0.7 ? 2 : 3));
  const times = chosen.map((hour) => hour * 60 + [-4, -3, -2, 2, 3, 4][Math.floor(random() * 6)]);
  const rows = times.map((minute) => ({ time: timeOf(minute), days: Array<boolean>(7).fill(false) }));
  const empty = new Set<number>();
  const emptyDays = random() < 0.5 ? 1 : 2;
  while (empty.size < emptyDays) empty.add(Math.floor(random() * 7));
  let cursor = Math.floor(random() * rows.length);
  for (let day = 0; day < 7; day++) {
    if (empty.has(day)) continue;
    const slots = day % 2 === 0 ? 2 : 1;
    for (let slot = 0; slot < slots; slot++) rows[(cursor + slot * 2) % rows.length].days[day] = true;
    cursor = (cursor + 1) % rows.length;
  }
  return rows.filter((row) => row.days.some(Boolean));
}

/** Clamp a conflicting random shift toward zero; bounded, including adversarial random. */
export function naturalizeSchedule(rows: readonly QueueScheduleRow[], random: () => number = Math.random): QueueScheduleRow[] {
  validateSchedule(rows, 'UTC');
  const result = rows.map((row) => ({ time: row.time, days: [...row.days] }));
  for (let index = 0; index < result.length; index++) {
    const original = minuteOf(result[index].time);
    const sample = random();
    let shift = Number.isFinite(sample) ? Math.floor(Math.max(0, Math.min(1 - Number.EPSILON, sample)) * 11) - 5 : 0;
    for (;;) {
      result[index].time = timeOf((original + shift + 1440) % 1440);
      try {
        validateSchedule(result, 'UTC');
        break;
      } catch (error) {
        if (!(error instanceof QueueScheduleError) || shift === 0) throw error;
        shift -= Math.sign(shift);
      }
    }
  }
  return result.sort((a, b) => a.time.localeCompare(b.time));
}

/** One account snapshot, including protected occupancy from other projects of this account. */
export type ReflowPlan = {
  id: string;
  planRevision: number;
  at: string;
  lifecycle: string;
  status: string;
  claimed: boolean;
  linked: boolean;
  owned: boolean;
};
export type ReflowAssignment = { id: string; from: string; to: string; planRevision: number };

export function planReflow(input: {
  previous: QueueSchedule | null;
  next: Pick<QueueSchedule, 'rows' | 'timeZone'>;
  plans: readonly ReflowPlan[];
  now: string;
}): ReflowAssignment[] {
  const { previous, next, plans, now } = input;
  if (!previous || !next.rows.some((row) => row.days.some(Boolean))
    || scheduleRowsEqual(previous.rows, next.rows)) return [];
  const after = new Date(Date.parse(now) + 120_000).toISOString();
  const horizon = new Date(Date.parse(now) + 730 * DAY_MS).toISOString();
  // The previous expansion must reach the farthest reservation to preserve its ordinal.
  const oldEnd = new Date(Math.max(Date.parse(horizon), ...plans.map((plan) => Date.parse(plan.at) + DAY_MS))).toISOString();
  const oldSlots = expandSlots(previous.rows, previous.timeZone, after, oldEnd);
  const ordinals = new Map(oldSlots.map((at, index) => [at, index]));
  const eligible = plans.filter((plan) => plan.owned && plan.linked && plan.lifecycle === 'scheduled'
    && plan.status === 'scheduled' && !plan.claimed && Date.parse(plan.at) > Date.parse(after) && ordinals.has(plan.at))
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const moving = new Set(eligible.map((plan) => plan.id));
  const occupied = plans.filter((plan) => !moving.has(plan.id) && plan.lifecycle !== 'canceled').map((plan) => Date.parse(plan.at));
  const slots = expandSlots(next.rows, next.timeZone, after, horizon);
  return eligible.map((plan) => {
    let index = ordinals.get(plan.at)!;
    while (index < slots.length && occupied.some((instant) => Math.abs(instant - Date.parse(slots[index])) < GAP_MS)) index++;
    if (index === slots.length || index > slots.length) throw new QueueScheduleError('no_free_slot', 409);
    const to = slots[index];
    occupied.push(Date.parse(to));
    return { id: plan.id, from: plan.at, to, planRevision: plan.planRevision };
  });
}
