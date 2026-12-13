

import { isSelfHostOriginPair } from '@/lib/csp';
import { localDateOf, resolveWallClock, zoneOffsetMinutes, localWallTime } from '@/lib/posts/schedule-time';

/** Agent-placed posts and every other scheduled post of the account keep at least this distance. */
export const MIN_SPACING_MINUTES = 15;
const MIN_SPACING_MS = MIN_SPACING_MINUTES * 60_000;

/**
 * `YYYY-MM-DD`, `T` or a space, `HH:mm`, optional seconds (with optional milliseconds, as `toISOString` writes them), optional
 * `Z` or an offset. Anything else is refused.
 */
const TIME_INPUT = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/;

export type TimeError = 'invalid_time' | 'ambiguous_time';

/**
 * One time from the agent. With an offset (or Z) it is that exact instant. Without one, it is a wall clock in
 * `timeZone` at whole minutes: a DST gap is `invalid_time`, and a repeated hour is `ambiguous_time` (the agent sends an
 * offset then).
 */
export function parseTimeInput(text: string, timeZone: string): { ms: number } | { error: TimeError } {
  const match = TIME_INPUT.exec(text);
  if (!match) return { error: 'invalid_time' };
  const localDate = match[1] ?? '';
  const localTime = match[2] ?? '';
  const seconds = match[3] ?? ':00';
  const offset = match[4];
  if (offset !== undefined) {
    const normalized = offset === 'Z' ? '+00:00' : offset.length === 5 ? `${offset.slice(0, 3)}:${offset.slice(3)}` : offset;
    const ms = Date.parse(`${localDate}T${localTime}${seconds}${normalized}`);
    if (!Number.isFinite(ms) || ms % 60_000 !== 0 || !isOffsetDate(localDate, ms, normalized)) return { error: 'invalid_time' };
    return { ms };
  }
  if (!/^:00(\.0+)?$/.test(seconds)) return { error: 'invalid_time' };
  const resolved = resolveWallClock({ localDate, localTime, timeZone });
  if (resolved.outcome === 'invalid') return { error: 'invalid_time' };
  if (resolved.outcome === 'ambiguous') return { error: 'ambiguous_time' };
  return { ms: Date.parse(resolved.instantUtc) };
}

/** An offset time can name a local date that differs in UTC; the date must still be the one written. */
function isOffsetDate(localDate: string, ms: number, offset: string): boolean {
  const sign = offset.startsWith('-') ? -1 : 1;
  const [hours, minutes] = offset.slice(1).split(':').map(Number) as [number, number];
  const shifted = new Date(ms + sign * (hours * 60 + minutes) * 60_000).toISOString().slice(0, 10);
  return shifted === localDate;
}

/** `count` instants starting at `fromMs`, each `everyMinutes` after the previous one. */
export function everyTimes(fromMs: number, everyMinutes: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => fromMs + index * everyMinutes * 60_000);
}

/** The text an agent compares: surrounding space and runs of whitespace do not make two posts different. */
export function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

export type PlacementCode = 'in_past' | 'too_close' | 'duplicate_text';
export type Verdict = { ok: true } | { ok: false; code: PlacementCode; message: string };

export interface PlacementItem {
  postId: string;
  ms: number;
  text: string;
}

export const PLACEMENT_MESSAGES: Record<PlacementCode, string> = {
  in_past: 'This time has already passed.',
  too_close: `Another scheduled post is within ${MIN_SPACING_MINUTES} minutes of this time.`,
  duplicate_text: 'Another post in this batch has the same text.',
};

/**
 * The placement rules over one batch, in batch order. An item that fails is not counted against the later items, so
 * one refusal never blocks an unrelated post. `booked` are the other live scheduled instants of the account (the
 * batch's own posts left out by the caller).
 */
export function placeBatch(
  items: readonly PlacementItem[],
  booked: readonly number[],
  context: { nowMs: number },
): Verdict[] {
  const { nowMs } = context;
  const accepted: number[] = [];
  const texts = new Set<string>();
  return items.map((item): Verdict => {
    const text = normalizeText(item.text);
    if (item.ms <= nowMs) return refuse('in_past');
    if (texts.has(text)) return refuse('duplicate_text');
    if ([...booked, ...accepted].some((instant) => Math.abs(instant - item.ms) < MIN_SPACING_MS)) return refuse('too_close');
    accepted.push(item.ms);
    texts.add(text);
    return { ok: true };
  });
}

function refuse(code: PlacementCode): Verdict {
  return { ok: false, code, message: PLACEMENT_MESSAGES[code] };
}

export const LOCAL_SLOT_TIME_HINT = 'Display localAt with its label as is, including seconds. Never pass localAt to times. Use next_slots or an explicit whole-minute time.';

/**
 * Only the Queue-zone clock and label reach the model. Local suggestions are display-only.
 * Hosted clients pass localAt to schedule_one, which accepts whole minutes only.
 */
export function freeSlotsForModel(slots: readonly { at: string; label: string }[], timeZone: string): { localAt: string; label: string }[] {
  const selfHost = isSelfHostOriginPair();
  return slots.map(({ at, label }) => {
    const ms = Date.parse(at);
    const wall = wallClockOf(ms, timeZone);
    // The offset keeps a repeated DST hour unambiguous: a bare wall clock there is refused by parseTimeInput.
    const offset = wall.selectedOffsetMinutes ?? 0;
    const sign = offset < 0 ? '-' : '+';
    const abs = Math.abs(offset);
    const offsetText = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
    const seconds = selfHost ? new Date(ms).toISOString().slice(17, -1).replace(/\.000$/, '') : '00';
    return { localAt: `${wall.localDate}T${wall.localTime}:${seconds}${offsetText}`, label };
  });
}

/** The exact wall clock of an instant, with its offset, so the scheduling path resolves the same instant back. */
export function wallClockOf(ms: number, timeZone: string): { localDate: string; localTime: string; selectedOffsetMinutes?: number } {
  const offset = zoneOffsetMinutes(ms, timeZone);
  return {
    localDate: localDateOf(ms, timeZone) ?? '',
    localTime: localWallTime(ms, timeZone),
    ...(offset !== null ? { selectedOffsetMinutes: offset } : {}),
  };
}
