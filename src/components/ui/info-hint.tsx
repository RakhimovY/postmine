'use client';

import { createContext, useContext } from 'react';
import { Info } from 'lucide-react';
import { Hint } from './tooltip';
import styles from './info-hint.module.css';

type Side = 'top' | 'right' | 'bottom' | 'left';
/** The side a hint opens on when it names none. The landing opens a plan's hints below the icon, clear of the plan's button. */
export const InfoHintSide = createContext<Side>('top');

export function InfoHint({ label, name = label, side }: { label: string; name?: string; side?: Side }) {
  const inherited = useContext(InfoHintSide);
  return <Hint label={label} side={side ?? inherited} toggle>
    <button type="button" className={styles.info} aria-label={name}>
      <Info size={16} aria-hidden="true" />
    </button>
  </Hint>;
}
