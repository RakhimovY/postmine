'use client';




import { useEffect, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';

import styles from './loading.module.css';

/**
 * The ONE threshold. A response faster than this shows no decorative indicator at all, which is
 * what keeps a warm cache from flashing a skeleton; a slower one gets an honest placeholder.
 */
export const LOADING_INDICATOR_DELAY_MS = 150;
/** The ONE fade. Reversible: a response mid-fade fades back from wherever the opacity is. */
export const LOADING_INDICATOR_FADE_MS = 120;

export type LoadingIndicatorState = {
  /** The indicator is in the DOM. False for every response faster than the threshold. */
  mounted: boolean;
  /** Fading in (true) or out (false). Drives `data-loading-fade`, never layout. */
  fadingIn: boolean;
  /** `prefers-reduced-motion: reduce`: a stable placeholder with no fade and no shimmer. */
  reducedMotion: boolean;
};

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/**
 * Read as an external store rather than mirrored into state: the preference is the browser's, and
 * an effect that copies it into `useState` on mount both renders once with the wrong answer and
 * schedules a cascading render for the right one.
 */
function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeToReducedMotion, reducedMotionSnapshot, reducedMotionServerSnapshot);
}

function subscribeToReducedMotion(notify: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener?.('change', notify);
  return () => query.removeEventListener?.('change', notify);
}

function reducedMotionSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/** The server cannot know the preference, so it renders the motion-capable markup. */
function reducedMotionServerSnapshot(): boolean {
  return false;
}

/**
 * The delayed, cancellable indicator for ONE operation.
 *
 * - nothing renders before `LOADING_INDICATOR_DELAY_MS`;
 * - after it the indicator mounts and fades in over `LOADING_INDICATOR_FADE_MS`;
 * - a response arriving DURING that fade cancels it: the element keeps its current opacity and
 *   transitions back down, so it never reaches full visibility and never restarts;
 * - a new `operationId` (a newer request) or an unmount (the user left) cancels by id.
 *
 * Ready data never waits for the fade: the indicator's state is presentation only, and the caller
 * renders its real content the moment the request settles.
 */
export function useLoadingIndicator({ loading, operationId }: { loading: boolean; operationId: string }): LoadingIndicatorState {
  const reducedMotion = useReducedMotion();
  /**
   * Each REQUEST gets its own identity, not just each operation: the attempt counter advances
   * every time `loading` turns true again. That is what makes a retry started inside the previous
   * attempt's fade a new operation - it owes the reader its own 150ms delay, and without this it
   * would inherit the dying element and appear instantly at full strength. Derived during render
   * from the transition (the repo's `renderedRevision` pattern).
   */
  const [attempt, setAttempt] = useState(0);
  const [loadingAt, setLoadingAt] = useState(loading);
  if (loadingAt !== loading) {
    setLoadingAt(loading);
    if (loading) setAttempt((current) => current + 1);
  }
  const requestId = `${operationId}#${attempt}`;
  /**
   * The request whose indicator is currently in the DOM, written ONLY from timer callbacks.
   * Everything else is derived: whether THIS render's request owns the mounted element, and which
   * way it is fading. The entrance needs no second render - the CSS module gives the element a
   * `@starting-style` opacity of 0, so it mounts already transitioning toward 1 and a response
   * that lands mid-fade reverses from the exact opacity it reached.
   */
  const [shown, setShown] = useState<string | null>(null);
  /**
   * Retained = the element belongs to THIS request and its lifecycle has not ended. Under reduced
   * motion there is no fade to reverse, so the stable placeholder leaves the moment its request
   * settles - DERIVED, not stored, because retaining it would park a full-opacity skeleton in the
   * layout beside the ready content, which is exactly the jump this mechanism prevents.
   */
  const retained = shown === requestId;
  const mounted = retained && (loading || !reducedMotion);

  useEffect(() => {
    if (!loading || retained) return;
    const appear = setTimeout(() => setShown(requestId), LOADING_INDICATOR_DELAY_MS);
    return () => clearTimeout(appear);
  }, [loading, requestId, retained]);
  /**
   * Remove the element once it has faded out - because the request settled, or because a newer
   * operation took over and this one is no longer anybody's indicator.
   *
   * Under reduced motion there is NO fade to reverse, so there is nothing to retain: the stable
   * placeholder leaves the moment its request settles. Retaining it would park a full-opacity
   * skeleton in the layout beside the ready content for 120ms, which is exactly the jump this
   * mechanism exists to prevent.
   */
  useEffect(() => {
    if (shown === null || (loading && retained)) return;
    const remove = setTimeout(() => setShown((current) => (current === shown ? null : current)), LOADING_INDICATOR_FADE_MS);
    return () => clearTimeout(remove);
  }, [loading, retained, shown]);

  return { mounted, fadingIn: mounted && loading, reducedMotion };
}

/**
 * A pending ACTION's decoration, on the same shared threshold, the same reversible fade and the
 * same reduced-motion rule as every read. The action's own immediate feedback - its label,
 * `disabled`, `aria-busy` and its reserved width - is NOT gated by any of this and stays instant
 * (UXR-1).
 *
 * `operationId` must identify the ATTEMPT, not the control: a retry that starts within the fade of
 * a failed attempt is a new operation and owes the reader its own 150ms delay, which it only gets
 * if its id differs from the attempt that just ended.
 */
export function usePendingDecoration({ pending, operationId }: { pending: boolean; operationId: string }): LoadingIndicatorState {
  return useLoadingIndicator({ loading: pending, operationId });
}

/**
 * The class an OWNER of a standalone decoration must carry: the positioning context its out-of-flow
 * decoration is measured against, plus the stacking context that keeps a residual pushed behind the
 * content inside that owner. `LoadingRegion` carries this itself; a surface that renders
 * `LoadingPlaceholder` / `LoadingRefresh` / `ActionDecoration` on its own puts this on the element
 * those decorations belong to.
 */


/**
 * The fade ALONE, for a consumer that owns its own geometry - a Calendar grid cell, the chat's
 * typing dots. Pair it with `data-loading-fade={fadeState(indicator)}` and the element takes the
 * shared 120ms reversal and the shared reduced-motion rule and nothing else.
 */
export const loadingFadeClassName = styles.fade;

/** One surface's operation guard: the token minter plus the "is this still the newest?" test. */
export type OperationGuard = {
  begin: () => number;
  isCurrent: (token: number) => boolean;
};

/**
 * Reverse-order protection for a surface that issues more than one request against the same state.
 * `begin()` mints the current operation token; a response whose token is no longer current is
 * DROPPED instead of overwriting newer data with older. This is the single mechanism - a surface
 * that keeps its own `let active = true` in an effect only covers that one effect.
 *
 * The returned object is stable, so an effect may depend on it without re-firing its request on
 * every render.
 */


/**
 * A request-backed region. It owns:
 *
 * - the delayed initial placeholder (nothing at all for a fast response, never a premature empty);
 * - `aria-busy` on the region that is actually loading;
 * - ONE polite announcement when a load settles, instead of a skeleton that announces on a loop;
 * - the small background-refresh indicator, which keeps the data and the geometry in place.
 *
 * The surface keeps ownership of what its content, empty state, error and recovery control are.
 */
export function LoadingRegion({
  operationId,
  loading,
  hasData,
  pending = false,
  skeleton,
  refreshIndicator,
  resultLabel,
  className,
  children,
  regionProps,
  immediate = false,
}: {
  /** Identity of the request in flight: a new value cancels the previous indicator. */
  operationId: string;
  loading: boolean;
  /** True when real data is already on screen: then a request is a REFRESH, not an initial load. */
  hasData: boolean;
  /** An action (not a read) is running in this region: `aria-busy` without a placeholder. */
  pending?: boolean;
  skeleton?: ReactNode;
  refreshIndicator?: ReactNode;
  /** Announced once, politely, when a load settles. */
  resultLabel?: string;
  className?: string;
  children: ReactNode;
  regionProps?: Record<string, string | undefined>;
  

  immediate?: boolean;
}) {
  const initial = loading && !hasData;
  const indicator = useLoadingIndicator({ loading, operationId });
  const announce = useSettledAnnouncement({ loading, resultLabel });
  /**
   * WHICH decoration this indicator is, decided ONCE when it mounts and held for its whole
   * lifetime: a request that began with nothing on screen is a placeholder, one that began with
   * data is a background refresh. Held, because the response is exactly what would otherwise
   * change the answer - data arriving must not delete the element that is mid-fade. Only the
   * indicator's own 120ms fade-out ends it.
   */
  const [decoration, setDecoration] = useState<'placeholder' | 'refresh' | null>(null);
  if (indicator.mounted && decoration === null) setDecoration(hasData ? 'refresh' : 'placeholder');
  if (!indicator.mounted && decoration !== null) setDecoration(null);

  return <div
    className={`${styles.region}${className ? ` ${className}` : ''}`}
    data-loading-region={operationId}
    data-loading-state={initial ? 'initial' : loading ? 'refresh' : pending ? 'pending' : 'ready'}
    aria-busy={loading || pending || undefined}
    {...regionProps}
  >
    {/*
      * The decoration outlives the REQUEST, deliberately: `indicator.mounted` stays true for the
      * fade after the response landed, so the element that was fading in is the same element that
      * fades out, from whatever opacity it had reached. Unmounting it at settlement - which is what
      * this used to do - made the interrupted fade unobservable. While fading out it leaves the
      * flow and stops hit-testing, so the ready data below it neither shifts nor is blocked.
      */}
    {immediate
      ? (skeleton && initial ? <div className={styles.placeholder} data-loading-placeholder data-loading-fade="static" aria-hidden="true">{skeleton}</div> : null)
      : skeleton && indicator.mounted && decoration === 'placeholder'
        ? <LoadingPlaceholder indicator={indicator}>{skeleton}</LoadingPlaceholder>
        : null}
    {initial ? null : children}
    {refreshIndicator && indicator.mounted && decoration === 'refresh'
      ? <LoadingRefresh indicator={indicator}>{refreshIndicator}</LoadingRefresh>
      : null}
    <LoadingAnnouncement text={announce} />
  </div>;
}

/**
 * ONE announcement per settled read, for a region that stays mounted across settlement. Derived
 * from the loading TRANSITION during render (the repo's `renderedRevision` pattern), so a region
 * that never loaded announces nothing and a re-render cannot announce twice.
 */
export function useSettledAnnouncement({ loading, resultLabel }: { loading: boolean; resultLabel?: string }): string | undefined {
  const [announcedFor, setAnnouncedFor] = useState(loading);
  const [announce, setAnnounce] = useState<string | undefined>(undefined);
  if (announcedFor !== loading) {
    setAnnouncedFor(loading);
    setAnnounce(loading ? undefined : resultLabel);
  }
  return announce;
}

/**
 * The settled read, announced once. A polite LIVE REGION rather than `role="status"`: a surface
 * can already own an unrelated status of its own - the chat result card announces its draft
 * lifecycle - and adding a second `status` role would make "the status" of a screen ambiguous for
 * a reader and for anything querying it. `aria-live` announces identically.
 */
export function LoadingAnnouncement({ text }: { text?: string }) {
  if (!text) return null;
  return <span className="sr-only" aria-live="polite" data-loading-announcement>{text}</span>;
}

/**
 * The decorative initial placeholder, wearing the shared fade. Every surface renders ITS OWN
 * skeleton content through this element, so the 150ms threshold and the reversible 120ms fade are
 * the same implementation everywhere instead of a data attribute on an unrelated element.
 */
export function LoadingPlaceholder({ indicator, children, ...rest }: {
  indicator: LoadingIndicatorState;
  children: ReactNode;
} & Record<`data-${string}`, string | boolean | undefined>) {
  return <div
    className={styles.placeholder}
    data-loading-placeholder
    data-loading-fade={fadeState(indicator)}
    aria-hidden="true"
    {...rest}
  >{children}</div>;
}

/**
 * The small LOCAL indicator for a background refresh: the data and its geometry stay exactly where
 * they are, and this appears beside them under the same threshold and the same fade.
 */
export function LoadingRefresh({ indicator, children, ...rest }: {
  indicator: LoadingIndicatorState;
  children: ReactNode;
} & Record<`data-${string}`, string | boolean | undefined>) {
  return <div
    className={styles.refresh}
    data-loading-refresh
    data-loading-fade={fadeState(indicator)}
    aria-hidden="true"
    {...rest}
  >{children}</div>;
}

/** `static` under reduced motion, else the fade direction this render is transitioning toward. */
export function fadeState(indicator: LoadingIndicatorState): 'static' | 'in' | 'out' {
  return indicator.reducedMotion ? 'static' : indicator.fadingIn ? 'in' : 'out';
}

/**
 * ONE card placeholder geometry: the avatar with two identity lines, the copy lines with a short
 * last one, an optional media block at a KNOWN reserved height, and the footer's metric and
 * action. The rhythm, the line count and the reserved heights come from here, so the four card
 * surfaces can no longer drift apart.
 *
 * Surfaces keep their own skins and their own extra elements: every part takes the surface's class
 * name, and the header, media and footer take optional slots (an external-link placeholder, the
 * tiles of a photo grid, a second metric). Composition, not a flag per surface.
 */
export function PostCardSkeleton({
  lines = 3,
  media,
  headerTrailing,
  footer = true,
  footerExtra,
  classNames,
  cardProps,
  style,
}: {
  lines?: number;
  /** The media block's tiles. Absent means this card reserves no media space. */
  media?: ReactNode;
  /** Trailing header content, e.g. the source card's original-link affordance. */
  headerTrailing?: ReactNode;
  footer?: boolean;
  /** Extra footer content between the metric and the action. */
  footerExtra?: ReactNode;
  classNames?: {
    card?: string;
    header?: string;
    avatar?: string;
    identity?: string;
    name?: string;
    meta?: string;
    copy?: string;
    line?: string;
    lastLine?: string;
    media?: string;
    footer?: string;
    metric?: string;
    action?: string;
  };
  cardProps?: Record<string, string | boolean | undefined>;
  style?: CSSProperties;
}) {
  const names = classNames ?? {};
  const lineClass = (line: number) => {
    const surface = line === lines - 1 ? names.lastLine ?? names.line : names.line;
    return `skel${surface ? ` ${surface}` : ''}`;
  };
  return <article
    className={`${styles.card}${names.card ? ` ${names.card}` : ''}`}
    style={style}
    aria-hidden="true"
    {...cardProps}
  >
    <span className={`${styles.header}${names.header ? ` ${names.header}` : ''}`}>
      <span className={`skel ${styles.avatar}${names.avatar ? ` ${names.avatar}` : ''}`} />
      {/* A `div`, because that is what a card's identity block is: two stacked lines, not a word. */}
      <div className={`${styles.identity}${names.identity ? ` ${names.identity}` : ''}`}>
        <span className={`skel ${styles.name}${names.name ? ` ${names.name}` : ''}`} />
        <span className={`skel ${styles.meta}${names.meta ? ` ${names.meta}` : ''}`} />
      </div>
      {headerTrailing}
    </span>
    <span className={`${styles.copy}${names.copy ? ` ${names.copy}` : ''}`}>
      {Array.from({ length: lines }, (_, line) => <span className={lineClass(line)} key={`line-${line}`} />)}
    </span>
    {media ? <div className={`${styles.media}${names.media ? ` ${names.media}` : ''}`}>{media}</div> : null}
    {footer ? <span className={`${styles.footer}${names.footer ? ` ${names.footer}` : ''}`}>
      <span className={`skel ${styles.metric}${names.metric ? ` ${names.metric}` : ''}`} />
      {footerExtra}
      <span className={`skel ${styles.action}${names.action ? ` ${names.action}` : ''}`} />
    </span> : null}
  </article>;
}
