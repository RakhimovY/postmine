'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { readerFailureEndsRun, startApiRoastRun } from '@/lib/twitter-roast/api-client';
import { startRoastRun } from '@/lib/twitter-roast/controller';
import { FIXTURES, parseFixtureKey } from '@/lib/twitter-roast/fixtures';
import { FINAL_REMARK, OPENING_REMARK, roastRemark } from '@/lib/twitter-roast/remarks';
import {
  arriveVerdict,
  createRevealQueue,
  flushReveal,
  revealSettled,
  markTerminal,
  resumeRevealQueue,
  stepReveal,
  type RevealQueue,
  type RevealStep,
} from '@/lib/twitter-roast/reveal-queue';
import type {
  RoastFixture,
  RoastRefusal,
  RoastRunFailure,
  RoastMockEvent,
  RoastOutcome,
  RoastProfile,
  RoastPost,
  RoastRunHandle,
  RoastTally,
} from '@/lib/twitter-roast/types';
import type { FollowTarget } from './use-feed-follow';



export type RoastPhase =
  | 'idle'
  | 'loading-profile'
  | 'loading-posts'
  | 'analyzing'
  | 'completed'
  | 'partial'
  | 'cancelled';

export type RoastRunSource = 'mock' | 'api';

const ACTIVE_PHASES: readonly RoastPhase[] = ['loading-profile', 'loading-posts', 'analyzing'];

/** Posts a tab returning from the background still walks; everything before them lands at once. */
const VISIBLE_RETURN_KEEP = 3;

const EMPTY_TALLY: RoastTally = { pass: 0, mixed: 0, slop: 0, context: 0, error: 0 };



export function returnsToInput(failure: RoastRunFailure | null): boolean {
  return failure !== null && readerFailureEndsRun(failure.code);
}

export type RoastRunState = {
  phase: RoastPhase;
  profile: RoastProfile | null;
  posts: RoastPost[] | null;
   
  arrived: Record<string, RoastOutcome>;
  /** Post id -> outcome as SHOWN: the stamps on the feed, revealed in feed order. */
  revealed: Record<string, RoastOutcome>;
  tally: RoastTally;
  assessed: number;
  total: number;
  score: number | null;
  remark: string;
   
  follow: FollowTarget | null;
   
  reveals: number;
  /** Arrived verdicts still waiting for their stamp - the drain that outlives a terminal event. */
  draining: boolean;
   
  finale: boolean;
  

  refusal: RoastRefusal | null;
  /** How many refusals this surface has shown: every refused attempt is a fresh toast. */
  refusals: number;
  

  retrying: boolean;
  

  failure: RoastRunFailure | null;
};

const INITIAL: RoastRunState = {
  phase: 'idle',
  profile: null,
  posts: null,
  arrived: {},
  revealed: {},
  tally: EMPTY_TALLY,
  assessed: 0,
  total: 0,
  score: null,
  remark: '',
  follow: null,
  reveals: 0,
  draining: false,
  finale: false,
  refusal: null,
  refusals: 0,
  retrying: false,
  failure: null,
};

function reduceEvent(prev: RoastRunState, event: RoastMockEvent): RoastRunState {
  switch (event.type) {
    case 'profile_loaded':
      return { ...prev, profile: event.profile, phase: 'loading-posts' };
    case 'posts_page_loaded':
      return { ...prev, posts: event.posts, total: event.posts.length };
    case 'analysis_started':
      return { ...prev, phase: 'analyzing' };
    case 'post_assessed':
       
      if (prev.arrived[event.id] !== undefined) return prev;
      return {
        ...prev,
        arrived: { ...prev.arrived, [event.id]: event.outcome },
        tally: { ...prev.tally, [event.outcome]: prev.tally[event.outcome] + 1 },
        assessed: prev.assessed + 1,
      };
    case 'completed':
      return { ...prev, phase: 'completed', tally: event.tally, score: event.score };
    case 'partial':
      return {
        ...prev,
        phase: 'partial',
        tally: event.tally,
        score: event.score,
        assessed: event.assessed,
      };
    case 'failed': {
      const failure = event.failure ?? null;
       
      // the idle form; the stage shows the preview again, not the unusable account.
      if (returnsToInput(failure)) return { ...INITIAL, refusals: prev.refusals, failure };
      return {
        ...prev,
        phase: 'partial',
        tally: event.tally,
        score: null,
        assessed: event.assessed,
        refusal: event.refusal ?? null,
        refusals: prev.refusals + (event.refusal === undefined ? 0 : 1),
        failure,
      };
    }
    case 'cancelled':
      return { ...prev, phase: 'cancelled', draining: false };
  }
}

/** Same feed (a retry re-reading the feed it already shows) -> the reveal queue is kept. */
function sameOrder(queue: RevealQueue, posts: RoastPost[]): boolean {
  return queue.order.length === posts.length && posts.every((post, index) => queue.order[index] === post.id);
}

export function useRoastRun(
  source: RoastRunSource = 'mock',
  initialProviderMode: 'demo' | 'live' = 'demo',
  paced = true,
) {
  const [state, setState] = useState<RoastRunState>(INITIAL);
  

  const [providerMode, setProviderMode] = useState<'demo' | 'live'>(initialProviderMode);
  const runRef = useRef<RoastRunHandle | null>(null);
  const fixtureRef = useRef<RoastFixture | null>(null);
  const handleInputRef = useRef('');
  const runIdRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const activeRef = useRef(false);
  const followingRef = useRef(true);
   
  const queueRef = useRef<RevealQueue | null>(null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * F1: what this run's engine delivered BEFORE the feed was installed (a payload-less reader
   * event falls back to an asynchronous snapshot while later frames keep arriving). The queue is
   * seeded from it when the feed lands, so no arrived verdict is ever left unstamped.
   */
  const earlyRef = useRef<{ arrived: Record<string, RoastOutcome>; terminalAt: number | null }>({
    arrived: {},
    terminalAt: null,
  });
  const pacedRef = useRef(paced);

  useEffect(() => {
    pacedRef.current = paced;
  }, [paced]);

  const clearRevealTimer = useCallback(() => {
    if (revealTimerRef.current !== null) clearTimeout(revealTimerRef.current);
    revealTimerRef.current = null;
  }, []);

  

  const commitReveal = useCallback((step: RevealStep, now: number, jumpTo = false) => {
    queueRef.current = step.queue;
    const draining = !revealSettled(step.queue, now);
    setState((prev) => {
      let { remark, follow, reveals } = prev;
      let lastStamp: string | null = null;
      for (const effect of step.effects) {
        if (effect.kind === 'focus') {
          follow = { postId: effect.postId, intervalMs: effect.intervalMs, instant: false };
          reveals += 1;
        } else {
          lastStamp = effect.postId;
          if (!effect.silent) remark = roastRemark(effect.outcome, effect.feedIndex);
        }
      }
      if (jumpTo && lastStamp !== null) follow = { postId: lastStamp, intervalMs: 0, instant: true };
       
      // closes the inspection - once. A partial or failed run keeps its last verdict's line.
      let { finale } = prev;
      if (!finale && !draining && prev.phase === 'completed') {
        finale = true;
        remark = FINAL_REMARK;
        follow = { postId: null, intervalMs: 920, instant: false };
      }
      return { ...prev, revealed: step.queue.revealed, remark, follow, reveals, draining, finale };
    });
  }, []);

  

  const pumpReveal = useCallback(
    function pump() {
      clearRevealTimer();
      const queue = queueRef.current;
      if (queue === null) return;
      const now = Date.now();
      if (!pacedRef.current) {
        commitReveal(flushReveal(queue, 0, now, true), now);
        return;
      }
      if (document.hidden) return;
      const step = stepReveal(queue, now);
      commitReveal(step, now);
      if (step.wakeAt !== null) revealTimerRef.current = setTimeout(pump, Math.max(0, step.wakeAt - now));
    },
    [clearRevealTimer, commitReveal],
  );

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) {
        clearRevealTimer();
        return;
      }
      const queue = queueRef.current;
      if (queue === null || !pacedRef.current) return;
       
      // feed jumps (no animation); the walk resumes on the next tick, after that jump rendered.
      const now = Date.now();
      commitReveal(flushReveal(queue, VISIBLE_RETURN_KEEP, now), now, true);
      revealTimerRef.current = setTimeout(pumpReveal, 0);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [clearRevealTimer, commitReveal, pumpReveal]);

  useEffect(
    () => () => {
      // Unmount: drop the run token first so the cancellation event itself
      // cannot reach setState, then cancel the run (timers + stream) and stop
      // the reveal walk - no timer may outlive the page.
      seqRef.current += 1;
      activeRef.current = false;
      runRef.current?.cancel();
      runRef.current = null;
      clearRevealTimer();
      queueRef.current = null;
    },
    [clearRevealTimer],
  );

  const beginRun = useCallback((opts: {
    resumeFrom?: number;
    priorTally?: RoastTally;
    /** api retry: the server run to requeue plus the verdicts that already ARRIVED. */
    retryOf?: string;
    priorVerdicts?: Record<string, RoastOutcome>;
    /** api retry: the `error` posts the server re-evaluates; their old stamp is dropped. */
    retried?: readonly string[];
  } = {}) => {
    if (activeRef.current) return;
    // A new run always supersedes any previous handle: its timers/stream die here
     
    runRef.current?.cancel();
    runRef.current = null;
    const resuming = Boolean(opts.resumeFrom || opts.retryOf);
     
    // (or any failed request) must find the settled view exactly as it was (UXR-3).
    const apiRetry = source === 'api' && opts.retryOf !== undefined;
    // A retry keeps walking the SAME feed; a fresh run starts a fresh queue on its feed.
    const retried = opts.retried ?? [];
    if (!resuming) {
      clearRevealTimer();
      queueRef.current = null;
      earlyRef.current = { arrived: {}, terminalAt: null };
    }
    const seq = (seqRef.current += 1);
    activeRef.current = true;
    followingRef.current = true;
    let accepted = !apiRetry;
    /**
     * Retry keeps the rendered profile/feed, the stamps and the bird's current line, and
     * replays only missing steps - with the mode that feed was rendered under. A retried
     * `error` post no longer counts as arrived, so its new verdict applies; its stamp stays on
     * screen until that verdict replaces it (UXR-3: no blank-then-repaint).
     */
    const resume = () => {
      clearRevealTimer();
      queueRef.current = queueRef.current !== null ? resumeRevealQueue(queueRef.current, retried) : null;
      setState((prev) => {
        if (retried.length === 0) return { ...prev, phase: 'analyzing', refusal: null, retrying: false };
        const arrived = { ...prev.arrived };
        for (const id of retried) delete arrived[id];
        return {
          ...prev,
          phase: 'analyzing',
          arrived,
          tally: { ...prev.tally, error: Math.max(0, prev.tally.error - retried.length) },
          assessed: Math.max(0, prev.assessed - retried.length),
          refusal: null,
          retrying: false,
        };
      });
      // The walk the retry interrupted continues from the resumed queue.
      pumpReveal();
    };
    

    const onEvent = (event: RoastMockEvent) => {
      if (seqRef.current !== seq) return;
       
      // network/server failed) before the server accepted it. The server changed nothing, so
      // neither does the surface: only the busy control settles, and every failed attempt raises
      // a fresh toast - the named refusal, or the generic failure for anything else.
      if (!accepted) {
        if (event.type === 'failed' || event.type === 'cancelled') {
          activeRef.current = false;
          const refusal = event.type === 'failed' ? event.refusal ?? 'retry_failed' : null;
          setState((prev) => ({
            ...prev,
            retrying: false,
            refusal,
            refusals: prev.refusals + (refusal === null ? 0 : 1),
          }));
        }
        return;
      }
      switch (event.type) {
        case 'posts_page_loaded':
          if (queueRef.current === null || !sameOrder(queueRef.current, event.posts)) {
            const order = event.posts.map((post) => post.id);
            const early = earlyRef.current;
            let queue = createRevealQueue(order);
            for (const id of order) {
              if (early.arrived[id] !== undefined) queue = arriveVerdict(queue, id, early.arrived[id]);
            }
            if (early.terminalAt !== null) queue = markTerminal(queue, early.terminalAt);
            queueRef.current = queue;
          }
          break;
        case 'post_assessed':
          if (queueRef.current !== null) queueRef.current = arriveVerdict(queueRef.current, event.id, event.outcome);
          else earlyRef.current.arrived[event.id] ??= event.outcome;
          break;
        case 'completed':
        case 'partial':
        case 'failed':
          activeRef.current = false;
          if (event.type === 'failed' && returnsToInput(event.failure ?? null)) {
             
            clearRevealTimer();
            queueRef.current = null;
            break;
          }
          if (queueRef.current !== null) queueRef.current = markTerminal(queueRef.current, Date.now());
          else earlyRef.current.terminalAt = Date.now();
          break;
        case 'cancelled':
          // A cancelled run reveals nothing further.
          activeRef.current = false;
          clearRevealTimer();
          queueRef.current = null;
          break;
        default:
          break;
      }
      setState((prev) => reduceEvent(prev, event));
      if (
        event.type === 'posts_page_loaded'
        || event.type === 'post_assessed'
        || event.type === 'completed'
        || event.type === 'partial'
        || event.type === 'failed'
      ) {
        pumpReveal();
      }
    };
    if (source === 'api') {
      runRef.current = startApiRoastRun(
        { handle: handleInputRef.current, retryOf: opts.retryOf, priorVerdicts: opts.priorVerdicts },
        onEvent,
        {
          onRunId: (runId) => { runIdRef.current = runId; },
          onProviderMode: (mode) => {
            if (seqRef.current !== seq) return; // a stale run never restamps the surface
            setProviderMode(mode);
          },
          onRetryAccepted: () => {
            if (seqRef.current !== seq) return;
            accepted = true;
            resume();
          },
        },
      );
    } else {
      if (!fixtureRef.current) {
        activeRef.current = false;
        return;
      }
      const fixture = fixtureRef.current;
      runRef.current = startRoastRun(fixture, onEvent, { resumeFrom: opts.resumeFrom, priorTally: opts.priorTally });
    }
    if (resuming) {
      // UXR-1: the Retry control turns busy in this same frame; an api retry resumes only once
      // the server accepted it, a local one at once.
      if (apiRetry) setState((prev) => ({ ...prev, retrying: true }));
      else resume();
    } else {
      // A FRESH run resets to the DEPLOYMENT mode the server reported and waits for this run's
      // own value: a previous run must never leave its honesty markers on the next surface.
       
      setProviderMode(initialProviderMode);
      setState({ ...INITIAL, phase: 'loading-profile', remark: OPENING_REMARK });
    }
  }, [source, initialProviderMode, clearRevealTimer, pumpReveal]);

  const submit = useCallback((handle = '') => {
    if (activeRef.current) return; // a second submit during an active run starts no second run
    handleInputRef.current = handle;
    runIdRef.current = null;
    if (source === 'mock') {
      fixtureRef.current = FIXTURES[parseFixtureKey(window.location.search)];
    }
    beginRun();
  }, [beginRun, source]);

  const stop = useCallback(() => {
    if (!activeRef.current) return;
    runRef.current?.cancel();
  }, []);

  const retry = useCallback(() => {
    if (activeRef.current) return;
    if (source === 'api') {
      if (runIdRef.current === null) {
        // The create never succeeded (refusal or network): no run id exists to
        // requeue, so the honest retry is a fresh run with the retained input -
        // exactly the path submit takes. The failed state still rendered the
        // Retry control; it must never be a silent no-op.
        beginRun();
        return;
      }
       
      // still waiting for its stamp is never requested twice. An `error` verdict is NOT prior:
       
      const retried = Object.keys(state.arrived).filter((id) => state.arrived[id] === 'error');
      const priorVerdicts = Object.fromEntries(
        Object.entries(state.arrived).filter(([, outcome]) => outcome !== 'error'),
      );
      beginRun({ retryOf: runIdRef.current, priorVerdicts, retried });
      return;
    }
    beginRun({ resumeFrom: state.assessed, priorTally: state.tally });
  }, [beginRun, source, state]);

  const disableFollow = useCallback(() => {
    followingRef.current = false;
  }, []);

  return {
    state,
    providerMode,
    active: ACTIVE_PHASES.includes(state.phase),
    /** The feed is still revealing: the run is analysing or its stamps are still draining. */
    revealing: state.phase === 'analyzing' || state.draining,
    submit,
    stop,
    retry,
    disableFollow,
    followingRef,
  };
}
