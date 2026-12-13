'use client';

import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react';
import styles from '../blog.module.css';
import { MOTION } from './tokens';
import { prefersReducedMotion, useReveal } from './use-reveal';

type Phase = 'armed' | 'typing' | 'done';

const TypeGroupContext = createContext<{ entered: boolean } | null>(null);

/**
 * A group of typed lines that starts together when the group element enters the viewport: a table (caption, header
 * cells, then rows, each line's delayMs), or a note (its arrow and its text, one trigger). The group sets data-motion
 * like Reveal (armed or in), so CSS on the group's own element runs in step with the typing.
 */
export function TypeGroup({
  as = 'div',
  children,
  ...rest
}: HTMLAttributes<HTMLElement> & { as?: 'div' | 'aside'; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const { armed, entered } = useReveal(ref, { rootMargin: MOTION.revealRootMargin, threshold: 0.3, armAt: 0 });
  const Tag = as;
  return (
    <TypeGroupContext.Provider value={{ entered }}>
      <Tag ref={ref} data-motion={entered ? 'in' : armed ? 'armed' : undefined} {...rest}>
        {children}
      </Tag>
    </TypeGroupContext.Provider>
  );
}

/** Hero lead: the body's --hero-start when set, or the token default. Only the byline and breadcrumbs use it now. */
function heroLead(node: HTMLElement) {
  const value = parseFloat(getComputedStyle(node).getPropertyValue('--hero-start'));
  return Number.isFinite(value) ? value : MOTION.typeHeroStartMs;
}

/**
 * One typed line. `children` are the per-character spans, so the element keeps its real text. Phases: armed (characters
 * hidden, width kept), typing (characters appear in turn, the caret blinks), done (plain text, no caret). Phase changes
 * are timers, so every line completes. Inside a TypeGroup the line starts when the group does, plus delayMs. Otherwise a
 * line above the fold starts after the hero lead, and any other line starts when it enters view. Reduced motion never
 * arms: the text stays as written.
 */
export function TypeLine({
  as = 'span',
  className,
  length,
  capMs = MOTION.typeCapMs,
  charMs = MOTION.typeCharMs,
  delayMs = 0,
  children,
}: {
  as?: 'span' | 'p';
  className?: string;
  /** Number of characters in children. */
  length: number;
  capMs?: number;
  charMs?: number;
  delayMs?: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLParagraphElement>(null);
  const group = useContext(TypeGroupContext);
  const { entered } = useReveal(ref, { rootMargin: MOTION.revealRootMargin, threshold: 0.3, armAt: 0 });
  const ready = group ? group.entered : entered;
  const [phase, setPhase] = useState<Phase>();
  const scheduled = useRef(false);
  const timers = useRef<number[]>([]);
  const step = Math.min(charMs, capMs / Math.max(1, length));
  const duration = length * step;
  const Tag = as;

  useEffect(
    () => () => {
      timers.current.forEach((id) => window.clearTimeout(id));
      timers.current = [];
      scheduled.current = false;
    },
    [],
  );

  useEffect(() => {
    const node = ref.current;
    if (!node || scheduled.current || prefersReducedMotion()) return;
    const hero = !group && node.getBoundingClientRect().top < window.innerHeight * 0.6;
    if (!hero && !ready) {
      setPhase('armed');
      return;
    }
    scheduled.current = true;
    setPhase('armed');
    const lead = hero ? heroLead(node) : 0;
    timers.current.push(window.setTimeout(() => setPhase('typing'), lead + delayMs));
    timers.current.push(window.setTimeout(() => setPhase('done'), lead + delayMs + duration));
  }, [ready, duration, delayMs, group]);

  return (
    <Tag
      ref={ref}
      className={`${styles.typeLine} ${className ?? ''}`}
      data-motion={phase}
      style={{ '--step': `${step}ms` } as CSSProperties}
    >
      {children}
      <span aria-hidden="true" className={styles.typeCaret} />
    </Tag>
  );
}
