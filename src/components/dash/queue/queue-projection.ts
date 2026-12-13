import { expandSlots } from '@/lib/queue/schedule-model';
import type { ComposerTab } from '@/lib/composer-drafts/contract';
import type { PostsWorkspaceCalendarMode } from '../posts/workspace-contract';
import { planDayKey } from '../posts-workspace/calendar/plan-display';
import type { ScheduleValue } from './schedule-writer';




export type QueueRange = { fromUtc: string; toUtc: string };
export type QueueSkeletonRow = { at: string; booked: boolean };
export type QueueSkeletonSection = { key: string; rows: QueueSkeletonRow[] };
export type QueueLoadingShape = { zone: string; sections: QueueSkeletonSection[] };
export type QueueCalendarMode = Exclude<PostsWorkspaceCalendarMode, 'list'>;

/** The instants the Queue reads: the list's 60-day window, or the calendar's month or week frame around `day`. */
export function queueRange({ mode, day, isPhone, todayDay }: { mode: PostsWorkspaceCalendarMode; day: string; isPhone: boolean; todayDay: string }): QueueRange {
  const anchor = new Date(`${day}T00:00:00Z`);
  if (mode === 'list' || isPhone) {
    const today = new Date(`${todayDay}T00:00:00Z`).getTime();
    return { fromUtc: new Date(today - 86_400_000).toISOString(), toUtc: new Date(today + 61 * 86_400_000).toISOString() };
  }
  const from = mode === 'week' ? anchor.getTime() - 8 * 86_400_000 : Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), -7);
  const to = mode === 'week' ? anchor.getTime() + 9 * 86_400_000 : Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, 9);
  return { fromUtc: new Date(from).toISOString(), toUtc: new Date(to).toISOString() };
}

/**
 * The Scheduled list's loading shape: one section per local day, one row per booked or free instant. Null means the spinner.
 * Full booked membership is required: a layout without it (a read failure) has none, so its first skeleton waits.
 */
export function queueLoadingShape({ schedule, range, bookedAt, membershipKnown, now }: {
  schedule: ScheduleValue | null; range: QueueRange; bookedAt: readonly string[]; membershipKnown: boolean; now: number;
}): QueueLoadingShape | null {
  if (!schedule || !membershipKnown) return null;
  const zone = schedule.timeZone;
  const booked = new Set(bookedAt);
  const instants = new Set(bookedAt);
  for (const at of expandSlots(schedule.rows, zone, range.fromUtc, range.toUtc)) if (Date.parse(at) > now) instants.add(at);
  const sections = new Map<string, QueueSkeletonRow[]>();
  for (const at of [...instants].sort()) {
    const key = planDayKey(at, zone);
    sections.set(key, [...(sections.get(key) ?? []), { at, booked: booked.has(at) }]);
  }
  return { zone, sections: [...sections].map(([key, rows]) => ({ key, rows })) };
}

/**
 * The Calendar frame's mode for the Scheduled tab once a schedule is known, outside list mode and on wide screens. Null means
 * no frame, so the list's pending region draws instead. Callers narrow on the returned mode itself.
 */
export function queueCalendarMode({ tab, schedule, mode, isPhone }: {
  tab: ComposerTab; schedule: ScheduleValue | null; mode: PostsWorkspaceCalendarMode; isPhone: boolean;
}): QueueCalendarMode | null {
  return tab === 'scheduled' && schedule !== null && mode !== 'list' && !isPhone ? mode : null;
}
