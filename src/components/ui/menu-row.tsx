'use client';

import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import styles from './menu-row.module.css';



export function MenuRow({ selected = false, onSelect, trailing, trailingIcon, disabled = false, children }: {
  selected?: boolean;
  onSelect: () => void;
  trailing?: ReactNode;
  trailingIcon?: ReactNode;
  disabled?: boolean;
  children: ReactNode;
}) {
  return <div className={styles.row}>
    <button type="button" className={styles.choice} disabled={disabled} aria-current={selected ? 'true' : undefined} onClick={onSelect}>
      <span>{children}</span>{selected ? <Check size={14} aria-hidden="true" /> : null}{trailingIcon}
    </button>
    {trailing}
  </div>;
}
