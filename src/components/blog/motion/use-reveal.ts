'use client';

import { useEffect, useState, type RefObject } from 'react';

type RevealOptions = {
  /** Trigger zone, e.g. '0px 0px -15% 0px' fires when the node is in the top 85% of the viewport. */
  rootMargin?: string;
  threshold?: number;
  /** Armed (pre-state hidden) only when the node starts below this fraction of the viewport height. */
  armAt?: number;
};

/** The one reduced-motion guard for the blog. Every block reads it through useReveal or this helper. */
export function prefersReducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * The one IntersectionObserver trigger for blog motion. `armed`: the node starts below `armAt` and can be
 * observed, so its pre-state applies. Without IntersectionObserver, or with reduced motion, nothing arms and
 * `entered` is true at once, so the final state shows. `entered` stays true after the trigger zone is
 * reached. Nothing is removed from the DOM.
 */
export function useReveal(ref: RefObject<HTMLElement | null>, { rootMargin = '0px', threshold = 0.3, armAt = 1 }: RevealOptions = {}) {
  const [armed, setArmed] = useState(false);
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (prefersReducedMotion() || !('IntersectionObserver' in window)) {
      const frame = requestAnimationFrame(() => setEntered(true));
      return () => cancelAnimationFrame(frame);
    }
    if (node.getBoundingClientRect().top > window.innerHeight * armAt) setArmed(true);
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setEntered(true);
          observer.disconnect();
        }
      },
      { rootMargin, threshold },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, rootMargin, threshold, armAt]);
  return { armed, entered };
}
