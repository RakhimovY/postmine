'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { formatInTimeZone } from 'date-fns-tz';
import type { ComposerEntry } from '../composer/composer-client';
import type { ComposerController } from '../composer/use-composer';
import { planDayKey, todayKey } from '../posts-workspace/calendar/plan-display';

const DAY_MS = 86_400_000;

export type QueueSlotItem = { at: string; entry?: ComposerEntry };



export function groupQueueSlots({ entries, slots, zone, after, maxDays }: {
  entries: readonly ComposerEntry[]; slots: readonly string[]; zone: string; after?: number; maxDays?: number;
}): [string, QueueSlotItem[]][] {
  const items: QueueSlotItem[] = entries
    .filter((entry) => entry.scheduledAt && (after === undefined || Date.parse(entry.scheduledAt) > after))
    .map((entry) => ({ at: entry.scheduledAt!, entry }));
  const booked = new Set(items.map((item) => item.at));
  for (const at of slots) if (!booked.has(at)) items.push({ at });
  items.sort((left, right) => left.at.localeCompare(right.at));
  const groups = new Map<string, QueueSlotItem[]>();
  for (const item of items) {
    const key = planDayKey(item.at, zone);
    const group = groups.get(key);
    if (group) group.push(item);
    else if (maxDays === undefined || groups.size < maxDays) groups.set(key, [item]);
  }
  return [...groups];
}

/** Today's and tomorrow's local day keys in the schedule's zone (the "Today"/"Tomorrow" day labels). */
export function queueDayKeys(now: Date, zone: string): { today: string; tomorrow: string } {
  const today = todayKey(now, zone);
  return { today, tomorrow: new Date(Date.parse(`${today}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10) };
}

/** The mock slot time ("09:00 AM") in the schedule's zone. */
export function queueSlotTime(at: string, zone: string): string {
  return formatInTimeZone(new Date(at), zone, 'hh:mm a');
}

type DataAttributes = { [key: `data-${string}`]: string | boolean | undefined };

/**
 * The ONE queue slot row (Queue page and Home): a focusable row with the slot time, activated by click, Enter or
 * Space. An empty slot opens the Composer preset to that instant; a booked Home row navigates to the full Queue.
 */
export function QueueSlotRow({ at, zone, role = 'button', label, className, timeClassName, onActivate, children, ...data }: {
  at: string; zone: string; role?: 'button' | 'link'; label?: string; className: string; timeClassName: string;
  onActivate(): void; children?: ReactNode;
} & DataAttributes) {
  return <div role={role} tabIndex={0} className={className} aria-label={label} {...data} onClick={onActivate}
    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onActivate(); } }}>
    <time className={timeClassName} dateTime={at}>{queueSlotTime(at, zone)}</time>
    {children}
  </div>;
}

 
export function QueueEmptySlot({ at, zone, composer, className, timeClassName, ...data }: {
  at: string; zone: string; composer: ComposerController | null; className: string; timeClassName: string;
} & DataAttributes) {
  const t = useTranslations('dashboard.queue');
  return <QueueSlotRow at={at} zone={zone} className={className} timeClassName={timeClassName} {...data}
    label={t('scheduleHere', { time: queueSlotTime(at, zone) })} onActivate={() => { void composer?.openComposer({ slotAt: at }); }} />;
}
