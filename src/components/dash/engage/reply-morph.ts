'use client';

import { useLayoutEffect, useRef, type RefObject } from 'react';

const MORPH = { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' } as const;
const FADE = { duration: 200, easing: 'ease-out' } as const;

type Painted = { height: number; collapsedReply: DOMRect | null; toolbarReply: DOMRect | null };

/** Where the block is painted now. A node inside a closed panel has no box (offsetParent is null), so it reads as absent. */
function paint(root: HTMLElement, collapsedReply: HTMLElement | null, toolbarReply: HTMLElement | null): Painted {
  return {
    height: root.getBoundingClientRect().height,
    collapsedReply: collapsedReply?.offsetParent ? collapsedReply.getBoundingClientRect() : null,
    toolbarReply: toolbarReply?.offsetParent ? toolbarReply.getBoundingClientRect() : null,
  };
}

/** Plays one morph from the painted state taken at the toggle to the new one. Returns the cancel for a superseded or unmounted morph. */
function playMorph(element: HTMLElement, open: boolean, prev: Painted, next: Painted, flyer: HTMLElement | null): () => void {
  const animations: Animation[] = [];
  const grows = Math.abs(prev.height - next.height) > 0.5;
  if (grows) animations.push(element.animate([{ height: `${prev.height}px` }, { height: `${next.height}px` }], MORPH));
  const from = open ? prev.collapsedReply : prev.toolbarReply;
  const to = open ? next.toolbarReply : next.collapsedReply;
  if (flyer && from && to) {
    animations.push(flyer.animate([{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` }, { transform: 'none' }], MORPH));
  }
  element.querySelectorAll<HTMLElement>(open ? '[data-reply-fade]' : '[data-reply-collapsed]')
    .forEach((node) => animations.push(node.animate([{ opacity: 0 }, { opacity: 1 }], FADE)));
  if (grows) element.style.overflow = 'hidden';
  void Promise.all(animations.map((animation) => animation.finished.catch(() => undefined)))
    .then(() => { element.style.overflow = ''; });
  return () => {
    for (const animation of animations) animation.cancel();
    element.style.overflow = '';
  };
}

/**
 * One morph per user toggle on the shared reply block (Home, Mentions, Feeds). The caller calls the returned `mark()` right
 * before it changes `open`, so the start geometry is what the user saw (after the Masonry placed the card). The block's box
 * then grows or shrinks from that height, the Reply button flies from its collapsed spot to the toolbar (or back), and the
 * editor parts fade in (the collapsed row fades in on close). Only the block's own height changes layout, so neighbours
 * move by that change and nothing else. A change without a mark (a draft that arrives later) is instant. Reduced motion: instant.
 */
export function useReplyMorph(
  open: boolean,
  root: RefObject<HTMLDivElement | null>,
  collapsedReply: RefObject<HTMLElement | null>,
  toolbarReply: RefObject<HTMLElement | null>,
): () => void {
  const pending = useRef<Painted | null>(null);
  const mark = () => {
    const element = root.current;
    if (element) pending.current = paint(element, collapsedReply.current, toolbarReply.current);
  };
  useLayoutEffect(() => {
    const element = root.current;
    const prev = pending.current;
    pending.current = null;
    if (!element || !prev) return;
    if (typeof element.animate !== 'function') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    return playMorph(element, open, prev, paint(element, collapsedReply.current, toolbarReply.current), open ? toolbarReply.current : collapsedReply.current);
  }, [open, root, collapsedReply, toolbarReply]);
  return mark;
}
