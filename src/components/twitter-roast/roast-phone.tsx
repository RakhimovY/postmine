'use client';

import { useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { RoastTweet } from './roast-tweet';
import { useFeedFollow, type FollowTarget } from './use-feed-follow';
import type { RoastOutcome, RoastPost, RoastProfile } from '@/lib/twitter-roast/types';
import { TruncatedText } from '@/components/ui/truncated-text';
import styles from './roast.module.css';



export function RoastPhone({
  profile,
  posts,
  verdicts,
  revealing,
  demoDisclosure = true,
  disableFollow,
  reducedMotion,
  swipeIndex,
  follow = null,
  halted = false,
}: {
  profile: RoastProfile | null;
  posts: RoastPost[] | null;
  /** Post id -> REVEALED outcome: the stamps on screen. */
  verdicts: Record<string, RoastOutcome>;
  /** The run is analysing or its stamps are still draining. */
  revealing: boolean;
   
  demoDisclosure?: boolean;
  /** Shared page-level follow flag; a feed gesture still takes the PAGE scrolls off. */
  disableFollow: () => void;
  reducedMotion: boolean;
   
  swipeIndex?: number;
   
  follow?: FollowTarget | null;
   
  halted?: boolean;
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ id: number; y: number; top: number } | null>(null);
  const loaded = posts !== null && profile !== null;
  const { onGesture, scrollTimelineTo } = useFeedFollow(scrollerRef, follow, { enabled: !reducedMotion });

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest('a,button')) return; // a short click on a source link must keep working
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    onGesture();
    dragRef.current = { id: event.pointerId, y: event.clientY, top: scroller.scrollTop };
    scroller.setPointerCapture(event.pointerId);
    scroller.classList.add(styles.dragging);
    event.preventDefault();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const scroller = scrollerRef.current;
    if (!drag || !scroller || drag.id !== event.pointerId) return;
    // Every drag movement is the visitor's LATEST gesture: the hold runs from here, and the
    // page-level follow is off like for any other feed gesture.
    onGesture();
    disableFollow();
    scroller.scrollTop = drag.top + drag.y - event.clientY;
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const scroller = scrollerRef.current;
    if (dragRef.current && scroller) {
      scroller.classList.remove(styles.dragging);
      if (scroller.hasPointerCapture(event.pointerId)) scroller.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
  };

  /**
   * A wheel or touch scroll on the timeline: the visitor's gesture holds the FEED follow and,
   * as before, takes the shared page-level follow off for the rest of the run.
   */
  const onManualScroll = () => {
    onGesture();
    disableFollow();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const delta = { ArrowDown: 48, ArrowUp: -48, PageDown: 240, PageUp: -240 }[event.key];
    let top: number | null = null;
    if (delta !== undefined) top = scroller.scrollTop + delta;
    else if (event.key === 'Home') top = 0;
    else if (event.key === 'End') top = scroller.scrollHeight - scroller.clientHeight;
    if (top === null) return;
    event.preventDefault();
    scrollTimelineTo(top);
    disableFollow();
  };

  return (
    <div className={styles.phone}>
      {/* eslint-disable-next-line @next/next/no-img-element -- committed demo asset */}
      <img className={styles.iphoneFrame} src="/twitter-roast/iphone-frame.svg" alt="" />
      <div className={styles.phoneScreen}>
        <div className={styles.phoneTop} aria-hidden="true">
          <span>9:41</span>
          <span className={styles.island} />
          <span>▮▮▮</span>
        </div>
        <div className={styles.feedHead}>
          <span className={styles.backIcon} aria-hidden="true">←</span>
          <div className={styles.feedHeadName} data-hidden={!profile}>
            <TruncatedText as="strong" text={profile?.name ?? 'Sample Name'}>{profile?.name ?? 'Sample Name'}</TruncatedText>
            <small>{profile?.postsCount ?? '0 posts'}</small>
          </div>
          <span className={styles.searchIcon} aria-hidden="true">⌕</span>
        </div>
        <div className={styles.xTabs} aria-hidden="true">
          <b>Posts</b>
          <span>Replies</span>
          <span>Media</span>
          <span>Articles</span>
        </div>
        <div
          className={styles.tweets}
          ref={scrollerRef}
          tabIndex={0}
          role="region"
          aria-label="Post timeline"
          onWheel={onManualScroll}
          onTouchMove={onManualScroll}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onDragStart={(event) => event.preventDefault()}
        >
          {!loaded && (
            

            <div
              className={styles.feedSkeleton}
              data-halted={halted || undefined}
              {...(halted ? { 'aria-hidden': true } : { role: 'img', 'aria-label': 'Posts awaiting audit' })}
            >
              {[0, 1, 2, 3].map((i) => (
                <div className={styles.skPost} key={i}>
                  <span className={styles.skAvatar} />
                  <span className={styles.skLines}><i /><i /><i /></span>
                </div>
              ))}
            </div>
          )}
          {loaded && posts.length === 0 && (
            <div className={styles.feedEmpty}>
              <p>No posts here yet.</p>
              <small>Nothing to assess for this sample profile.</small>
            </div>
          )}
          {loaded &&
            posts.length > 0 &&
            posts.map((post) => (
              <RoastTweet
                key={post.id}
                post={post}
                profile={profile}
                outcome={verdicts[post.id]}
                demoDisclosure={demoDisclosure}
              />
            ))}
        </div>
        {revealing && (
          <div className={styles.roastHand} aria-hidden="true" key={swipeIndex}>
            <svg viewBox="0 0 48 56" fill="none" aria-hidden="true">
              <path
                d="M15 29V9a4 4 0 0 1 8 0v15-5a4 4 0 0 1 8 0v6-3a4 4 0 0 1 8 0v9c0 12-5 18-15 18-7 0-12-5-16-11l-5-8a4 4 0 0 1 6-5l6 4Z"
                fill="currentColor"
                stroke="var(--bg)"
                strokeWidth="2.5"
              />
            </svg>
          </div>
        )}
        <div className={styles.phoneBottom}>
          <span className={styles.homeIndicator} />
        </div>
      </div>
    </div>
  );
}
