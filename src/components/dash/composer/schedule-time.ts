import * as chrono from 'chrono-node';



export type ScheduleTimeParse =
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 'past' }
  | { kind: 'ok'; localDate: string; localTime: string; label: string };

const pad = (value: number) => String(value).padStart(2, '0');

export function parseScheduleTime(text: string, timeZone: string, now: Date = new Date()): ScheduleTimeParse {
  const input = text.trim();
  if (!input) return { kind: 'empty' };
  // chrono reads in the runtime's local clock: hand it the zone's current wall clock as a
  // local reference and read the answer back as wall-clock fields, never as an instant.
  const current = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
  }).formatToParts(now).map((part) => [part.type, Number(part.value)]));
  const reference = new Date(current.year, current.month - 1, current.day, current.hour, current.minute);
  const [result] = chrono.parse(input, reference, { forwardDate: true });
  if (!result || !result.start.isCertain('hour')) return { kind: 'invalid' };
  const when = result.start.date();
  if (when.getTime() <= reference.getTime()) return { kind: 'past' };
  return {
    kind: 'ok',
    localDate: `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`,
    localTime: `${pad(when.getHours())}:${pad(when.getMinutes())}`,
    // The mock's "Will be scheduled for Oct 9, 2026 9:00 AM" wording of the wall clock.
    label: new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(Date.UTC(when.getFullYear(), when.getMonth(), when.getDate(), when.getHours(), when.getMinutes())))
      .replace(/(\d{4}), /, '$1 '),
  };
}
