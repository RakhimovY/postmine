'use client';

import { Popover } from '@base-ui/react/popover';
import { ChevronDown, Globe } from 'lucide-react';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useModalScope } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import zones from './timezones.json';
import styles from './queue.module.css';

/**
 * Shared between the first List day, Edit Queue, Account General and the Composer schedule
 * dialog; portal elevation follows its trigger. `schedule` renders the caller's text trigger.
 */
export function QueueTimezonePicker({ value, disabled = false, presentation = 'queue', trigger, onChange }: {
  value: string; disabled?: boolean; presentation?: 'queue' | 'account' | 'schedule' | 'inline';
  /** `schedule` only: the trigger's text and class (the mock's "All times in ..." line). */
  trigger?: { text: string; className: string };
  onChange(value: string): void;
}) {
  const t = useTranslations('dashboard.queue');
  const inModal = useModalScope();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const choices = zones.some((zone) => zone.value === value) ? zones : [{ value, label: value.replaceAll('_', ' ') }, ...zones];
  const label = choices.find((zone) => zone.value === value)?.label ?? value;
  return <Popover.Root open={open} onOpenChange={(next) => { setOpen(next); if (next) setSearch(''); }}>
    {presentation === 'schedule' && trigger
      ? <Popover.Trigger className={trigger.className} disabled={disabled}>
        <span>{trigger.text}</span>
        <ChevronDown size={14} aria-hidden />
      </Popover.Trigger>
      : presentation === 'account'
      // Approved Account mock: globe, zone label, its short UTC offset and the chevron in a bordered field.
      ? <Popover.Trigger className={`btn ${styles.zoneField}`} disabled={disabled} aria-label={t('timezone')}>
        <Globe size={16} aria-hidden /><span>{label}</span><small>{zoneOffset(value, 'shortOffset')}</small>
        <ChevronDown size={14} aria-hidden />
      </Popover.Trigger>
      : presentation === 'inline'
        // Approved Queue mock: `button.ml-2.text-xs.opacity-60` "(UTC)" next to the first day label.
        ? <Popover.Trigger className={styles.zoneInline} disabled={disabled} aria-label={t('timezone')}>({value})</Popover.Trigger>
        : <Popover.Trigger className={`btn btn-ghost btn-sm ${styles.zoneTrigger}`} disabled={disabled} aria-label={t('timezone')}>
        {label}
        <ChevronDown size={14} aria-hidden />
      </Popover.Trigger>}
    <Popover.Portal>
      <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={12} className={styles.popupLayer} data-modal-popup={inModal || undefined}>
        <Popover.Popup className={`${styles.popup} ${styles.timezonePopup}`} aria-label={t('timezone')}>
          <input className={`input ${styles.zoneSearch}`} value={search} onChange={(event) => setSearch(event.target.value)} aria-label={t('searchTimezone')} placeholder={t('searchTimezone')} />
          <div role="listbox" aria-label={t('timezone')} className={styles.zoneOptions}>
            {choices.filter((zone) => `${zone.label} ${zone.value}`.toLowerCase().includes(search.toLowerCase())).map((zone) => {
              const offset = zoneOffset(zone.value, 'longOffset');
              return <button type="button" key={zone.value} role="option" aria-selected={zone.value === value} className={styles.zoneOption} onClick={() => { onChange(zone.value); setOpen(false); }}>
                <span>{zone.label}</span><small>{zone.value}</small><span>{offset}</span>
              </button>;
            })}
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

function zoneOffset(timeZone: string, timeZoneName: 'longOffset' | 'shortOffset'): string {
  return new Intl.DateTimeFormat('en', { timeZone, timeZoneName }).formatToParts(new Date())
    .find((part) => part.type === 'timeZoneName')!.value.replace('GMT', 'UTC');
}

export function QueueTimePicker({ value, disabled = false, onChange }: {
  value: string; disabled?: boolean; onChange(value: string): void;
}) {
  const t = useTranslations('dashboard.queue');
  const inModal = useModalScope();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(value);
  return <Popover.Root open={open} onOpenChange={(next) => { setOpen(next); if (next) setPending(value); }}>
    <Popover.Trigger className={styles.timeTrigger} disabled={disabled} aria-label={t('editTime', { time: value })}>{value}</Popover.Trigger>
    <Popover.Portal><Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={12} className={styles.popupLayer} data-modal-popup={inModal || undefined}>
      <Popover.Popup className={`${styles.popup} ${styles.timePopup}`} aria-label={t('time')}>
        <div className={styles.timeColumns}>
          {[24, 60].map((size, column) => <div key={column} role="group" aria-label={column === 0 ? t('hour') : t('minute')}>
            {Array.from({ length: size }, (_, index) => {
              const label = String(index).padStart(2, '0');
              return <button type="button" key={label} aria-pressed={pending.split(':')[column] === label} onClick={() => setPending(column === 0 ? `${label}:${pending.slice(3)}` : `${pending.slice(0, 2)}:${label}`)}>{label}</button>;
            })}
          </div>)}
        </div>
        <Button type="button" variant="primary" size="S" className={styles.timeApply} onClick={() => { onChange(pending); setOpen(false); }}>{t('apply')}</Button>
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>;
}
