'use client';

import { Info } from 'lucide-react';
import { Hint } from './tooltip';
import styles from './info-hint.module.css';



export function InfoHint({ label, name = label, side = 'top' }: { label: string; name?: string; side?: 'top' | 'right' | 'bottom' | 'left' }) {
  return <Hint label={label} side={side} toggle>
    <button type="button" className={styles.info} aria-label={name}>
      <Info size={16} aria-hidden="true" />
    </button>
  </Hint>;
}
