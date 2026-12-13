'use client';

import { useEffect, useRef } from 'react';
import { MOTION } from './tokens';
import { prefersReducedMotion, useReveal } from './use-reveal';

const GLYPHS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/**
 * A label that scrambles once on first view: letters cycle and settle left to right within MOTION.scrambleMs.
 * The final text is in the DOM from the start (SSR, no-JS, reduced motion).
 */
export function ScrambleLabel({ text, className, id }: { text: string; className?: string; id?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const { entered } = useReveal(ref, { threshold: 0.3 });

  useEffect(() => {
    const node = ref.current;
    if (!entered || !node || prefersReducedMotion()) return;
    const chars = [...text];
    const start = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const elapsed = now - start;
      if (elapsed >= MOTION.scrambleMs) {
        node.textContent = text;
        return;
      }
      node.textContent = chars
        .map((char, index) => {
          if (char === ' ') return char;
          const settleAt = ((index + 1) / chars.length) * MOTION.scrambleMs;
          return elapsed >= settleAt ? char : GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
        })
        .join('');
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [entered, text]);

  return (
    <p ref={ref} id={id} className={className}>
      {text}
    </p>
  );
}

