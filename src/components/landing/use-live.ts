'use client';

import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type RefObject } from 'react';

const REDUCED = '(prefers-reduced-motion: reduce)';
function subscribeReduced(onChange: () => void) {
  const query = window.matchMedia(REDUCED);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

export function useReducedMotion() {
  return useSyncExternalStore(subscribeReduced, () => window.matchMedia(REDUCED).matches, () => false);
}

/** True while the block may move: on screen, in a visible tab, and motion is allowed. */
export function useLive(ref: RefObject<HTMLElement | null>) {
  const reduced = useReducedMotion();
  const [onScreen, setOnScreen] = useState(false);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => setOnScreen(entries[entries.length - 1].isIntersecting), { rootMargin: '-8% 0px' });
    observer.observe(node);
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ref]);
  return onScreen && visible && !reduced;
}

/** One pausable clock. It keeps its place while `running` is false and starts over when `turn` changes. */
export function useClock({ running, ms, turn, onProgress, onEnd }: {
  running: boolean;
  ms: number;
  turn: string | number;
  onProgress: (progress: number) => void;
  onEnd: () => void;
}) {
  const elapsed = useRef(0);
  const progress = useEffectEvent(onProgress);
  const end = useEffectEvent(onEnd);
  useEffect(() => {
    elapsed.current = 0;
    progress(0);
  }, [turn]);
  useEffect(() => {
    if (!running) return;
    let last = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      // The first frame can carry a time from before `last`.
      elapsed.current += Math.max(0, Math.min(now - last, 100));
      last = now;
      const value = Math.min(1, elapsed.current / ms);
      progress(value);
      if (value < 1) frame = requestAnimationFrame(tick);
      else end();
    });
    return () => cancelAnimationFrame(frame);
  }, [running, ms, turn]);
}
