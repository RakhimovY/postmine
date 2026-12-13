'use client';

import { useFormatter } from 'next-intl';
import { Hint } from '@/components/ui/tooltip';
import styles from './composer.module.css';

const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;



export function CharCounter({ length, limit, note }: { length: number; limit: number; note?: string }) {
  const format = useFormatter();
  const left = limit - length;
  const tone = left < 0 ? 'over' : left <= 20 ? 'near' : 'ok';
  const progress = Math.min(length, limit) / limit;
  const text = `${format.number(length)} / ${format.number(limit)}`;
  return (
    <Hint label={note ? `${text}. ${note}` : text} toggle>
      <span tabIndex={0} role="img" aria-label={text} className={styles.charCounter} data-tone={tone} data-composer-ring={tone}>
        <span className={styles.ringBox} data-composer-ring-box data-tone={tone}>
          {left > -10 ? <svg className={styles.ring} data-tone={tone} viewBox="0 0 20 20" aria-hidden="true">
            <circle className={styles.ringTrack} cx={10} cy={10} r={RADIUS} fill="none" strokeWidth={2} />
            <circle
              className={styles.ringValue}
              cx={10}
              cy={10}
              r={RADIUS}
              fill="none"
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray={CIRCUMFERENCE}
              strokeDashoffset={CIRCUMFERENCE * (1 - progress)}
            />
          </svg> : null}
          {tone === 'ok' ? null : <span className={styles.ringCount} aria-hidden="true">{format.number(left)}</span>}
        </span>
      </span>
    </Hint>
  );
}
