'use client';

// The compact DashPage toolbar (founder 2026-10-14, sketch c107): on phone, or when the desktop row cannot hold its content,
// the tabs own a full-width row and the actions row keeps its primary actions plus ONE shared overflow button. Pages declare
// which actions are primary or overflow with a prop on the slot items; they never style the layout.

import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Ellipsis } from 'lucide-react';
import { ActionMenu, type ActionMenuEntry, type ActionMenuItem } from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import headerStyles from './dash-page-header.module.css';

/** Overflow entries of the shared header, keyed by the owner (one DashPageAction or DashPageMenu). */
export interface DashPageOverflow {
  compact: boolean;
  register(owner: string, entries: ActionMenuEntry[]): void;
  unregister(owner: string): void;
}

export const DashPageOverflowContext = createContext<DashPageOverflow>({ compact: false, register() {}, unregister() {} });

/**
 * True when the desktop row visibly fails: two rendered leaves overlap (Feeds: the switch over Keywords), or a leaf spills
 * past the row's box. Container scroll size alone is not a failure (a squeezed container can hide nothing visible).
 */
function rowOverflows(row: HTMLElement): boolean {
  const frame = row.getBoundingClientRect();
  const leaves = [...row.querySelectorAll<HTMLElement>('*')]
    .filter((element) => (element.matches('svg') || (element.children.length === 0 && !element.closest('svg'))) && element.getClientRects().length > 0)
    .map((element) => element.getBoundingClientRect())
    .filter((box) => box.width > 0 && box.height > 0);
  if (leaves.some((box) => box.right > frame.right + 1 || box.bottom > frame.bottom + 1)) return true;
  // 3px of tolerance: icons and text that touch by a pixel are not a collision; the Feeds switch over Keywords is ~20px.
  return leaves.some((a, index) => leaves.slice(index + 1).some((b) =>
    a.left < b.right - 3 && b.left < a.right - 3 && a.top < b.bottom - 3 && b.top < a.bottom - 3));
}

/**
 * Whether the desktop row cannot hold its content. Measured while the row is not compact; once compact it returns to the
 * desktop row only after the row grows past the width where it last failed (no flicker at the boundary).
 */
export function useToolbarOverflow(row: HTMLElement | null, phone: boolean): boolean {
  const [overflowing, setOverflowing] = useState(false);
  const failedAt = useRef<number | null>(null);
  // Runs from the observers (the first ResizeObserver callback follows observe), never during render or the effect body.
  const evaluate = useCallback(() => {
    if (!row || phone) return;
    const width = row.clientWidth;
    if (overflowing) {
      if (failedAt.current !== null && width > failedAt.current) setOverflowing(false);
      return;
    }
    if (rowOverflows(row)) {
      failedAt.current = width;
      setOverflowing(true);
    }
  }, [row, phone, overflowing]);
  useLayoutEffect(() => {
    if (!row) return undefined;
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(evaluate);
    resize?.observe(row);
    const mutations = new MutationObserver(evaluate);
    mutations.observe(row, { childList: true, subtree: true, characterData: true });
    return () => {
      resize?.disconnect();
      mutations.disconnect();
    };
  }, [row, evaluate]);
  return overflowing;
}

/** One action of a slot. `overflow` moves it into the shared ⋯ menu in compact mode; `align="end"` pins it to the right. */
export function DashPageAction({ overflow = false, align = 'start', children }: { overflow?: boolean; align?: 'start' | 'end'; children: ReactNode }) {
  const { compact, register, unregister } = useContext(DashPageOverflowContext);
  const owner = useId();
  const moved = compact && overflow;
  useLayoutEffect(() => {
    if (!moved) return undefined;
    register(owner, [{ id: owner, content: children }]);
    return () => unregister(owner);
  }, [moved, owner, children, register, unregister]);
  if (moved) return null;
  return <span className={headerStyles.action} data-dash-action data-dash-align={align}>{children}</span>;
}

/** A menu the page already renders as its own ⋯ (its items). Compact mode merges the items into the shared ⋯ menu instead. */
export function DashPageMenu({ items, trigger }: { items: readonly ActionMenuItem[]; trigger: ReactElement }) {
  const { compact, register, unregister } = useContext(DashPageOverflowContext);
  const owner = useId();
  useLayoutEffect(() => {
    if (!compact) return undefined;
    register(owner, [...items]);
    return () => unregister(owner);
  }, [compact, owner, items, register, unregister]);
  if (compact) return null;
  return <ActionMenu trigger={trigger} items={items} />;
}

/** The one overflow button of the compact header (every overflow entry of the page). */
export function DashPageMore({ entries }: { entries: ActionMenuEntry[] }) {
  const t = useTranslations('dashboard.pageToolbar');
  return <span className={headerStyles.more} data-dash-page-more>
    <ActionMenu side="bottom" align="end" items={entries}
      trigger={<Button type="button" variant="secondary" size="S" iconOnly className={headerStyles.trigger} aria-label={t('moreActions')}><Ellipsis size={16} aria-hidden="true" /></Button>} />
  </span>;
}
