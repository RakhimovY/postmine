'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Plus, Trash2 } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Stepper } from '@/components/ui/stepper';
import { notify } from '@/lib/toast';
import { generateSchedule, naturalizeSchedule } from '@/lib/queue/schedule-model';
import { queueClient, type QueueActivity } from './queue-client';
import type { ScheduleWriter, ScheduleValue } from './schedule-writer';
import { QueueTimePicker, QueueTimezonePicker } from './queue-pickers';
import { QueueActivityGraph } from './activity-graph';
import styles from './queue.module.css';

/** Mounted only while open: candidate and baseline never escape this modal session. */
export function QueueEdit({ writer, value, saving, onClose }: {
  writer: ScheduleWriter; value: ScheduleValue; saving: boolean; onClose(): void;
}) {
  const t = useTranslations('dashboard.queue');
  const locale = useLocale();
  const [candidate, setCandidate] = useState<ScheduleValue | null>(null);
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState(14);
  const [activity, setActivity] = useState<QueueActivity | null>(null);
  const [graphZone, setGraphZone] = useState<string | null>(null);
  const baseline = useRef<ScheduleValue | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The row Add time appended: its time control takes focus as soon as the row is rendered (no extra click).
  const focusRow = useRef<number | null>(null);
  useEffect(() => {
    let active = true;
    queueClient.activity(value.timeZone).then((next) => {
      if (active) { setActivity(next); setGraphZone(value.timeZone); }
    }).catch(() => {
      if (active) {
        setActivity(null); setGraphZone(value.timeZone);
        notify({ type: 'error', title: t('activityFailed'), id: 'queue-activity' });
      }
    });
    return () => { active = false; };
  }, [value.timeZone, t]);

  const edit = (next: ScheduleValue) => {
    if (candidate || busy) return;
    writer.edit(next);
  };
  const addTime = () => {
    // 09:00 unless it is taken: the schedule rejects duplicate times, so the next free whole hour is used.
    const used = new Set(value.rows.map((row) => row.time));
    const hour = Array.from({ length: 24 }, (_, index) => (9 + index) % 24).find((candidate) => !used.has(`${String(candidate).padStart(2, '0')}:00`));
    focusRow.current = value.rows.length;
    edit({ ...value, rows: [...value.rows, { time: `${String(hour ?? 9).padStart(2, '0')}:00`, days: [false, false, false, false, false, false, false] }] });
  };
  useEffect(() => {
    const index = focusRow.current;
    if (index === null) return;
    const trigger = listRef.current?.querySelector<HTMLElement>(`[data-time-row="${index}"] button`);
    if (trigger) { trigger.focus(); focusRow.current = null; }
  });
  const generate = async () => {
    setBusy(true);
    try {
      const saved = await writer.drain();
      baseline.current = saved ?? { rows: [], timeZone: writer.value.timeZone };
      setCandidate({ rows: generateSchedule(graphZone === value.timeZone ? activity?.hours ?? [] : [], count), timeZone: baseline.current.timeZone });
    } catch {
      // The serialized writer names the failure once; no candidate may survive it.
      setCandidate(null); baseline.current = null;
    } finally { setBusy(false); }
  };
  const discard = () => {
    if (baseline.current) writer.showSaved();
    setCandidate(null); baseline.current = null;
  };
  const keep = async () => {
    if (!candidate) return;
    setBusy(true);
    try { await writer.keep(candidate); setCandidate(null); baseline.current = null; }
    catch { setCandidate(null); baseline.current = null; }
    finally { setBusy(false); }
  };
  const displayed = candidate ?? value;
  const days = [t('days.sun'), t('days.mon'), t('days.tue'), t('days.wed'), t('days.thu'), t('days.fri'), t('days.sat')];
  // The full weekday names, from the locale (Intl; no new message keys): the chips' accessible names.
  const longDays = Array.from({ length: 7 }, (_, index) => new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 7 + index))));
  const locked = Boolean(candidate) || busy;
   
  // header); a header chip selects its whole weekday column. The data is the same rows the weekly table held: { time, days[7] }.
  return <Modal open title={t('editTitle')} size="lg" onClose={() => { if (busy) return; discard(); onClose(); }}>
    <div className={styles.editBody} aria-busy={saving || undefined}>
      <div ref={listRef} className={styles.timeList} role="group" aria-label={t('weeklySchedule')}>
        <div className={styles.timeHead}>
          <span aria-hidden />
          {days.map((day, index) => {
            const all = displayed.rows.length > 0 && displayed.rows.every((row) => row.days[index]);
            return <label key={day} className={styles.weekHead} title={t('selectDay', { day })}>
              <input type="checkbox" className="sr-only" checked={all} disabled={locked || displayed.rows.length === 0} aria-label={t('selectDay', { day })}
                onChange={() => edit({ ...value, rows: value.rows.map((row) => ({ ...row, days: row.days.map((enabled, weekday) => weekday === index ? !all : enabled) })) })} />
              {day}
            </label>;
          })}
          <span aria-hidden />
        </div>
        {displayed.rows.map((row, rowIndex) => <div key={rowIndex} className={styles.timeRow} data-time-row={rowIndex}>
          <QueueTimePicker value={row.time} disabled={locked} onChange={(time) => edit({ ...value, rows: value.rows.map((item, index) => index === rowIndex ? { ...item, time } : item) })} />
          <div className={styles.dayChips}>{days.map((day, weekday) => <label key={day} className={styles.dayChip} title={longDays[weekday]}>
            <input type="checkbox" className="sr-only" checked={row.days[weekday]} disabled={locked} aria-label={`${row.time} ${longDays[weekday]}`}
              onChange={(event) => edit({ ...value, rows: value.rows.map((item, index) => index === rowIndex ? { ...item, days: item.days.map((enabled, dayIndex) => dayIndex === weekday ? event.target.checked : enabled) } : item) })} />
            <span className={styles.dayShort} aria-hidden>{Array.from(day)[0]}</span><span className={styles.dayLong}>{day}</span>
          </label>)}</div>
          <button type="button" className={styles.rowDelete} aria-label={t('removeRow', { time: row.time })} disabled={locked} onClick={() => edit({ ...value, rows: value.rows.filter((_, index) => index !== rowIndex) })}><Trash2 size={16} aria-hidden /></button>
        </div>)}
      </div>
      <div className={styles.addRow}>
        <Button variant="link" disabled={locked} onClick={addTime}><Plus size={16} aria-hidden />{t('addTime')}</Button>
      </div>
      <div className={styles.naturalRow}>
        <button type="button" className={styles.naturalize} title={t('naturalizeHint')} disabled={locked || value.rows.length === 0} onClick={() => {
          try { edit({ ...value, rows: naturalizeSchedule(value.rows) }); }
          catch (error) { notify({ type: 'error', title: t('saveFailed'), description: error instanceof Error ? error.message : t('saveFailed') }); }
        }}>{t('naturalize')}</button>
      </div>
      <hr className={styles.editDivider} />
      <div className={styles.editSection}>
        <QueueActivityGraph activity={activity} loading={graphZone !== value.timeZone} />
        <div className={styles.generate}>
          <div className={styles.generateRow}>
            <button type="button" className={styles.generateButton} disabled={locked} aria-busy={busy || undefined} onClick={() => void generate()}>{t('generate')}</button>
            <Stepper
              label={t('postsPerWeek')}
              value={count}
              decreaseLabel={t('decrease')}
              increaseLabel={t('increase')}
              min={1}
              max={50}
              disabled={locked}
              canDecrement={count > 1}
              canIncrement={count < 50}
              onDecrement={() => setCount(count - 1)}
              onIncrement={() => setCount(count + 1)}
              onValueChange={(next) => setCount(Math.min(50, Math.max(1, Math.trunc(next) || 1)))}
            />
            <span className={styles.generateHint}>{t('generateHint')}</span>
          </div>
        </div>
      </div>
      {candidate ? <div className={styles.candidateActions}>
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={discard}>{t('discard')}</button>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy} aria-busy={busy || undefined} onClick={() => void keep()}>{t('keepChanges')}</button>
      </div> : null}
      <hr className={styles.editDivider} />
      <div className={styles.zoneRow}>
        <h3>{t('timezoneLabel')}</h3>
        <QueueTimezonePicker value={displayed.timeZone} presentation="account" disabled={locked} onChange={(timeZone) => edit({ ...value, timeZone })} />
      </div>
    </div>
  </Modal>;
}
