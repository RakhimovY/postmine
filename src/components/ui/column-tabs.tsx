'use client';

import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Skeleton } from './skeleton';
import { MOBILE_QUERY } from './modal';
import styles from './column-tabs.module.css';

export type ColumnTab<T extends string> = {
  id: T;
  /** The accessible name. Drawn as the label unless `icon` is set. */
  label: string;
  /** Icon-only tab (emoji categories, list/calendar): the icon is drawn, `label` stays the accessible name. */
  icon?: ReactNode;
  /** Decorative icon before a visible label. */
  leadingIcon?: ReactNode;
  /** The panel this tab controls (aria-controls). */
  controls?: string;
  /** `undefined` = no count shown; `null` = count still loading (a chip). */
  count?: number | null;
};



export function ColumnTabs<T extends string>({ tabs, value, onChange, ariaLabel, className, disabled = false, scroll = false, trailing }: {
  tabs: readonly ColumnTab<T>[];
  value: T;
  onChange(id: T): void;
  ariaLabel: string;
  /** Applied to the row (the element that draws the divider). */
  className?: string;
  /** Loading skeletons: every tab is disabled (not clickable, not focusable), with the same geometry as the loaded row. */
  disabled?: boolean;
  /** The row may scroll horizontally: tabs keep their width and the selected tab is scrolled into view. For tab sets wider than the row. */
  scroll?: boolean;
  /** Controls on the same row, after the tabs. They sit above the row's divider. */
  trailing?: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [showCounts, setShowCounts] = useState(true);
  // Bumped on every resize: a row that is already showing its counts must still be measured when it shrinks.
  const [resized, setResized] = useState(0);
  useLayoutEffect(() => {
    if (!showCounts || !root.current) return;
    const overflow = Array.from(root.current.querySelectorAll<HTMLElement>('[role="tab"]')).some((tab) => tab.scrollWidth > tab.clientWidth + 0.5);
    if (overflow) setShowCounts(false);
  }, [tabs, showCounts, resized]);
  // Phone (<640px): the tabs split the width equally while every label fits and there are at most four. A fifth tab, or a label
  // that still overflows once the counts have dropped, switches the row to the scroll row until the next resize (the resize
  // handler clears it). Desktop never measures here.
  const [fallback, setFallback] = useState(false);
  useLayoutEffect(() => {
    if (fallback || !root.current) return;
    if (typeof window.matchMedia !== 'function' || !window.matchMedia(MOBILE_QUERY).matches) return;
    const rendered = Array.from(root.current.querySelectorAll<HTMLElement>('[role="tab"]'));
    const tooMany = rendered.length > 4;
    if (!tooMany && showCounts) return;
    if (tooMany || rendered.some((tab) => tab.scrollWidth > tab.clientWidth + 0.5)) setFallback(true);
  }, [tabs, showCounts, fallback, resized]);
  // scroll: the selected tab stays in view horizontally inside the row when it overflows (a no-op while every tab fits). Only the row's own
  // scrollLeft moves: scrollIntoView would also scroll the page to a tab below the fold and pull the page's scroller down on mount.
  useLayoutEffect(() => {
    if (!scroll) return;
    const row = root.current;
    const tab = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row || !tab) return;
    const rowRect = row.getBoundingClientRect();
    const tabRect = tab.getBoundingClientRect();
    if (tabRect.left < rowRect.left) row.scrollLeft -= rowRect.left - tabRect.left;
    else if (tabRect.right > rowRect.right) row.scrollLeft += tabRect.right - rowRect.right;
  }, [scroll, value]);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { setShowCounts(true); setResized((n) => n + 1); setFallback(false); });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const scrolling = scroll || fallback;
  const equal = !scrolling && tabs.length <= 4;
  return <div className={`${styles.row} ${trailing ? styles.withTrailing : ''} ${className ?? ''}`} data-column-tabs-row="">
    <div ref={root} role="tablist" aria-label={ariaLabel} data-scroll={scrolling ? '' : undefined}
      className={`${styles.tabs} ${equal ? styles.equal : ''} ${scrolling ? styles.scroll : ''}`}
      style={equal ? { '--tab-count': tabs.length } as CSSProperties : undefined}>
      {tabs.map((tab) => {
        const selected = tab.id === value;
        return <button key={tab.id} type="button" role="tab" aria-selected={selected} aria-label={tab.icon === undefined ? undefined : tab.label} aria-controls={tab.controls}
          className={styles.tab} disabled={disabled} onClick={() => onChange(tab.id)}>
          {tab.icon === undefined ? <>
            {tab.leadingIcon ? <span className={styles.leadingIcon} aria-hidden="true">{tab.leadingIcon}</span> : null}
            {tab.label}
          </> : <span className={styles.icon} aria-hidden="true">{tab.icon}</span>}
          {showCounts && tab.count !== undefined ? (tab.count === null ? <Skeleton className={styles.chip} /> : <span className={styles.count}>{` (${tab.count})`}</span>) : null}
          {selected ? <span className={styles.underline} aria-hidden="true" /> : null}
        </button>;
      })}
    </div>
    {trailing ? <div className={styles.trailing}>{trailing}</div> : null}
  </div>;
}
