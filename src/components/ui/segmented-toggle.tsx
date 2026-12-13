'use client';

/**
 * SegmentedToggle - the one shared 2+ option mode switch (DESIGN.md UXR-10, "Design system inventory").
 * Every mode switch (Mobile/Desktop, RU/EN, Top/Latest, billing plans, calendar Month/Week, x-analytics
 * modes, draft variants) renders this control; no feature keeps its own toggle markup or CSS. Options carry
 * text or icon labels (`label`). Sizes: `M` (34px) and `S` (28px), the same on phone and desktop.
 * `variant="accent"` paints the selected segment in the solid action colour. role=radiogroup of radio buttons
 * (aria-checked, roving tabindex): ArrowLeft/ArrowRight/Home/End move and select. Generic over the string value type.
 * Styles: `.seg-toggle*` in globals.css. `fill` spreads equal-width segments across the whole track (one row that shrinks with its container).
 */

import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  /** Accessible name when `label` is a bare glyph/abbreviation (e.g. "RU"); else falls back to label. */
  ariaLabel?: string;
  /** Element id of this segment, for a tabpanel to reference with aria-labelledby. */
  id?: string;
  /** Id of the panel this segment controls (aria-controls). */
  controls?: string;
  /** The segment's content failed to prepare; marks the segment with data-failed for error styling. */
  failed?: boolean;
}

export function SegmentedToggle<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  disabled = false,
  className,
  variant = 'default',
  size = 'M',
  pending,
  busy = false,
  fill = false,
}: {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
  /** `accent` paints the selected segment in the solid action colour (Feeds Top/Latest). */
  variant?: 'default' | 'accent';
  size?: 'S' | 'M' | 'L';
  /**
   * The option value that is CURRENTLY resolving a network call. That segment shows an inline spinner
   * (its label goes transparent) so a click gives immediate feedback. Omit for instant callers.
   */
  pending?: T;
  /** Sets aria-busy on the tablist while a switch is in flight. */
  busy?: boolean;
  /** Equal-width segments spread across the whole track (one row that shrinks with its container). */
  fill?: boolean;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(0, options.findIndex((opt) => opt.value === value));
  const rootClass = ['seg-toggle', `seg-toggle-${size}`, variant === 'accent' && 'seg-toggle-accent', fill && 'seg-toggle-fill', className]
    .filter(Boolean)
    .join(' ');

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || options.length === 0) return;
    const last = options.length - 1;
    let next: number;
    if (event.key === 'ArrowRight') next = selectedIndex === last ? 0 : selectedIndex + 1;
    else if (event.key === 'ArrowLeft') next = selectedIndex === 0 ? last : selectedIndex - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = last;
    else return;
    event.preventDefault();
    onChange(options[next].value);
    refs.current[next]?.focus();
  };

  return (
    <div className={rootClass} role="radiogroup" aria-label={ariaLabel} aria-busy={busy || undefined} onKeyDown={onKeyDown}>
      {options.map((opt, index) => {
        const selected = value === opt.value;
        const isPending = pending === opt.value;
        const optionClass = ['seg-toggle-option', selected && 'is-active', isPending && 'is-pending'].filter(Boolean).join(' ');
        return (
          <button
            key={opt.value}
            ref={(node) => { refs.current[index] = node; }}
            id={opt.id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-controls={opt.controls}
            aria-label={opt.ariaLabel}
            aria-busy={isPending || undefined}
            tabIndex={selected ? 0 : -1}
            data-failed={opt.failed || undefined}
            className={optionClass}
            disabled={disabled}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
