'use client';

import * as React from 'react';
import { Hint } from './tooltip';
import styles from './truncated-text.module.css';

/** Touch long-press before a press opens the full text inside a clickable parent. */
const LONG_PRESS_MS = 450;

/**
 * CHANGE 78: text that an ellipsis or a line clamp may cut. The full text shows only while the element is actually
 * truncated (measured on mount, after each render and on resize). Desktop: hover or keyboard focus opens the shared Hint
 * after its delay. Touch, outside a clickable parent: a tap pins it open, a tap elsewhere closes it. Touch inside a clickable
 * parent (a card or link): a long-press opens it and the press's click is swallowed, so a plain tap keeps its action.
 */
export function TruncatedText({ text, as: Tag = 'span', clickable = false, className, lines, children, ...rest }: {
  text: string;
  as?: React.ElementType;
  /** The text sits inside a control whose tap has its own action; touch then uses long-press. */
  clickable?: boolean;
  className?: string;
  /** Lines before the ellipsis: omitted or 1 is a single line; more than 1 is a clamp of that many lines. */
  lines?: number;
  children: React.ReactNode;
} & Record<`data-${string}`, unknown>) {
  const ref = React.useRef<HTMLElement>(null);
  const [truncated, setTruncated] = React.useState(false);
  const [held, setHeld] = React.useState(false);
  const pressTimer = React.useRef<number | undefined>(undefined);
  const longPressed = React.useRef(false);

  const measure = React.useCallback(() => {
    const node = ref.current;
    if (node) setTruncated(node.scrollWidth > node.clientWidth + 0.5 || node.scrollHeight > node.clientHeight + 0.5);
  }, []);
  // Children and text may change on every render; setState with the same value bails out.
  React.useLayoutEffect(() => { measure(); });
  React.useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(node);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [measure]);
  React.useEffect(() => {
    if (!held) return;
    const close = () => setHeld(false);
    document.addEventListener('pointerdown', close, { capture: true, once: true });
    return () => document.removeEventListener('pointerdown', close, { capture: true });
  }, [held]);
  React.useEffect(() => () => window.clearTimeout(pressTimer.current), []);

  const startPress = (event: React.PointerEvent<HTMLElement>) => {
    if (!clickable || event.pointerType === 'mouse' || !truncated) return;
    longPressed.current = false;
    window.clearTimeout(pressTimer.current);
    pressTimer.current = window.setTimeout(() => { longPressed.current = true; setHeld(true); }, LONG_PRESS_MS);
  };
  const cancelPress = () => window.clearTimeout(pressTimer.current);
  // The click that ends a long-press belongs to the press, not to the card: it never runs the card's action.
  const swallowLongPressClick = (event: React.MouseEvent<HTMLElement>) => {
    if (!longPressed.current) return;
    longPressed.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  return <Hint label={text} disabled={!truncated} toggle={!clickable} forceOpen={held && truncated}>
    <Tag {...rest} ref={ref} className={[lines && lines > 1 ? styles.clamp : styles.text, className].filter(Boolean).join(' ')} style={lines && lines > 1 ? { '--lines': lines } as React.CSSProperties : undefined} tabIndex={truncated && !clickable ? 0 : undefined}
      onPointerDown={startPress} onPointerUp={cancelPress} onPointerLeave={cancelPress} onPointerCancel={cancelPress} onClickCapture={swallowLongPressClick}>
      {children}
    </Tag>
  </Hint>;
}
