'use client';

import { useSyncExternalStore, type ButtonHTMLAttributes, type ComponentType, type ReactNode } from 'react';
import { Hint } from '@/components/ui/tooltip';
import styles from './ai.module.css';

/**
 * The ONE menu item and heading of every AI menu and popover (Improve, Generate tones, the Rewrite chips). The composer's
 * "More options" menu reuses these instead of a copy: an item is an accent icon and accent text, a heading is muted grey,
 * both sit on the same content edge. Use inside an element that already has the menu frame (`styles.menu`).
 */
export function AiMenuHeading({ children }: { children: ReactNode }) {
  return <span className={styles.sectionHeading}>{children}</span>;
}

type MenuIcon = ComponentType<{ size?: number; className?: string }>;

export function AiMenuItem({ icon: Icon, children, trailing, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { icon?: MenuIcon; trailing?: ReactNode }) {
  const item = (
    <button type="button" role="menuitem" className={styles.menuItem} {...props}>
      {Icon ? <Icon size={16} className={styles.menuIcon} /> : null}
      <span className={styles.menuText}>{children}</span>
    </button>
  );
  if (trailing == null) return item;
  // The control sits beside the button, never inside it (a control inside a button is invalid); the row keeps the 32px item height.
  return <div className={styles.menuRow}>{item}<span className={styles.menuTrailing}>{trailing}</span></div>;
}

const COARSE_POINTER = '(pointer: coarse)';
// Without matchMedia (an old or test environment) the item behaves as a pointer item: the tooltip stays.
const coarseQuery = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(COARSE_POINTER) : null);
const subscribeCoarsePointer = (notify: () => void) => {
  const query = coarseQuery();
  if (!query) return () => undefined;
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const readCoarsePointer = () => coarseQuery()?.matches === true;
const readServerCoarsePointer = () => false;

/**
 * A menu item with an explanation (`tip`). With a mouse or pen it is a tooltip on the row; on touch (no hover)
 * the same text is a muted second line under the label, always visible. Every menu built on AiMenuItem
 * behaves the same way, so the rule lives here and not in each menu.
 */
export function AiMenuItemTip({ tip, children, ...props }: Parameters<typeof AiMenuItem>[0] & { tip?: string | null }) {
  const coarse = useSyncExternalStore(subscribeCoarsePointer, readCoarsePointer, readServerCoarsePointer);
  const item = (
    <AiMenuItem {...props}>
      {children}
      {tip && coarse ? <span className={styles.menuTip}>{tip}</span> : null}
    </AiMenuItem>
  );
  if (!tip || coarse) return item;
  return <Hint label={tip} side="left"><div>{item}</div></Hint>;
}
