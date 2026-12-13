'use client';

import { useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, X } from 'lucide-react';
import { Button } from './button';
import { Modal, useIsPhone } from './modal';
import { Popover } from './popover';
import { SegmentedToggle } from './segmented-toggle';
import { Stepper } from './stepper';
import styles from './duration-picker.module.css';

/**
 * The one duration field of the app (founder spec c106). The field shows the value ("1 day") and opens the picker:
 * presets as a full-width segmented row (1h 6h 1d 3d 7d), then Days, Hours and Minutes shared steppers in one row,
 * then Done (cta, 44px). Desktop: a 340px popover with its own title and close. Phone: the shared Modal bottom sheet
 * (its shared header), sized to its content by the shared Modal default. Every control is a shared primitive; this file owns the layout.
 * The value is minutes; every stepper and preset stays within [min, max], so a step that would leave the range is disabled.
 */

export const DURATION_MIN_MINUTES = 5;
export const DURATION_MAX_MINUTES = 10_080;
/** Presets in minutes: 1 hour, 6 hours, 1 day, 3 days, 7 days. */
export const DURATION_PRESETS: readonly number[] = [60, 360, 1440, 4320, 10080];

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 1440;

export interface DurationPickerProps {
  /** The field's accessible name, for example "Poll length". */
  label: string;
  /** An icon drawn before the value in the trigger (the poll length uses a clock). */
  leadingIcon?: ReactNode;
  /** The duration in minutes. */
  value: number;
  onChange: (minutes: number) => void;
  /** Preset durations in minutes; a preset outside [min, max] is not shown. */
  presets?: readonly number[];
  min?: number;
  max?: number;
}

/** One stepper: its unit in minutes, the digit it shows, and the largest digit (the unit's radix). */
const STEPS = [
  { id: 'days', unitMinutes: MINUTES_PER_DAY, radix: Infinity, digit: (total: number) => Math.floor(total / MINUTES_PER_DAY) },
  { id: 'hours', unitMinutes: MINUTES_PER_HOUR, radix: 24, digit: (total: number) => Math.floor((total % MINUTES_PER_DAY) / MINUTES_PER_HOUR) },
  { id: 'minutes', unitMinutes: 1, radix: 60, digit: (total: number) => total % MINUTES_PER_HOUR },
] as const;

export function DurationPicker({
  label,
  leadingIcon,
  value,
  onChange,
  presets = DURATION_PRESETS,
  min = DURATION_MIN_MINUTES,
  max = DURATION_MAX_MINUTES,
}: DurationPickerProps) {
  const t = useTranslations('ui.durationPicker');
  const phone = useIsPhone();
  const [open, setOpen] = useState(false);

  const text = (minutes: number, short: boolean) => {
    const days = Math.floor(minutes / MINUTES_PER_DAY);
    const hours = Math.floor((minutes % MINUTES_PER_DAY) / MINUTES_PER_HOUR);
    const rest = minutes % MINUTES_PER_HOUR;
    const parts: string[] = [];
    if (days) parts.push(short ? t('dayShort', { count: days }) : t('dayCount', { count: days }));
    if (hours) parts.push(short ? t('hourShort', { count: hours }) : t('hourCount', { count: hours }));
    if (rest) parts.push(short ? t('minuteShort', { count: rest }) : t('minuteCount', { count: rest }));
    return parts.join(' ');
  };

  const canStep = (step: (typeof STEPS)[number], direction: 1 | -1) => {
    const next = value + direction * step.unitMinutes;
    if (direction === 1) return step.digit(value) < step.radix && next <= max;
    return step.digit(value) > 0 && next >= min;
  };

  const shownText = text(value, false);
  const shownPresets = presets.filter((minutes) => minutes >= min && minutes <= max);
  const body = (
    <div className={styles.body}>
      <SegmentedToggle
        fill
        size="L"
        ariaLabel={t('presets')}
        value={String(value)}
        onChange={(next) => onChange(Number(next))}
        options={shownPresets.map((minutes) => ({ value: String(minutes), label: text(minutes, true), ariaLabel: text(minutes, false) }))}
      />
      <div className={styles.custom}>
        <span className={styles.customLabel}>{t('custom')}</span>
        <div className={styles.steppers}>
          {STEPS.map((step) => {
            const name = t(step.id);
            return (
              <Stepper
                key={step.id}
                labelAbove
                className={styles.cell}
                label={name}
                value={step.digit(value)}
                decreaseLabel={t('decrease', { unit: name })}
                increaseLabel={t('increase', { unit: name })}
                canDecrement={canStep(step, -1)}
                canIncrement={canStep(step, 1)}
                onDecrement={() => onChange(value - step.unitMinutes)}
                onIncrement={() => onChange(value + step.unitMinutes)}
              />
            );
          })}
        </div>
      </div>
      <Button variant="cta" size="L" className={styles.done} onClick={() => setOpen(false)}>{t('done')}</Button>
    </div>
  );
  const fieldName = t('fieldLabel', { label, value: shownText });

  if (phone) {
    return (
      <>
        <Button variant="outline" className={styles.trigger} aria-haspopup="dialog" aria-expanded={open} aria-label={fieldName} onClick={() => setOpen(true)}>
          {leadingIcon}
          <span>{shownText}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </Button>
        <Modal open={open} title={label} onClose={() => setOpen(false)}>
          {body}
        </Modal>
      </>
    );
  }
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger render={<Button variant="outline" className={styles.trigger} aria-label={fieldName} />}>
        {leadingIcon}
        <span>{shownText}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Panel side="bottom" align="start" sideOffset={8} collisionPadding={8} layer="workspace" width="wide" aria-label={label}>
        <div className={styles.content}>
          <div className={styles.head}>
            <span className={styles.title}>{label}</span>
            <Button variant="icon" size="S" aria-label={t('close')} onClick={() => setOpen(false)}>
              <X size={16} aria-hidden="true" />
            </Button>
          </div>
          {body}
        </div>
      </Popover.Panel>
    </Popover.Root>
  );
}
