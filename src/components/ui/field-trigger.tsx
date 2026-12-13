'use client';

import type { ButtonHTMLAttributes, ReactNode } from 'react';
import styles from './field-trigger.module.css';

/**
 * FieldTrigger: a field that looks like an input and acts as a button (the collapsed reply field: pill, 40px, the
 * placeholder text on its leading edge; a click or focus opens the real field). It is a button element, so it keeps the
 * button semantics; its width and margin are placement and come from the parent. DESIGN.md "FieldTrigger".
 */
export interface FieldTriggerProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'type'> {
  /** The placeholder text on the field's leading edge. */
  children: ReactNode;
  className?: string;
}

export function FieldTrigger({ children, className, ...props }: FieldTriggerProps) {
  return <button type="button" className={[styles.trigger, className].filter(Boolean).join(' ')} {...props}>{children}</button>;
}
