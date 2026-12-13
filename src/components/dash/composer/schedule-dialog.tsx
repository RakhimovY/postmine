'use client';

import { ArrowRight } from 'lucide-react';
import { Appointment01Icon } from '@/components/ui/appointment-01-icon';
import { useTranslations } from 'next-intl';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Modal } from '@/components/ui/modal';
import { offsetLabel } from '../posts-workspace/calendar/plan-display';
import { QueueTimezonePicker } from '../queue/queue-pickers';
import type { ComposerDstCandidate, ComposerScheduleTarget } from './composer-client';
import { ScheduleSlotList } from './schedule-slots';
import { parseScheduleTime } from './schedule-time';
import type { ComposerController, ScheduleOutcome } from './use-composer';
import styles from './composer.module.css';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';

/** "Coordinated Universal Time (UTC)" - the zone's long name and short abbreviation. */
function zoneTitle(timeZone: string): string {
  const name = (style: 'long' | 'short') => new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: style })
    .formatToParts(new Date()).find((part) => part.type === 'timeZoneName')?.value ?? timeZone;
  return `${name('long')} (${name('short')})`;
}



export function ScheduleDialog({ open, title, timeZone, nextSlotLabel, queue, onTimeZoneChange, onClose, onSubmit }: {
  open: boolean;
  title: string;
  timeZone: string;
  nextSlotLabel: string | null;
  /** F6b: the session controller whose saved queue slots "View queue time slots" lists inline. */
  queue?: ComposerController;
  onTimeZoneChange: (timeZone: string) => void;
  onClose: () => void;
  onSubmit: (target: ComposerScheduleTarget) => Promise<ScheduleOutcome>;
}) {
  const t = useTranslations('dashboard.composer.schedule');
  const id = useId();
  const [text, setText] = useState('');
  const [slotsOpen, setSlotsOpen] = useState(false);
  const [chosenAt, setChosenAt] = useState<string | null>(null);
  const [dst, setDst] = useState<{ generation: number; candidates: ComposerDstCandidate[]; chosen: number | null } | null>(null);
  const [busy, setBusy] = useState<'next' | 'at' | null>(null);
  const [scope, setScope] = useState({ open, timeZone });
  if (scope.open !== open || scope.timeZone !== timeZone) {
    setScope({ open, timeZone });
    setDst(null);
    setChosenAt(null);
    if (!open) { setText(''); setSlotsOpen(false); }
  }
  const parsed = parseScheduleTime(text, timeZone);
  /** A picked slot fills the time with the mock's wording, read back by the same parser. */
  const pickSlot = (at: string) => {
    if (submitting.current) return;
    invalidate();
    setChosenAt(at);
    setText(new Intl.DateTimeFormat('en-US', {
      timeZone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(at)).replace(/(\d{4}), /, '$1 '));
  };
  const generation = useRef(0);
  const submitting = useRef(false);
  const committedForm = useRef({ open, timeZone, text });
  useLayoutEffect(() => {
    committedForm.current = { open, timeZone, text };
  }, [open, timeZone, text]);
  useLayoutEffect(() => {
    generation.current += 1;
  }, [open, timeZone]);
  useLayoutEffect(() => () => { generation.current += 1; }, []);

  const invalidate = () => { generation.current += 1; setDst(null); };
  const close = () => { invalidate(); onClose(); };
  const changeZone = (zone: string) => {
    if (submitting.current) return;
    invalidate();
    onTimeZoneChange(zone);
  };

  const submit = async (target: ComposerScheduleTarget, kind: 'next' | 'at') => {
    if (submitting.current || !open) return;
    submitting.current = true;
    const sentGeneration = generation.current;
    const sentForm = committedForm.current;
    setBusy(kind);
    try {
      // The controller still settles every acknowledged mutation (and toasts a refusal);
      // only this dialog's UI is fenced.
      const outcome = await onSubmit(target);
      const current = committedForm.current;
      if (generation.current !== sentGeneration || !current.open
        || current.timeZone !== sentForm.timeZone || current.text !== sentForm.text) return;
      if (outcome.kind === 'dst') setDst({ generation: sentGeneration, candidates: outcome.candidates, chosen: null });
      else if (outcome.kind === 'done') close();
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  };

  const submitAt = () => {
     
    const now = parseScheduleTime(text, timeZone);
    if (now.kind !== 'ok') return;
    void submit({
      mode: 'at',
      localDate: now.localDate,
      localTime: now.localTime,
      timeZone,
      ...(dst?.generation === generation.current && dst.chosen !== null ? { selectedOffsetMinutes: dst.chosen } : {}),
    }, 'at');
  };

  return (
    <Modal open={open} title={title} onClose={close} closeLabel={t('close')} size="md" className={styles.scheduleDialog}>
      <div className={styles.scheduleZone} data-composer-schedule-zone>
        <QueueTimezonePicker value={timeZone} disabled={busy !== null} onChange={changeZone} presentation="schedule"
          trigger={{ text: t('timezone', { zone: zoneTitle(timeZone) }), className: styles.scheduleZoneTrigger }} />
      </div>
      <div className={styles.scheduleBody} data-composer-schedule-dialog>
        <Button
          variant="outline"
          className={styles.nextSlotRow}
          disabled={busy !== null || !nextSlotLabel}
          loading={busy === 'next'}
          onClick={() => void submit({ mode: 'next', displayTimezone: timeZone }, 'next')}
          data-composer-next-slot
        >
          <span>{t('useNextSlot')}</span>
          <span className={styles.nextSlotWhen}><span>{nextSlotLabel ?? <Skeleton className={styles.nextSlotPending} />}</span><ArrowRight size={18} aria-hidden="true" /></span>
        </Button>
        <div className={styles.divider} data-composer-divider-row><span className={styles.dividerLine} /><span>{t('orPick')}</span><span className={styles.dividerLine} /></div>
        <div className={styles.pickField}>
          <input
            id={`${id}-time`}
            type="text"
            className={styles.pickInput}
            value={text}
            placeholder={t('placeholder')}
            aria-label={t('time')}
            aria-invalid={parsed.kind === 'past' || undefined}
            aria-describedby={parsed.kind === 'past' ? `${id}-past` : undefined}
            onChange={(event) => { invalidate(); setChosenAt(null); setText(event.currentTarget.value); }}
            onKeyDown={(event) => { if (event.key === 'Enter') submitAt(); }}
            data-composer-schedule-input
          />
          {parsed.kind === 'ok' ? (
            <div className={styles.slotPreview} data-composer-schedule-preview>
              <span className={styles.slotPreviewDot} aria-hidden="true" />
              <span>{t('willSchedule', { label: parsed.label })}</span>
            </div>
          ) : parsed.kind === 'past' ? (
            <p id={`${id}-past`} className={styles.fieldHint}>{t('past')}</p>
          ) : null}
        </div>
        {queue ? (
          <button type="button" className={styles.viewQueueSlots} aria-expanded={slotsOpen} onClick={() => setSlotsOpen((value) => !value)}
            data-composer-view-queue-slots>
            <span>{t('viewQueueSlots')}</span>
            <Appointment01Icon size={16} />
          </button>
        ) : null}
        {queue && slotsOpen ? <ScheduleSlotList composer={queue} timeZone={timeZone} chosenAt={chosenAt} onPick={pickSlot} /> : null}
        {dst ? (
          <fieldset className={styles.dstChoices} data-composer-dst>
            <legend>{t('dstTitle')}</legend>
            {dst.candidates.map((candidate) => (
              <label key={candidate.offsetMinutes} className={styles.dstChoice}>
                <input
                  type="radio"
                  name={`${id}-dst`}
                  checked={dst.chosen === candidate.offsetMinutes}
                  disabled={busy !== null}
                  onChange={() => { if (!submitting.current) setDst({ ...dst, chosen: candidate.offsetMinutes }); }}
                />
                {t('dstOption', { offset: offsetLabel(candidate.offsetMinutes), utc: new Date(candidate.instantUtc).toISOString().slice(11, 16) })}
              </label>
            ))}
          </fieldset>
        ) : null}
        {parsed.kind === 'ok' ? (
          <div className={styles.scheduleAction}>
            <Button
              variant="primary"
              className={styles.scheduleSubmit}
              aria-busy={busy === 'at' || undefined}
              disabled={busy !== null || (dst !== null && dst.chosen === null)}
              onClick={submitAt}
              data-composer-schedule-at
            >
              <span>{t('submit')}</span>
            </Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
