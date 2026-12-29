'use client';

import { useContext } from 'react';
import { Info } from 'lucide-react';
import { Hint } from './tooltip';
import { InfoHintSide, type HintSide } from './info-hint-side';
import styles from './info-hint.module.css';

export function InfoHint({ label, name = label, side }: { label: string; name?: string; side?: HintSide }) {
  const inherited = useContext(InfoHintSide);
  return <Hint label={label} side={side ?? inherited} toggle>
    <button type="button" className={styles.info} aria-label={name}>
      <Info size={16} aria-hidden="true" />
    </button>
  </Hint>;
}
