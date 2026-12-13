'use client';

import { forwardRef, type ButtonHTMLAttributes, type CSSProperties } from 'react';
import styles from './heat-cell.module.css';

/** What a day cell is: an observed day (`data`), an observed zero, a gap (no data), a future day, a loading placeholder, or a
 *  spacer outside the period (`padding`). Only `data`, `zero`, `gap` and `future` can be interactive; `loading` and `padding` are decorative. */
export type HeatCellState = 'data' | 'zero' | 'gap' | 'future' | 'loading' | 'padding';

export interface HeatCellProps extends ButtonHTMLAttributes<HTMLElement> {
  state: HeatCellState;
  /** Opacity 0 to 1 for an observed day with a count above zero (the heat strength). */
  strength?: number;
  /** Stagger position for the reveal animation (`--i`). */
  index?: number;
  /** Fade in from the skeleton tone in the cell's slot (first load and Period changes). */
  reveal?: boolean;
  /** Month shape: the cell is a box with its day number at the top-left. */
  month?: boolean;
  /** Non-interactive cell (role img, e.g. the All-time months): renders a span. Default is a native button. */
  as?: 'button' | 'span';
  /** Token pass-through only: the consumer sets `--heat-w` and `--heat-h` (cell width and height) on the cell or its container. */
  style?: CSSProperties;
}

/** A heat-map day cell. Interactive cells render a native button (focus, keyboard activation, `aria-disabled`); decorative
 *  states and `as="span"` render a span. Colours come from `--heat-observed` and `--heat-empty`, set by the consumer on its panel. */
export const HeatCell = forwardRef<HTMLElement, HeatCellProps>(function HeatCell(
  { state, strength, index = 0, reveal = false, month = false, as = 'button', className, style, children, ...rest }, ref,
) {
  const decorative = state === 'loading' || state === 'padding';
  const flags = {
    'data-loading': state === 'loading' ? 'true' : undefined,
    'data-padding': state === 'padding' ? '' : undefined,
    'data-future': state === 'future' ? 'true' : undefined,
    'data-gap': state === 'gap' || state === 'future' ? 'true' : state === 'data' || state === 'zero' ? 'false' : undefined,
    'data-zero': state === 'zero' ? 'true' : state === 'data' || state === 'gap' || state === 'future' ? 'false' : undefined,
  };
  const cellStyle = { ...style, '--i': index, ...(strength !== undefined ? { opacity: strength } : {}) } as CSSProperties;
  const classes = [styles.heatCell, state === 'loading' ? 'skel pm-skeleton' : '', className ?? ''].filter(Boolean).join(' ');
  const common = {
    ref: ref as never,
    className: classes,
    'data-shape': month ? 'month' : undefined,
    'data-reveal': reveal ? '' : undefined,
    style: cellStyle,
    ...flags,
    ...rest,
  };
  if (decorative || as === 'span') {
    return <span {...common} aria-hidden={state === 'loading' ? true : undefined}>{children}</span>;
  }
  return <button type="button" {...common}>{children}</button>;
});
