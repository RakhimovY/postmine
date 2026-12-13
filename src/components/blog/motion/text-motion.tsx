'use client';

import { Children, cloneElement, Fragment, isValidElement, useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import styles from '../blog.module.css';
import { MOTION } from './tokens';
import { prefersReducedMotion, useReveal } from './use-reveal';

/**
 * Words of a text run as spans. The spans carry the full text once (no hidden copy), and the spaces stay as
 * text nodes, so the text reads and wraps exactly as it is written.
 */
function wordSpans(text: string, className: string, offset = 0) {
  return text.split(' ').map((word, index) => (
    <Fragment key={index}>
      {index > 0 ? ' ' : null}
      <span className={className} style={{ '--i': offset + index } as CSSProperties}>
        {word}
      </span>
    </Fragment>
  ));
}

/**
 * Dek under the H1: each word fades, blurs and rises into place, 450ms per word with a 25ms stagger, starting
 * with the H1 sweep. The text is in the DOM once; the motion is transform and opacity only (no layout shift).
 */
export function DekWords({ text }: { text: string }) {
  return <>{wordSpans(text, styles.dekWord)}</>;
}

/** H2: the heading's words rise in, staggered, once. Above the fold the heading renders final at once. */
export function RevealHeading({ id, text }: { id: string; text: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const { armed, entered } = useReveal(ref, { rootMargin: MOTION.revealRootMargin, threshold: 0, armAt: 0.85 });
  return (
    <h2 ref={ref} id={id} className={styles.h2} data-motion={entered ? 'in' : armed ? 'armed' : undefined}>
      {wordSpans(text, styles.word)}
    </h2>
  );
}

/**
 * Pull quote: each word goes from 15% to full opacity, and loses a 4px blur, as the quote scrolls up through
 * the viewport. Scroll-linked by design; text is readable at 15%. Reduced motion shows every word at once.
 */
export function PullQuote({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLQuoteElement>(null);
  const parts = Children.toArray(children);
  const texts = parts.map((part) => (isValidElement<{ children?: ReactNode }>(part) && typeof part.props.children === 'string' ? part.props.children : null));
  const offsets: number[] = [];
  let total = 0;
  for (const text of texts) {
    offsets.push(total);
    if (text !== null) total += text.split(' ').length;
  }
  const nodes = parts.map((part, i) => {
    const text = texts[i];
    if (text === null || !isValidElement(part)) return part;
    return cloneElement(part, undefined, wordSpans(text, styles.word, offsets[i]));
  });

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const top = node.getBoundingClientRect().top;
      const progress = prefersReducedMotion() ? 1 : Math.min(1, Math.max(0, (window.innerHeight * 0.9 - top) / (window.innerHeight * 0.5)));
      node.style.setProperty('--p', String(progress));
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <blockquote ref={ref} style={{ '--n': total } as CSSProperties}>
      {nodes}
    </blockquote>
  );
}
