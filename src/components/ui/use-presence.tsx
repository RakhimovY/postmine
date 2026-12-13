'use client';

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

 
export const MOTION_MS = 250;
 
export const MOTION_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
/** The enter stagger between new items, in ms; app.css reads it from `--motion-order`. */
const STAGGER_MS = 40;
 
const LEAVE_SHIFT_PX = 24;

export type MotionState = 'idle' | 'enter' | 'leave';
/** `slide`: a list row slides left and the gap below closes. `scale`: a masonry card fades and shrinks in its slot (batch 64). */
export type LeaveStyle = 'slide' | 'scale';
/** `exited` is set on a leaving item: call it when the leave has finished, and the item is dropped. */
export type PresentItem<T> = { key: string; item: T; state: MotionState; order: number; exited?: () => void };

type Gone<T> = { key: string; item: T; index: number };
type Motion<T> = { entering: Map<string, number>; gone: Gone<T>[] };

/**
 * The one list-motion mechanism. An item that appears after the first render enters, staggered by its place among the new items.
 * An item that leaves keeps its old slot with state 'leave' (inert) until its `exited` is called: MotionItem calls it when its leave
 * animation ends, so the drop follows the animation and a slowed animation never snaps. The first render never animates.
 */
export function usePresentItems<T>(items: readonly T[], keyOf: (item: T) => string): PresentItem<T>[] {
  const [motion, setMotion] = useState<Motion<T>>({ entering: new Map(), gone: [] });
  const previous = useRef<{ keys: Set<string>; list: { key: string; item: T }[] } | null>(null);
  const timers = useRef<number[]>([]);
  const list = items.map((item) => ({ key: keyOf(item), item }));
  const keys = new Set(list.map((entry) => entry.key));
  const signature = list.map((entry) => entry.key).join('\u0000');

  // Layout effect: the enter state lands before paint, so a new item never shows at full opacity for a frame.
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { keys, list };
    if (!before) return;
    const removed = before.list.flatMap((entry, index) => (keys.has(entry.key) ? [] : [{ ...entry, index }]));
    const added = list.filter((entry) => !before.keys.has(entry.key));
    if (removed.length === 0 && added.length === 0) return;
    const entering = new Map(added.map((entry, order) => [entry.key, order]));
    const removedKeys = new Set(removed.map((entry) => entry.key));
    // Items still leaving keep their slot; an item that came back is no longer leaving.
    setMotion((current) => ({
      entering,
      gone: [...current.gone.filter((entry) => !keys.has(entry.key) && !removedKeys.has(entry.key)), ...removed],
    }));
    const life = Math.max(MOTION_MS, MOTION_MS + added.length * STAGGER_MS);
    timers.current.push(window.setTimeout(() => setMotion((current) => ({
      entering: current.entering === entering ? new Map() : current.entering,
      gone: current.gone,
    })), life));
  }, [signature]);

  useEffect(() => () => timers.current.forEach((id) => window.clearTimeout(id)), []);

  const exit = (key: string) => setMotion((current) => ({ ...current, gone: current.gone.filter((entry) => entry.key !== key) }));
  const result: PresentItem<T>[] = list.map((entry) => ({
    ...entry,
    state: motion.entering.has(entry.key) ? 'enter' : 'idle',
    order: motion.entering.get(entry.key) ?? 0,
  }));
  for (const entry of [...motion.gone].sort((a, b) => a.index - b.index)) {
    if (keys.has(entry.key)) continue;
    result.splice(Math.min(entry.index, result.length), 0, { key: entry.key, item: entry.item, state: 'leave', order: 0, exited: () => exit(entry.key) });
  }
  return result;
}



export function MotionItem({ state, order, exited, leave = 'slide', children }: {
  state: MotionState;
  order: number;
  exited?: () => void;
  leave?: LeaveStyle;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // The leave runs once, when the state turns 'leave'; the latest `exited` is read at its end.
  const exitedRef = useRef(exited);
  useEffect(() => { exitedRef.current = exited; }, [exited]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (state !== 'leave' || !element) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const height = `${element.getBoundingClientRect().height}px`;
    const scale = leave === 'scale';
    const gap = scale ? 0 : parseFloat(getComputedStyle(element.parentElement ?? element).rowGap) || 0;
    const start = { height, marginBottom: '0px', opacity: 1, transform: scale ? 'scale(1)' : 'translateX(0)' };
    const end = scale
      ? { height: '0px', marginBottom: '0px', opacity: 0, transform: reduced ? 'scale(1)' : 'scale(0.97)' }
      : { height: '0px', marginBottom: `${-gap}px`, opacity: 0, transform: reduced ? 'translateX(0)' : `translateX(-${LEAVE_SHIFT_PX}px)` };
    const animation = element.animate([start, end], { duration: reduced ? 0 : MOTION_MS, easing: MOTION_EASE, fill: 'forwards' });
    animation.onfinish = () => exitedRef.current?.();
    return () => animation.cancel();
  }, [state, leave]);
  return (
    <div ref={ref} className="motion-item" data-motion={state === 'idle' ? undefined : state} style={{ '--motion-order': order } as CSSProperties} inert={state === 'leave' || undefined}>
      {children}
    </div>
  );
}
