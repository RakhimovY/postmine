'use client';

import { useRef, type ReactNode } from 'react';
import styles from '../blog.module.css';
import { MOTION } from './tokens';
import { useReveal } from './use-reveal';

/**
 * Hand-drawn highlight. `**text**` in MDX is the marker (a strong with a band behind it); `<Mark type="underline">`
 * is the underline. The text is always readable: the mark only reveals, left to right, once when the phrase
 * reaches the middle of the viewport.
 */
export function Highlight({ type = 'marker', children }: { type?: 'marker' | 'underline'; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const { armed, entered } = useReveal(ref, { rootMargin: MOTION.midRootMargin, threshold: 0, armAt: 0.6 });
  const className = `${styles.mark} ${type === 'marker' ? styles.markMarker : styles.markUnderline}`;
  const motion = entered ? 'in' : armed ? 'armed' : undefined;
  if (type === 'marker') {
    return (
      <strong ref={ref} className={className} data-motion={motion}>
        {children}
      </strong>
    );
  }
  return (
    <span ref={ref} className={className} data-motion={motion}>
      {children}
    </span>
  );
}
