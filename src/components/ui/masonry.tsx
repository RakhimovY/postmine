'use client';

import { Children, useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { cn } from '@/lib/utils';
import { placeMasonry, type MasonryCache } from '@/lib/masonry-placement';
import styles from './masonry.module.css';

/** The re-pack timeline: the same values as use-presence's MOTION_MS and MOTION_EASE, kept here so this module loads alone (batch 64). */
const MOTION_MS = 250;
const MOTION_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

 
function isLeaving(item: HTMLElement): boolean {
  return item.firstElementChild?.getAttribute('data-motion') === 'leave';
}

/**
 * Shortest-column placement without reparenting cards: React keys, DOM order and focused editors survive reflow.
 * When a card leaves, the others keep their columns and nothing is re-balanced: the leaving card collapses in its own slot
 * (MotionItem) and the cards below it move up in the same MOTION_MS timeline (FLIP, transform only). The container height
 * transitions. Reduced motion jumps. DESIGN.md: lists re-pack when an item leaves.
 */
export function Masonry({ children, className, ...props }: ComponentPropsWithoutRef<'div'>) {
  const container = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const synchronize = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const host = container.current;
    const element = list.current;
    if (!host || !element) return;
    const observed = new Set<Element>();
    let cache: MasonryCache | null = null;
    let frame = 0;
    let measuredWidth = 0;

    const layout = () => {
      frame = 0;
      const width = element.getBoundingClientRect().width;
      if (width === 0) return;
      measuredWidth = width;
      const computed = getComputedStyle(element);
      const columns = computed.getPropertyValue('--masonry-columns').trim() === '2' ? 2 : 1;
      const columnGap = parseFloat(computed.columnGap);
      const rowGap = parseFloat(computed.rowGap);
      const columnWidth = (width - columnGap * (columns - 1)) / columns;
      const items = [...element.children] as HTMLElement[];
      // A leaving card is not stacked: the cards below it re-pack as if it were gone, and it keeps its place until it is dropped.
      const placed = items.filter((item) => !isLeaving(item));
      // Read every intrinsic height before writes, including late images and editor growth. A card placed unmeasured may take
      // one new column when its first height arrives, only while it is off screen; a measured card never changes column.
      const viewportHeight = window.innerHeight;
      const measured = placed.map((item) => {
        const rect = item.getBoundingClientRect();
        return { element: item, height: rect.height, onScreen: rect.bottom > 0 && rect.top < viewportHeight };
      });
      cache = placeMasonry(measured, columns, rowGap, cache);
      const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      for (let index = 0; index < placed.length; index += 1) {
        const item = placed[index]!;
        const column = cache.columnOf[index]!;
        const left = column === 1 ? columnWidth + columnGap : 0;
        const top = cache.top[index]!;
        const fromLeft = parseFloat(item.style.left);
        const fromTop = parseFloat(item.style.top);
        item.style.left = `${left}px`;
        item.style.top = `${top}px`;
        // FLIP: a card that moved (a card above it left) slides from its old place, on the same timeline as the leave.
        if (!reduced && !Number.isNaN(fromTop) && (fromTop !== top || fromLeft !== left) && typeof item.animate === 'function') {
          item.animate([{ transform: `translate(${fromLeft - left}px, ${fromTop - top}px)` }, { transform: 'translate(0, 0)' }], { duration: MOTION_MS, easing: MOTION_EASE });
        }
      }
      element.style.height = `${cache.height}px`;
      element.dataset.masonryReady = '';
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(layout); };
    // Environments without ResizeObserver (jsdom) still lay out on every render; only the resize tracking is skipped.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
      // Setting the list height must not feed back into another layout pass.
      if (entries.some(entry => entry.target !== host || entry.contentRect.width !== measuredWidth)) schedule();
    });
    observer?.observe(host);
    synchronize.current = () => {
      for (const item of observed) if (item.parentElement !== element) { observer?.unobserve(item); observed.delete(item); }
      for (const item of element.children) if (!observed.has(item)) { observed.add(item); observer?.observe(item); }
      if (frame) cancelAnimationFrame(frame);
      layout();
    };
    return () => {
      synchronize.current = null;
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  useLayoutEffect(() => { synchronize.current?.(); });

  return <div ref={container} className={cn(styles.container, className)} {...props}>
    <div ref={list} className={styles.items} data-masonry-items>
      {Children.map(children, child => child === null ? null : <div className={styles.item}>{child}</div>)}
    </div>
  </div>;
}
