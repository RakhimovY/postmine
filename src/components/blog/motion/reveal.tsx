'use client';

import { useRef, type ComponentPropsWithoutRef, type ElementType, type ReactNode } from 'react';
import { MOTION } from './tokens';
import { useReveal } from './use-reveal';

type RevealProps<T extends ElementType> = {
  as?: T;
  children: ReactNode;
  /** Armed (pre-state) when the element starts below the top of the viewport; set false for above-fold-only effects. */
  armAt?: number;
} & Omit<ComponentPropsWithoutRef<T>, 'children'>;

/**
 * The shared wrapper for blocks that play a one-time entry effect. It sets `data-motion` to `armed` (pre-state,
 * only when JS and IntersectionObserver are present) or `in` (entered). CSS in blog.module.css owns the effect.
 */
export function Reveal<T extends ElementType = 'div'>({ as, children, armAt = 0, ...rest }: RevealProps<T>) {
  const Tag = (as ?? 'div') as ElementType;
  const ref = useRef<HTMLElement>(null);
  const { armed, entered } = useReveal(ref, { rootMargin: MOTION.revealRootMargin, threshold: 0.3, armAt });
  return (
    <Tag ref={ref} data-motion={entered ? 'in' : armed ? 'armed' : undefined} {...rest}>
      {children}
    </Tag>
  );
}
