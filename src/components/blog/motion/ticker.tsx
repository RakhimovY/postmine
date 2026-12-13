'use client';

import { useEffect, useRef } from 'react';
import { animate } from 'motion';
import styles from '../blog.module.css';
import { MOTION } from './tokens';
import { prefersReducedMotion, useReveal } from './use-reveal';

/** Keeps the decimals of the authored value: 0.4 -> "0.4", 1200 -> "1,200". */
export function formatTicker(value: number, decimals: number) {
  return value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/**
 * A number that counts up once, in MOTION.countMs, when MOTION.countThreshold of it is visible. The final text
 * sits in a hidden sizer, so the width is reserved and the digits never jump. Reduced motion shows the final value.
 */
export function NumberTicker({ value, decimals = 0, prefix = '', suffix = '' }: { value: number; decimals?: number; prefix?: string; suffix?: string }) {
  const root = useRef<HTMLSpanElement>(null);
  const number = useRef<HTMLSpanElement>(null);
  const { entered } = useReveal(root, { threshold: MOTION.countThreshold });
  const final = formatTicker(value, decimals);

  useEffect(() => {
    if (!entered || !number.current) return;
    const node = number.current;
    if (prefersReducedMotion()) {
      node.textContent = final;
      return;
    }
    const controls = animate(0, value, {
      duration: MOTION.countMs / 1000,
      ease: 'easeOut',
      onUpdate: (current) => {
        node.textContent = formatTicker(current, decimals);
      },
    });
    return () => controls.stop();
  }, [entered, value, decimals, final]);

  return (
    <span ref={root} className={styles.ticker}>
      {prefix}
      <span className={styles.tickerBox} data-final={final}>
        <span ref={number}>{entered ? '' : final}</span>
      </span>
      {suffix}
    </span>
  );
}
