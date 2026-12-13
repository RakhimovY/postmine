'use client';

import { useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import { Button } from './button';
import { Hint } from './tooltip';
import styles from './preset-chip.module.css';

type PresetChipBase = {
  label: string;
  selected: boolean;
  disabled?: boolean;
  onClick?: () => void;
};



export type PresetChipProps = (PresetChipBase & { variant?: 'default'; tooltip: string }) | (PresetChipBase & { variant: 'plain'; tooltip?: undefined });

export function PresetChip(props: PresetChipProps) {
  const { label, selected, disabled, onClick } = props;
  const t = useTranslations('ui');
  const ariaLabel = t(selected ? 'deselectPreset' : 'selectPreset', { label });
  if (props.variant === 'plain') {
    return (
      <button type="button" className={styles.plain} aria-pressed={selected} aria-label={ariaLabel} disabled={disabled} onClick={onClick}>
        <span className={styles.plainLabel}>{label}{selected ? <Check size={14} aria-hidden="true" /> : null}</span>
      </button>
    );
  }
  return (
    <Hint label={props.tooltip}>
      <Button type="button" variant="ghost" className={styles.chip}
        aria-pressed={selected} aria-label={ariaLabel}
        disabled={disabled} onClick={onClick}>
        <span aria-hidden="true">{selected ? '✓' : '+'}</span>
        {label}
      </Button>
    </Hint>
  );
}
