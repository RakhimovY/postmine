'use client';

import { useRef, type ReactNode } from 'react';
import styles from '../blog.module.css';
import { MOTION } from './tokens';
import { useReveal } from './use-reveal';

/**
 * `<Mark>` in MDX: a hand-drawn underline. The text is always readable: the mark only reveals, left to right, once
 * when the phrase reaches the middle of the viewport.
 */
export function Highlight({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const { armed, entered } = useReveal(ref, { rootMargin: MOTION.midRootMargin, threshold: 0, armAt: 0.6 });
  return (
    <span ref={ref} className={`${styles.mark} ${styles.markUnderline}`} data-motion={entered ? 'in' : armed ? 'armed' : undefined}>
      {children}
    </span>
  );
}
