'use client';

import { useLocale, useTranslations } from 'next-intl';
import type { ComponentProps } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { EmptyState } from '@/components/ui/empty-state';
import { COMPOSER_LIST_PAGE, type ComposerTab } from '@/lib/composer-drafts/contract';
import type { ShellQueueCounts, ShellQueueLayout } from '@/lib/dashboard/shell-list-shape';
import type { CalendarAddress } from '@/lib/dashboard/initial-navigation';
import { Skeleton } from '@/components/ui/skeleton';
import { Masonry } from '@/components/ui/masonry';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';
import { CalendarGrid, type CalendarGridLabels } from '../posts-workspace/calendar/calendar-grid';
import { todayKey } from '../posts-workspace/calendar/plan-display';
import type { ScheduleValue } from './schedule-writer';
import { QueueTimezonePicker } from './queue-pickers';
import { queueDayKeys } from './queue-slots';
import { queueCalendarMode, queueLoadingShape, queueRange, type QueueLoadingShape, type QueueSkeletonSection } from './queue-projection';
import styles from './queue.module.css';





/** An empty slot's loading shape: the loaded row's time box, with a bar where the time text is. */
function SlotLoading() {
  return <div className={styles.emptySlot}><span className={styles.slotTime}><Skeleton className={styles.slotTimeBar} /></span></div>;
}

/** Scheduled list, shaped as the loaded list is: one section per day, one row per booked or free instant. */
export function QueueListLoading({ sections, zone }: { sections: QueueSkeletonSection[]; zone: string }) {
  return <div className={styles.list} aria-busy="true" data-queue-loading>
    {sections.map((section, index) => <section key={section.key} className={styles.day} aria-hidden>
      <div className={styles.dayHead}><h2><Skeleton width="5em" height="0.875em" /><small><Skeleton width="3em" height="0.75em" /></small>
        {index === 0 ? <QueueTimezonePicker value={zone} presentation="inline" disabled onChange={() => undefined} /> : null}</h2>
      </div>
      {section.rows.map((row) => <div key={row.at} data-queue-loading-row>
        {row.booked
          ? <div className={styles.slot} data-queue-loading-booked><EngagePostCardSkeleton reply={false} metrics={false} /></div>
          : <SlotLoading />}
      </div>)}
    </section>)}
  </div>;
}

/** Drafts / Sent / Failed: the shared engage card skeleton, one per loading card, placed directly in the Queue masonry. */
export function queueCardSkeletons(count: number) {
  return Array.from({ length: count }, (_, index) => <div key={index}><EngagePostCardSkeleton reply={false} /></div>);
}

/** The pending region of the Queue body: the Scheduled spinner or list skeleton, or the cards (or empty state) of another tab. */
export function QueueLoadingRegion({ tab, counts, shape }: { tab: ComposerTab; counts: ShellQueueCounts | null; shape: QueueLoadingShape | null }) {
  const t = useTranslations('dashboard.queue');
  if (tab === 'scheduled') {
    return shape === null
      ? <div className={styles.loadingSpinner} data-queue-loading-spinner><Spinner /></div>
      : <QueueListLoading sections={shape.sections} zone={shape.zone} />;
  }
  return counts?.[tab] === 0 ? <EmptyState title={t('empty', { tab: t(tab).toLowerCase() })} />
    : <Masonry className={styles.cards} aria-busy>{queueCardSkeletons(Math.min(counts?.[tab] ?? 3, COMPOSER_LIST_PAGE))}</Masonry>;
}

/** The Calendar frame of the Scheduled tab. The loaded Queue and its first paint both render it through this component. */
export function QueueCalendarFrame(props: ComponentProps<typeof CalendarGrid>) {
  return <div className={styles.calendar} data-queue-calendar-frame><CalendarGrid {...props} /></div>;
}

/** The Calendar's labels from the dashboard.calendar messages, shared by the loaded Queue and its first paint. */
export function useQueueGridLabels(): CalendarGridLabels {
  const cal = useTranslations('dashboard.calendar');
  const locale = useLocale();
  return {
    month: cal('month'), week: cal('week'), monthPicker: cal('monthPicker'), years: cal('years'),
    more: (count) => cal('more', { count }), dayAria: (day, count) => cal('dayAria', { day, count }), stripAria: (time, kind, status) => cal('stripAria', { time, kind, status }),
    kinds: { post: cal('kinds.post'), thread: cal('kinds.thread'), reply: cal('kinds.reply') },
    statuses: { draft: cal('statuses.draft'), scheduled: cal('statuses.scheduled'), publishing: cal('statuses.publishing'), published: cal('statuses.published'), needsAttention: cal('statuses.needsAttention') },
    months: Array.from({ length: 12 }, (_, month) => new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, month, 1)))),
  };
}

const NO_SELECTION: ReadonlySet<string> = new Set();



export function QueueListFirstPaint({ address, layout, counts, isPhone, serverNow }: { address: CalendarAddress; layout: ShellQueueLayout | null; counts: ShellQueueCounts | null; isPhone: boolean; serverNow: number }) {
  const labels = useQueueGridLabels();
  const locale = useLocale();
  const tab = address.status;
  const mode = address.mode;
  // QueueSection's first render: the saved schedule only, because the unsaved seed is drawn after the client mounts.
  const schedule: ScheduleValue | null = layout?.saved ? { rows: layout.schedule.rows, timeZone: layout.schedule.timeZone } : null;
  const calendarMode = queueCalendarMode({ tab, schedule, mode, isPhone });
  if (schedule !== null && calendarMode !== null) {
    const today = queueDayKeys(new Date(serverNow), schedule.timeZone).today;
    const day = address.date ?? todayKey(new Date(serverNow), schedule.timeZone);
    // Both siblings, because the server cannot know the device: the breakpoint (queue.module.css) shows the calendar at 640px and up,
    // and the phone shape below it. The phone shape is the projection the loaded Queue draws on a phone (the list range, isPhone).
    const phoneShape = queueLoadingShape({
      schedule,
      range: queueRange({ mode, day, isPhone: true, todayDay: todayKey(new Date(serverNow), schedule.timeZone) }),
      bookedAt: layout?.bookedAt ?? [],
      membershipKnown: layout !== null,
      now: serverNow,
    });
    return <section className={styles.section} data-queue-section data-queue-first-paint data-queue-tab={tab} data-workspace-destination="calendar" aria-busy="true">
      <QueueCalendarFrame mode={calendarMode} selectedDay={day} todayDay={today} plans={[]} labels={labels} locale={locale} loading
        onSelectDay={() => undefined} onSelectMode={() => undefined} selecting={false} selectedPostIds={NO_SELECTION} onOpenPlan={() => undefined} />
      <div className={styles.phoneLoading} data-queue-phone-loading>
        <QueueLoadingRegion tab={tab} counts={counts} shape={phoneShape} />
      </div>
    </section>;
  }
  const shape = schedule === null ? null : queueLoadingShape({
    schedule,
    range: queueRange({ mode, day: address.date ?? todayKey(new Date(serverNow), schedule.timeZone), isPhone, todayDay: todayKey(new Date(serverNow), schedule.timeZone) }),
    bookedAt: layout?.bookedAt ?? [],
    membershipKnown: layout !== null,
    now: serverNow,
  });
  return <section className={styles.section} data-queue-section data-queue-first-paint data-queue-tab={tab} data-workspace-destination="calendar" aria-busy="true">
    <QueueLoadingRegion tab={tab} counts={counts} shape={shape} />
  </section>;
}

/** The trailing "more pages" row: one slot row on Scheduled, one card on the other tabs. */
export function QueueRowLoading({ scheduled }: { scheduled: boolean }) {
  return scheduled
    ? <div className={styles.slot} aria-hidden><SlotLoading /></div>
    : <div aria-hidden><EngagePostCardSkeleton reply={false} /></div>;
}
