'use client';




import { formatInTimeZone } from 'date-fns-tz';

import type { PlanAction, PlanView } from './schedule-contract';

/** Amendment r9: native quote is out of the product, so there is no quote kind. */
export type PlanDisplayKind = 'post' | 'thread' | 'reply';

/**
 * A standalone post plus an approved product-link reply is TWO segments and therefore a thread.
 * An ordinary link inside the body is not a segment. A thread counts as ONE publication.
 */
export function approvedSegmentCount(plan: Pick<PlanView, 'linkChoice'>): number {
  return 1 + (plan.linkChoice.kind === 'reply' ? 1 : 0);
}

export function planDisplayKind(plan: Pick<PlanView, 'publicationIntent' | 'linkChoice'>): PlanDisplayKind {
  if (plan.publicationIntent.kind === 'reply') return 'reply';
  return approvedSegmentCount(plan) >= 2 ? 'thread' : 'post';
}

/** Status drives its own visual priority; it never rewrites the type stripe. */




/**
 * The honest short reason label key. `outcome: 'unknown'` wins over the stored reason so a lost
 * external response is never presented as a confirmed delivery failure.
 */


export const planAllows = (plan: Pick<PlanView, 'allowedActions' | 'status'>, action: PlanAction): boolean =>
  (plan.status !== 'Scheduled' || (action !== 'editWorking' && action !== 'apply')) && plan.allowedActions.includes(action);

/**
 * A published plan is read-only: no drag, no time edit, no publish. `use` is its single action.
 * Derived from the server status, never from the instant being in the past.
 */
export const planIsReadOnly = (plan: Pick<PlanView, 'status'>): boolean =>
  plan.status === 'Published';

export const planIsDraggable = (plan: Pick<PlanView, 'status' | 'allowedActions'>): boolean =>
  !planIsReadOnly(plan) && planAllows(plan, 'reschedule');

/** `yyyy-MM-dd` in the plan's own display zone, so a day cell groups by local calendar day. */
export const planDayKey = (instantUtc: string, timeZone: string): string =>
  formatInTimeZone(new Date(instantUtc), timeZone, 'yyyy-MM-dd');

export const planTimeLabel = (instantUtc: string, timeZone: string): string =>
  formatInTimeZone(new Date(instantUtc), timeZone, 'HH:mm');

/**
 * The EXACT instant, seconds included. Auto proposals randomise minutes AND seconds, so any surface
 * that promises the precise moment the user is about to confirm must not round it away.
 */




/** Local wall-clock parts of an instant, for reopening the popover on an existing plan. */


export const todayKey = (now: Date, timeZone: string): string =>
  formatInTimeZone(now, timeZone, 'yyyy-MM-dd');

/**
 * The auto-proposal window S-1 re-derives and re-validates server-side: today only, from now to
 * the next LOCAL midnight in the selected zone, gap 30 minutes. The client cannot widen either -
 * it sends exactly this and the server rejects anything wider.
 */




/** A signed UTC offset in minutes as a readable label, e.g. -240 -> "UTC-04:00". */
export function offsetLabel(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const total = Math.abs(offsetMinutes);
  const hours = String(Math.floor(total / 60)).padStart(2, '0');
  const minutes = String(total % 60).padStart(2, '0');
  return `UTC${sign}${hours}:${minutes}`;
}
