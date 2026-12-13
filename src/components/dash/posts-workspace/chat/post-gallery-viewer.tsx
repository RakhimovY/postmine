'use client';




import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { postCardMediaUnavailableLabel, type PostCardMediaItem } from '../shared/post-card-format';
import styles from './post-gallery.module.css';

/** Horizontal release travel that commits a swipe to the neighbouring image. */
export const POST_GALLERY_SWIPE_PX = 56;
/** Travel below which the gesture was a tap, which dismisses the viewer. */
const TAP_SLOP_PX = 4;

/**
 * Reduced motion as a subscription rather than effect state, the same shape the shared Modal uses
 * for its breakpoint: the first render already knows the preference, so the layer never animates
 * once and then corrects itself.
 */
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const subscribeReducedMotion = (notify: () => void) => {
  const query = window.matchMedia?.(REDUCED_MOTION_QUERY);
  query?.addEventListener?.('change', notify);
  return () => query?.removeEventListener?.('change', notify);
};
const readReducedMotion = () => window.matchMedia?.(REDUCED_MOTION_QUERY).matches ?? false;
const readServerReducedMotion = () => false;

/**
 * `onMedia` is where the gesture STARTED. A tap on the photo itself is not a dismissal - it is how
 * a finger rests before swiping - so only a tap that began outside the media closes the viewer,
 * while a swipe still commits wherever it began.
 */
type Gesture = { pointerId: number | undefined; startX: number; onMedia: boolean };



export function useMediaFailure(): { failed: (item: PostCardMediaItem) => boolean; onFailed: (key: string, url: string) => void } {
  const [sources, setSources] = useState<Record<string, string>>({});
  const onFailed = useCallback((key: string, url: string) => setSources((current) => ({ ...current, [key]: url })), []);
  const failed = useCallback((item: PostCardMediaItem) => !item.url || sources[item.key] === item.url, [sources]);
  return { failed, onFailed };
}

export function PostGalleryViewer({
  items,
  index,
  onIndexChange,
  onClose,
  closeLabel = 'Close',
  unavailableLabel = 'Photo unavailable',
}: {
  /** The same ordered list the thumbnails render; `index` addresses it. */
  items: readonly PostCardMediaItem[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  closeLabel?: string;
  unavailableLabel?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const [offset, setOffset] = useState(0);
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, readReducedMotion, readServerReducedMotion);
  const { failed, onFailed } = useMediaFailure();
  const item = items[index];

  const step = useCallback((direction: 1 | -1) => {
    if (items.length < 2) return;
    onIndexChange((index + direction + items.length) % items.length);
  }, [index, items.length, onIndexChange]);

  // Focus starts inside the layer, so every key below reaches this root and nothing behind the
  // opaque surface can be typed into while it is open.
  useEffect(() => { root.current?.focus(); }, []);

  // The layer is opaque, so the page behind it must not move: without this a vertical touch
  // gesture scrolls the workspace under the photo and the user returns to a different scroll
  // position. The previous value is restored rather than cleared, so a surface that had its own
  // lock (a sheet, a modal) keeps it.
  useEffect(() => {
    const { body } = document;
    const previous = body.style.overflow;
    body.style.overflow = 'hidden';
    return () => { body.style.overflow = previous; };
  }, []);

  // The gesture starts on the stage and continues on `window`, so it keeps tracking the finger after the pointer leaves the image.
  useEffect(() => {
    if (!gesture) return;
    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== gesture.pointerId) return;
      setOffset(event.clientX - gesture.startX);
    };
    const onEnd = (event: PointerEvent) => {
      if (event.pointerId !== gesture.pointerId) return;
      const distance = event.clientX - gesture.startX;
      setGesture(null);
      setOffset(0);
      // A committed swipe navigates wherever it began. A tap dismisses ONLY when it began outside
      // the photo: tapping the photo itself is how a finger rests before swiping, not a dismissal.
      if (Math.abs(distance) >= POST_GALLERY_SWIPE_PX) step(distance < 0 ? 1 : -1);
      else if (!gesture.onMedia && Math.abs(distance) <= TAP_SLOP_PX) onClose();
    };
    // pointercancel means the browser or OS took the gesture away: snap back, commit nothing.
    const onCancel = (event: PointerEvent) => {
      if (event.pointerId !== gesture.pointerId) return;
      setGesture(null);
      setOffset(0);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [gesture, onClose, step]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button > 0) return;
    const target = event.target instanceof Element ? event.target : null;
    // A control owns its own activation: without this guard a tap on a dot would navigate and
    // then immediately read as an outside tap.
    if (target?.closest('button')) return;
    setGesture({
      pointerId: event.pointerId,
      startX: event.clientX,
      onMedia: Boolean(target?.closest('[data-post-gallery-media]')),
    });
    setOffset(0);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      step(event.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (event.key !== 'Tab') return;
    // Tab cycles within the layer: the controls behind an opaque full-screen surface are not
    // reachable, so the focus order must close on itself instead of walking into them.
    const focusable = [...root.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? []];
    if (focusable.length === 0) return;
    event.preventDefault();
    const current = focusable.indexOf(document.activeElement as HTMLElement);
    const next = event.shiftKey
      ? (current <= 0 ? focusable.length - 1 : current - 1)
      : (current === focusable.length - 1 || current === -1 ? 0 : current + 1);
    focusable[next].focus();
  };

  if (!item || typeof document === 'undefined') return null;
  const unavailable = failed(item);

  return createPortal(<div
    ref={root}
    className={`${styles.viewer}${reducedMotion ? '' : ' pm-appear'}`}
    role="dialog"
    aria-modal="true"
    aria-label={`Photo ${index + 1} of ${items.length}`}
    data-post-gallery-viewer
    data-reduced-motion={reducedMotion ? 'true' : undefined}
    tabIndex={-1}
    data-dragging={gesture ? 'true' : undefined}
    onPointerDown={onPointerDown}
    onKeyDown={onKeyDown}
  >
    <div className={styles.viewerHead}>
      <span className={styles.viewerCounter} data-post-gallery-viewer-counter>{`${index + 1}/${items.length}`}</span>
      <button type="button" className={styles.viewerClose} aria-label={closeLabel} onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
    <div className={styles.viewerStage}>
      {unavailable
        ? <span
          className={styles.viewerUnavailable}
          role="img"
          data-post-gallery-media
          aria-label={postCardMediaUnavailableLabel(item.alt, unavailableLabel)}
        >{unavailableLabel}</span>
        // eslint-disable-next-line @next/next/no-img-element -- media stays on its own host, and a failed load must advance the local fallback synchronously.
        : <img
          className={`${styles.viewerImage}${gesture || reducedMotion ? '' : ` ${styles.viewerImageAnimated}`}`}
          data-post-gallery-media
          src={item.url ?? undefined}
          alt={item.alt ?? ''}
          draggable={false}
          style={offset ? { transform: `translateX(${offset}px)` } : undefined}
          onError={() => { if (item.url) onFailed(item.key, item.url); }}
        />}
    </div>
    <div className={styles.viewerDots} role="group" aria-label="Photos">
      {items.map((dot, position) => <button
        key={dot.key}
        type="button"
        className={styles.viewerDot}
        aria-label={`Photo ${position + 1}`}
        aria-current={position === index ? 'true' : undefined}
        onClick={() => onIndexChange(position)}
      >
        <span className={styles.viewerDotVisible} aria-hidden="true" />
      </button>)}
    </div>
  </div>, document.body);
}
