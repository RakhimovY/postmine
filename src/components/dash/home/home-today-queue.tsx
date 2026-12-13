'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { formatInTimeZone } from 'date-fns-tz';
import { Skeleton } from '@/components/ui/skeleton';
import { TruncatedText } from '@/components/ui/truncated-text';
import { notify } from '@/lib/toast';
import { createComposerClient } from '../composer/composer-client';
import type { ComposerController } from '../composer/use-composer';
import { useDisplayTimeZone } from '../posts-workspace/calendar/use-display-timezone';
import { queueClient } from '../queue/queue-client';
import { QueueEmptySlot, QueueSlotRow, groupQueueSlots, queueDayKeys } from '../queue/queue-slots';
import { useQueueLists } from '../queue/use-queue-lists';
import styles from './home.module.css';
import sectionTitle from './section-title.module.css';
import { Appointment01Icon } from '@/components/ui/appointment-01-icon';
import { cn } from '@/lib/utils';
import { useTabMemory } from '../tab-memory';

const DAY_MS = 86_400_000;
/** Home shows the first three days of the account's queue slots (reference mock); the Queue page owns the horizon. */
const DAYS = 3;

/** The queue's loading rows: a day label and the slot rows, in the loaded list's classes (also the panel's Home first frame). */
export function HomeQueueRowsSkeleton() {
  return <div className={styles.queueList} aria-busy="true">
    <Skeleton className={styles.queueDaySkeleton} height={20} width={64} />
    {Array.from({ length: DAYS + 1 }, (_, index) => <Skeleton key={index} className={styles.queueRowSkeleton} height={38} width="100%" />)}
  </div>;
}
type SlotRead = { activation: number; at: number; zone: string; slots: string[] } | { activation: number; failed: true };



export function HomeTodayQueue({ activation, connectionRequired, composer, onOpenQueue }: {
  activation: number; connectionRequired: boolean; composer: ComposerController; onOpenQueue(): void;
}) {
  const t = useTranslations('dashboard.home');
  const memory = useTabMemory();
  const browserZone = useDisplayTimeZone();
  const [client] = useState(() => createComposerClient());
  const { pages } = useQueueLists(client, 'scheduled', composer, null, true);
  const [read, setRead] = useState<SlotRead | null>(null);
  const failureEpisode = useRef(false);
  const dataVersion = composer.dataVersion;
  useEffect(() => {
    if (!activation) return;
    let active = true;
    const now = Date.now();
    void (async () => {
      const schedule = await queueClient.ensure(browserZone, memory, () => active && memory?.active !== false);
      if (!active || memory?.active === false) return null;
      const slots = await queueClient.slots(new Date(now).toISOString(), new Date(now + 14 * DAY_MS).toISOString());
      return { zone: schedule.timeZone, slots: slots.map((slot) => slot.at) };
    })().then((result) => {
      if (!active || !result) return;
      const { zone, slots } = result;
      failureEpisode.current = false;
      setRead({ activation, at: now, zone, slots });
    }, () => {
      if (!active) return;
      setRead({ activation, failed: true });
      if (failureEpisode.current) return;
      failureEpisode.current = true;
      notify({ type: 'error', title: t('errors.queue') });
    });
    return () => { active = false; };
  }, [activation, browserZone, dataVersion, t, memory]);
  const settled = read && read.activation === activation ? read : null;
  const current = settled && 'zone' in settled ? settled : null;
  const scheduled = pages.scheduled;
  // The Queue page's merge and day grouping (one shared helper), limited to the posts still ahead and the first days.
  const days = useMemo(() => !current || !scheduled.complete ? []
    : groupQueueSlots({ entries: scheduled.entries, slots: current.slots, zone: current.zone, after: current.at, maxDays: DAYS }), [current, scheduled]);
   
  // A connection requirement (never_connected / reconnect_required) starts no queue read, so it settles like a failed read: heading only, no skeleton, no empty copy.
  const failed = connectionRequired || Boolean(settled && !current) || scheduled.failed;
  const loading = !failed && (!current || !scheduled.complete);
  const { today, tomorrow } = current ? queueDayKeys(new Date(current.at), current.zone) : { today: '', tomorrow: '' };
  return <section className={styles.queue} aria-labelledby="home-queue-title" data-home-queue data-home-queue-complete={!loading || undefined}>
    <h2 id="home-queue-title" className={cn(sectionTitle.title, sectionTitle.titleRow)}>
      <TruncatedText as="span" text={t('queue')} className={sectionTitle.titleText}>{t('queue')}</TruncatedText>
      <Appointment01Icon size={20} className={cn(sectionTitle.titleIcon, styles.queueIcon)} />
    </h2>
    {loading ? <HomeQueueRowsSkeleton /> : days.length ? <div className={styles.queueList}>{days.map(([key, items], index) => <div key={key} data-home-queue-day={key}>
      <div className={styles.queueDay} data-first={index === 0 || undefined}>
        {key === today ? t('today') : key === tomorrow ? t('tomorrow') : formatInTimeZone(new Date(`${key}T12:00:00Z`), 'UTC', 'EEE, MMM d')}
      </div>
      {items.map((item) => item.entry
        ? <QueueSlotRow key={item.entry.id} role="link" at={item.at} zone={current!.zone} className={styles.queueRow} timeClassName={styles.queueTime}
          data-home-queue-slot={item.at} data-has-post onActivate={onOpenQueue}>
          <TruncatedText as="span" text={item.entry.parts[0]?.text ?? ''} clickable className={styles.queueText}>{item.entry.parts[0]?.text ?? ''}</TruncatedText>
        </QueueSlotRow>
        : <QueueEmptySlot key={item.at} at={item.at} zone={current!.zone} composer={composer} className={styles.queueRow} timeClassName={styles.queueTime}
          data-home-queue-slot={item.at} />)}
    </div>)}</div> : failed ? null : <p className={styles.emptyQueue}>{t('queueEmpty')}</p>}
  </section>;
}
