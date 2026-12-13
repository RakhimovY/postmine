


/** A schedule was requested for a non-future instant. Routes map this to 422. */
export class PastScheduleError extends Error {
  constructor() {
    super('schedule_in_past');
    this.name = 'PastScheduleError';
  }
}

/**
 * True when `when` is at or before `now`. Unparseable dates return false so the
 * caller's other validation (zod datetime) owns that error, not this guard.
 */
export function isScheduleInstantPast(when: Date, now: Date = new Date()): boolean {
  const t = when.getTime();
  if (Number.isNaN(t)) return false;
  return t <= now.getTime();
}

/** Throw PastScheduleError when `when` is not strictly in the future. */
export function assertScheduleNotPast(when: Date, now: Date = new Date()): void {
  if (isScheduleInstantPast(when, now)) throw new PastScheduleError();
}
