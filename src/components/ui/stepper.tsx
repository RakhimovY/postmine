'use client';

import { Minus, Plus } from 'lucide-react';
import { Button } from './button';
import styles from './stepper.module.css';

/**
 * The one stepper of the app: a joined group `[ − value + ]` with dividers around the value. The caller owns the
 * value, its limits and the labels (every name is passed in, so the copy stays with the feature); minus and plus are
 * the shared icon Buttons, disabled through `canDecrement` / `canIncrement`. `labelAbove` draws `label` as a caption
 * over the group. `onValueChange` makes the value a typed number field (the value is then entered, not only stepped).
 * Styles: `stepper.module.css`; the buttons are the shared Button (`variant="icon"`).
 */
export interface StepperProps {
  /** The value's accessible name, for example "Days" or "Posts per week". */
  label: string;
  /** Draw `label` above the group as a caption. */
  labelAbove?: boolean;
  value: number;
  decreaseLabel: string;
  increaseLabel: string;
  onDecrement: () => void;
  onIncrement: () => void;
  canDecrement: boolean;
  canIncrement: boolean;
  /** Typed entry: the value becomes a number field and reports the typed number (the caller clamps it). */
  onValueChange?: (value: number) => void;
  min?: number;
  max?: number;
  disabled?: boolean;
  /** Placement only (width, flex or grid placement of the whole stepper). */
  className?: string;
}

export function Stepper({
  label,
  labelAbove = false,
  value,
  decreaseLabel,
  increaseLabel,
  onDecrement,
  onIncrement,
  canDecrement,
  canIncrement,
  onValueChange,
  min,
  max,
  disabled = false,
  className,
}: StepperProps) {
  return (
    <div className={className ? `${styles.root} ${className}` : styles.root}>
      {labelAbove ? <span className={styles.label}>{label}</span> : null}
      <div className={styles.group} data-disabled={disabled || undefined}>
        <Button variant="icon" aria-label={decreaseLabel} disabled={disabled || !canDecrement} onClick={onDecrement}>
          <Minus size={16} aria-hidden="true" />
        </Button>
        {onValueChange ? (
          <input
            className={styles.field}
            type="number"
            value={value}
            min={min}
            max={max}
            disabled={disabled}
            aria-label={label}
            onChange={(event) => onValueChange(Number(event.currentTarget.value))}
          />
        ) : (
          <span className={styles.value}>{value}</span>
        )}
        <Button variant="icon" aria-label={increaseLabel} disabled={disabled || !canIncrement} onClick={onIncrement}>
          <Plus size={16} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
