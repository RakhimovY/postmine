'use client';

import { useCallback, useEffect, useRef, type RefObject } from 'react';




export const FOLLOW_OFFSET_PX = 12;
export const FOLLOW_HOLD_MS = 4000;
const MAX_TWEEN_MS = 450;

/** One reveal's follow request; a NEW object per reveal restarts the follow. */
export interface FollowTarget {
  /** The post to bring under the timeline top; null = the bottom of the feed (the finale). */
  postId: string | null;
  /** The reveal step's interval; the tween takes at most half of it. */
  intervalMs: number;
  /** Jump without animation (the return from a hidden tab). */
  instant: boolean;
}

/** The frame clock the tween runs on; injectable for deterministic tests. */
export interface FrameClock {
  now: () => number;
  requestFrame: (callback: () => void) => number;
  cancelFrame: (handle: number) => void;
}

const BROWSER_CLOCK: FrameClock = {
  now: () => performance.now(),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/** A visitor's keyboard scroll step animates on the same tween, never a native smooth scroll. */
const KEY_TWEEN_MS = 200;

export function useFeedFollow(
  scrollerRef: RefObject<HTMLElement | null>,
  target: FollowTarget | null,
  { enabled, clock = BROWSER_CLOCK }: { enabled: boolean; clock?: FrameClock },
): { onGesture: () => void; scrollTimelineTo: (top: number) => void } {
  const tweenFrameRef = useRef<number | null>(null);
  /** F6: the frame loop that re-arms a target withheld by the gesture hold at its expiry. */
  const holdFrameRef = useRef<number | null>(null);
  const lastGestureAtRef = useRef(Number.NEGATIVE_INFINITY);
  const clockRef = useRef(clock);
  const targetRef = useRef<FollowTarget | null>(null);
  const appliedRef = useRef<FollowTarget | null>(null);
  const enabledRef = useRef(enabled);

  const stopTween = useCallback(() => {
    if (tweenFrameRef.current !== null) clockRef.current.cancelFrame(tweenFrameRef.current);
    tweenFrameRef.current = null;
  }, []);

  /** One tween at a time: the new one replaces whatever is running. */
  const tweenTo = useCallback((scroller: HTMLElement, to: number, duration: number) => {
    stopTween();
    const frameClock = clockRef.current;
    if (duration <= 0) {
      scroller.scrollTop = to;
      return;
    }
    const from = scroller.scrollTop;
    const startedAt = frameClock.now();
    const frame = () => {
      const progress = Math.min(1, (frameClock.now() - startedAt) / duration);
      scroller.scrollTop = from + (to - from) * easeInOutCubic(progress);
      tweenFrameRef.current = progress < 1 ? frameClock.requestFrame(frame) : null;
    };
    tweenFrameRef.current = frameClock.requestFrame(frame);
  }, [stopTween]);

  /** Applies the latest target unless it was applied already or the gesture hold is running. */
  const follow = useCallback(function follow() {
    const target = targetRef.current;
    if (!enabledRef.current || target === null || target === appliedRef.current) return;
    const frameClock = clockRef.current;
    if (frameClock.now() - lastGestureAtRef.current < FOLLOW_HOLD_MS) {
      if (holdFrameRef.current === null) {
        holdFrameRef.current = frameClock.requestFrame(() => {
          holdFrameRef.current = null;
          follow();
        });
      }
      return;
    }
    const scroller = scrollerRef.current;
    if (!scroller) return;
    appliedRef.current = target;
    let to = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (target.postId !== null) {
      const card = [...scroller.querySelectorAll<HTMLElement>('[data-post-id]')].find(
        (candidate) => candidate.dataset.postId === target.postId,
      );
      if (card === undefined) return;
      to = Math.max(
        0,
        scroller.scrollTop + card.getBoundingClientRect().top - scroller.getBoundingClientRect().top - FOLLOW_OFFSET_PX,
      );
    }
    tweenTo(scroller, to, target.instant ? 0 : Math.min(MAX_TWEEN_MS, 0.5 * target.intervalMs));
  }, [scrollerRef, tweenTo]);

  const onGesture = useCallback(() => {
    lastGestureAtRef.current = clockRef.current.now();
    stopTween();
  }, [stopTween]);

  /** F8: a visitor's keyboard scroll - a gesture, animated on the own tween (instant without motion). */
  const scrollTimelineTo = useCallback((top: number) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    onGesture();
    tweenTo(scroller, Math.max(0, top), enabledRef.current ? KEY_TWEEN_MS : 0);
  }, [onGesture, scrollerRef, tweenTo]);

  useEffect(() => {
    targetRef.current = target;
    enabledRef.current = enabled;
    follow();
  }, [target, enabled, follow]);

  useEffect(
    () => () => {
      stopTween();
      if (holdFrameRef.current !== null) clockRef.current.cancelFrame(holdFrameRef.current);
    },
    [stopTween],
  );

  return { onGesture, scrollTimelineTo };
}
