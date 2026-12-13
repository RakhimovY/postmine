'use client';

import { Clock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useMemo, useState } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { notify } from '@/lib/toast';
import { planDayKey, todayKey } from '../posts-workspace/calendar/plan-display';
import { queueClient } from '../queue/queue-client';
import { useQueueLists } from '../queue/use-queue-lists';
import { createComposerClient, type ComposerEntry } from './composer-client';
import type { ComposerController } from './use-composer';
import styles from './composer.module.css';
import { TruncatedText } from '@/components/ui/truncated-text';

/** The slot horizon the dialog offers: the next two weeks of the saved queue schedule. */
const HORIZON_DAYS = 14;
/** The Scheduled read (`useQueueLists`) toasts as `queue-list-scheduled`; the slots read joins that id so one failure episode shows one toast. */
const SLOTS_TOAST_ID = 'queue-list-scheduled';
type Slot = { at: string; label: string };



export function ScheduleSlotList({ composer, timeZone, chosenAt, onPick }: {
  composer: ComposerController;
  timeZone: string;
  chosenAt: string | null;
  onPick: (at: string) => void;
}) {
  const t = useTranslations('dashboard.queue');
  const locale = useLocale();
  const [client] = useState(() => createComposerClient());
  const { pages, loadList } = useQueueLists(client, 'scheduled', composer, null, true);
  const [slots, setSlots] = useState<Slot[] | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** "Upcoming" is measured once per opened list, never during a later render. */
  const [now] = useState(() => Date.now());
  useEffect(() => {
    let active = true;
    queueClient.slots(new Date(now).toISOString(), new Date(now + HORIZON_DAYS * 86_400_000).toISOString()).then((next) => {
      if (active) setSlots(next);
    }).catch(() => {
      if (!active) return;
      setSlots('failed');
      // One toast id for the whole episode: the Scheduled read reports under the same id.
      notify({ type: 'error', title: t('loadFailed'), id: SLOTS_TOAST_ID });
    });
    return () => { active = false; };
  }, [now, t, attempt]);
  const retry = () => {
    setSlots(null);
    setAttempt((value) => value + 1);
    if (pages.scheduled.failed) void loadList('scheduled');
  };

  const scheduled = pages.scheduled;
  const days = useMemo(() => {
    if (slots === null || slots === 'failed' || !scheduled.complete) return null;
    const items: { at: string; entry?: ComposerEntry }[] = scheduled.entries
      .filter((entry) => entry.scheduledAt && Date.parse(entry.scheduledAt) > now)
      .map((entry) => ({ at: entry.scheduledAt!, entry }));
    const booked = new Set(items.map((item) => item.at));
    for (const slot of slots) if (Date.parse(slot.at) > now && !booked.has(slot.at)) items.push({ at: slot.at });
    items.sort((left, right) => left.at.localeCompare(right.at));
    const groups = new Map<string, typeof items>();
    for (const item of items) {
      const key = planDayKey(item.at, timeZone);
      const group = groups.get(key);
      if (group) group.push(item); else groups.set(key, [item]);
    }
    return [...groups];
  }, [slots, scheduled, timeZone, now]);

  const today = todayKey(new Date(now), timeZone);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const time = (at: string) => new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(at));

  // The mock outlines the next free slot (`border-sky-600`).
  const firstFree = days?.flatMap(([, items]) => items).find((item) => !item.entry)?.at ?? null;
  return (
    <div className={styles.slotList} data-composer-schedule-slots>
      <div className={styles.slotDays}>
        {slots === 'failed' || scheduled.failed ? (
          // UXR-3: a failed read is terminal and keeps its retry; never a skeleton after the failure.
          <div className={styles.slotError} data-composer-slots-error>
            <Button variant="secondary" size="S" onClick={retry}>{t('retry')}</Button>
          </div>
        ) : days === null ? (
          <div aria-busy="true" data-composer-slots-loading>{[today, tomorrow].map((key, index) => <div key={key} className={styles.slotDay}>
            <div className={styles.slotDayHead}><span>{index === 0 ? t('today') : t('tomorrow')}<small>{new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(new Date(`${key}T00:00:00Z`))}-{key.slice(8)}</small></span></div>
            {[0, 1].map((slot) => <div key={slot} className={styles.slotRow} aria-hidden="true"><Skeleton className={styles.slotTimePending} /></div>)}
          </div>)}</div>
        ) : days.map(([key, items]) => {
          const date = new Date(`${key}T00:00:00Z`);
          return (
            <div key={key} className={styles.slotDay} data-composer-slot-day={key}>
              <div className={styles.slotDayHead}>
                <span>
                  {key === today ? t('today') : key === tomorrow ? t('tomorrow') : new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(date)}
                  <small>{new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(date)}-{key.slice(8)}</small>
                </span>
              </div>
              {items.map((item) => item.entry ? (
                <div key={item.entry.id} className={styles.slotRow} data-slot-time={item.at} data-has-tweet="true">
                  <span className={styles.slotRowTime}>{time(item.at)}</span>
                  <Clock size={14} className={styles.slotRowIcon} aria-hidden="true" />
                  <TruncatedText text={item.entry.parts[0]?.text ?? ''} className={styles.slotRowText}>{item.entry.parts[0]?.text ?? ''}</TruncatedText>
                </div>
              ) : (
                <button key={item.at} type="button" className={styles.slotRow} data-slot-time={item.at} data-has-tweet="false"
                  data-next={item.at === firstFree || undefined} aria-pressed={chosenAt === item.at} onClick={() => onPick(item.at)}>
                  <span className={styles.slotRowTime}>{time(item.at)}</span>
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
