'use client';



import { useEffect, useSyncExternalStore } from 'react';
import { track } from '@/lib/analytics';
import { dailyEnsureResponseSchema, type DailyEnsureResponse } from '@/lib/post-studio/contract';
import { refreshLoadedLists, refreshPosts, studioFetch } from './studio-lists';

type DailyView = DailyEnsureResponse | { state: 'idle'; reason: null; today: null };
const IDLE: DailyView = { state: 'idle', reason: null, today: null };
/** Ticks while a batch is preparing or a failed ask is due its retry. A settled or exhausted day is never asked on a timer. */
const TICK_MS = 3_000;
/** The wait before each retry after a failed ask; after the last one the store stops asking until the page is focused again. */
const RETRY_MS = [3_000, 10_000, 30_000];
const ANALYTICS = { preparing: 'skeleton', ready: 'shown', waiting: 'empty', failed: 'error' } as const;

let view: DailyView = IDLE;
let inflight: Promise<void> | null = null;
/** Bumped on every owner change: an answer that arrives for an older owner is dropped. */
let generation = 0;
let lastAskAt = 0;
let failures = 0;
let activeOwner: string | null | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

function setView(next: DailyView): void {
  const becameReady = next.state === 'ready' && view.state !== 'ready';
  const finished = view.state === 'preparing' && (next.state === 'ready' || next.state === 'failed');
  const dayChanged = view.today !== null && next.today !== view.today;
  if (next.state !== 'idle' && next.state !== view.state) track('post_studio_daily', { state: ANALYTICS[next.state] });
  view = next;
  for (const listener of listeners) listener();
  if (finished) void refreshLoadedLists();
  else if (becameReady || dayChanged) void refreshPosts();
}

async function ask(): Promise<void> {
  const owned = generation;
  lastAskAt = Date.now();
  try {
    const response = await studioFetch('/api/post-studio/daily/ensure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeZoneHint: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    });
    if (!response.ok) throw new Error(`daily ensure ${response.status}`);
    const next = dailyEnsureResponseSchema.parse(await response.json());
    if (owned !== generation) return;
    failures = 0;
    setView(next);
  } catch {
    // Background work with no user action: the last state stays; a failed ask retries after RETRY_MS, one error event per episode.
    if (owned !== generation) return;
    if (failures === 0) track('post_studio_daily', { state: 'error' });
    failures += 1;
    // Out of retries with nothing to show yet: settle as failed (tracked above), so no skeleton stays forever.
    if (failures > RETRY_MS.length && (view.state === 'idle' || view.state === 'preparing')) {
      view = { state: 'failed', reason: null, today: view.today ?? '' };
      for (const listener of listeners) listener();
    }
  }
}

function ensureDailyPosts(): Promise<void> {
  if (inflight === null) {
    const request: Promise<void> = ask().finally(() => { if (inflight === request) inflight = null; });
    inflight = request;
  }
  return inflight;
}

/** About me was saved: a batch that was waiting for it starts now. */
export function resumeWaitingDaily(): void {
  // A request in flight may have read About me before the save: ask only after it settles.
  const resume = () => { if (view.state === 'waiting') void ensureDailyPosts(); };
  if (inflight) void inflight.then(resume);
  else resume();
}

function resetDailyBatch(): void {
  generation += 1;
  view = IDLE;
  inflight = null;
  lastAskAt = 0;
  failures = 0;
  for (const listener of listeners) listener();
}

/** The current Daily batch state. The server render and the first client render both see `idle` (no batch shown yet). */
export function useDailyBatch(): DailyView {
  return useSyncExternalStore(subscribe, () => view, () => IDLE);
}

/** True once the batch has settled: its posts are in (ready) or the day has no batch to wait for (waiting, failed). */
export function useDailySettled(): boolean {
  const { state } = useDailyBatch();
  return state === 'ready' || state === 'waiting' || state === 'failed';
}

/**
 * Mounted once per surface (dashboard shell, extension panel). `owner` is the signed-in account, null when none: a change of
 * owner resets the store and asks for the new owner; no owner asks nothing.
 */
export function useDailyEnsure(owner: string | null): void {
  useEffect(() => {
    if (owner !== activeOwner) {
      activeOwner = owner;
      resetDailyBatch();
    }
    if (owner === null) return;
    void ensureDailyPosts();
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      const retryDue = failures > 0 && failures <= RETRY_MS.length && Date.now() - lastAskAt >= RETRY_MS[failures - 1]!;
      if (failures > 0 ? retryDue : view.state === 'preparing') void ensureDailyPosts();
    };
    const id = window.setInterval(tick, TICK_MS);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      failures = 0;
      void ensureDailyPosts();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [owner]);
}
