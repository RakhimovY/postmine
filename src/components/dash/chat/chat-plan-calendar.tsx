'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { useComposerIdentity } from '@/components/dash/composer/composer-surface';
import { GeneratedPostCard, authorOf } from '@/components/dash/post-studio/generated-post-card';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import styles from './chat.module.css';

/** A planned post of a schedule preview: its text, its exact instant (ISO) when it could be placed, or why it could not. */
export type PlanRow = { post_id: string; ok?: boolean; text?: string; at?: string; message?: string };

const DAY_MS = 86_400_000;

/** The calendar day (YYYY-MM-DD) of an instant in the Queue's time zone. */
export function dayOf(iso: string, zone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

/** The day `count` days after a YYYY-MM-DD key. */
export function addDays(day: string, count: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10);
}

/** The Monday of the week that holds a YYYY-MM-DD key. */
export function weekStartOf(day: string): string {
  return addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
}

/**
 * The schedule preview as the Queue calendar's week: a week strip with a count per day, and the selected day's posts as the
 * feed's post cards with their times. The card's Confirm (Schedule all N) sits under it.
 */
export function PlanCalendar({ rows, timeZone }: { rows: PlanRow[]; timeZone: string }) {
  const t = useTranslations('chatPanel');
  const locale = useLocale();
  const identity = authorOf(useComposerIdentity());
  const placed = rows.filter((row) => row.ok !== false && row.at);
  const groups = new Map<string, PlanRow[]>();
  for (const row of placed) {
    const day = dayOf(row.at!, timeZone);
    groups.set(day, [...(groups.get(day) ?? []), row]);
  }
  const first = [...groups.keys()].sort()[0] ?? null;
  const [selected, setSelected] = useState<string | null>(first);
  const [weekStart, setWeekStart] = useState<string | null>(first ? weekStartOf(first) : null);
  const [now] = useState(() => Date.now());
  if (!first || !weekStart || !selected) return null;

  const dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const timeFormat = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone });
  const days = Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
  const onDay = (groups.get(selected) ?? []).slice().sort((a, b) => a.at!.localeCompare(b.at!));
  const failed = rows.filter((row) => row.ok === false && row.message);

  return <div className={styles.planCalendar} data-chat-plan-calendar>
    <div className={styles.weekStrip} role="group" aria-label={t('calendar.week')}>
      <Button type="button" variant="ghost" size="S" iconOnly aria-label={t('calendar.previousWeek')} onClick={() => setWeekStart(addDays(weekStart, -7))}>
        <ChevronLeft size={16} aria-hidden="true" />
      </Button>
      {days.map((day) => {
        const count = groups.get(day)?.length ?? 0;
        return <Button key={day} type="button" variant="ghost" size="S" className={styles.weekDay} aria-pressed={day === selected}
          aria-label={t('calendar.dayCount', { day: dayLabel.format(new Date(`${day}T00:00:00Z`)), count })} onClick={() => setSelected(day)}>
          <span>{weekday.format(new Date(`${day}T00:00:00Z`))}</span>
          <strong>{Number(day.slice(8))}</strong>
          {count > 0 ? <span className={styles.dots} aria-hidden="true">{Array.from({ length: Math.min(count, 3) }, (_, index) => <span key={index} />)}</span> : null}
        </Button>;
      })}
      <Button type="button" variant="ghost" size="S" iconOnly aria-label={t('calendar.nextWeek')} onClick={() => setWeekStart(addDays(weekStart, 7))}>
        <ChevronRight size={16} aria-hidden="true" />
      </Button>
    </div>
    <section className={styles.dayDetail} aria-label={dayLabel.format(new Date(`${selected}T00:00:00Z`))}>
      <h4>{dayLabel.format(new Date(`${selected}T00:00:00Z`))}</h4>
      {onDay.length === 0 ? <p className={styles.caption}>{t('calendar.empty')}</p> : onDay.map((row) => <div key={row.post_id} data-chat-post={row.post_id}>
        <GeneratedPostCard id={row.post_id} text={row.text ?? ''} now={now} author={identity} timeLabel={timeFormat.format(new Date(row.at!))} fullText />
      </div>)}
    </section>
    {failed.map((row) => <p key={row.post_id} className={styles.caption} data-chat-schedule-failed>{row.message}</p>)}
  </div>;
}
