'use client';

import { useState } from 'react';
import styles from '../blog.module.css';

type Side = 'before' | 'after';

/**
 * Before and after as text. One pane is focused and sharp; the other is blurred, except the lines that differ
 * from it, which stay sharp. Hover, click or keyboard focus moves the focus. Both panes' text is in the DOM.
 */
export function Compare({ before, after, labels = { before: 'Generic', after: 'With one detail' } }: { before: string; after: string; labels?: { before: string; after: string } }) {
  const [focus, setFocus] = useState<Side>('after');
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const changedBefore = new Set(beforeLines.filter((line) => !afterLines.includes(line)));
  const changedAfter = new Set(afterLines.filter((line) => !beforeLines.includes(line)));
  return (
    <div className={styles.comparison} data-blog-block="compare">
      <Pane label={labels.before} lines={beforeLines} changed={changedBefore} active={focus === 'before'} onFocus={() => setFocus('before')} />
      <span className={styles.compareVs} aria-hidden="true">
        VS
      </span>
      <Pane label={labels.after} lines={afterLines} changed={changedAfter} active={focus === 'after'} onFocus={() => setFocus('after')} />
    </div>
  );
}

function Pane({ label, lines, changed, active, onFocus }: { label: string; lines: string[]; changed: Set<string>; active: boolean; onFocus: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={active}
      className={`${styles.comparePane} ${active ? styles.comparePaneOn : ''}`}
      onMouseEnter={onFocus}
      onClick={onFocus}
      onFocus={onFocus}
    >
      <p className={styles.compareLabel}>{label}</p>
      {lines.map((line, index) => (
        <p key={index} className={changed.has(line) ? styles.compareLineChanged : styles.compareLine}>
          {line || '\u00a0'}
        </p>
      ))}
    </div>
  );
}
