'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import type { LiveState, NoAccount, OverviewData, ReadResult } from './contracts';
import { validHomeBundleResponse, validOverviewResponse, validSeriesResponse, validYearCalendar } from './contracts';
import { RetiredTabRead, TAB_MEMORY_MS, useTabMemory } from '../tab-memory';
import { reportClientError } from '@/lib/telemetry/client-reporter';

const DATA_STAMP = /^\d+:\d+:(?:\d+|-)$/;
const EMPTY_FAILURES = { failed: false, retrying: false };

/** Carries existing HTTP failure identity so private Home memory can retire a session-ended result. */
export class AnalyticsReadError extends Error {
  constructor(readonly status: number) { super('read_failed'); }
}

/** An aborted read rejects with AbortError: that is a cancelled request, not a failed one. */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}

/** A read the client refuses. The error name says which check failed, so the client report shows it. */
function invalidRead(check: string): Error {
  const error = new Error('read_failed');
  error.name = `AnalyticsInvalidRead.${check}`;
  return error;
}

export async function readAnalytics<T>(url: string, signal?: AbortSignal): Promise<ReadResult<T>> {
  const response = await fetch(url, { signal, cache: 'no-store' });
  if (!response.ok) throw new AnalyticsReadError(response.status);
  const data: unknown = await response.json();
  const request = new URL(url, 'http://localhost');
  const path = request.pathname;
  const dataStamp = response.headers.get('X-Analytics-Data-Stamp');
  const asOf = response.headers.get('X-Analytics-As-Of');
  if (path.startsWith('/api/x-analytics/') && dataStamp !== null && !DATA_STAMP.test(dataStamp)) throw invalidRead('stamp');
  if (path === '/api/x-analytics/overview') {
    if (!validOverviewResponse(data)) throw invalidRead('overview');
    if (request.searchParams.get('calendar') === 'year' && typeof data.state !== 'string'
      && !validYearCalendar(data as OverviewData, asOf)) throw invalidRead('yearCalendar');
  }
  if (path === '/api/x-analytics/series' && !validSeriesResponse(data)) throw invalidRead('series');
  if (path === '/api/x-analytics/home' && !validHomeBundleResponse(data)) throw invalidRead('home');
  return { data: data as T, asOf, dataStamp, hasCsv: response.headers.get('X-Analytics-Has-Csv') === 'true' };
}

/** A page-local error group, not a data cache. Members live only while their owned read is required. */
export interface AnalyticsReadReporter {
  start: (key: symbol, retry: () => void) => void;
  fail: (key: symbol) => void;
  recover: (key: symbol) => void;
  retire: (key: symbol) => void;
  retry: () => void;
}

interface FailureMember { retry: () => void; status: 'pending' | 'ready' | 'failed'; retrying: boolean }
interface FailureState {
  selection: string; generation: number; members: Map<symbol, FailureMember>;
  notified: boolean; notifications: number; failed: boolean; retrying: boolean;
}
type FailureAction =
  | { type: 'selection'; selection: string }
  | { type: 'start'; generation: number; key: symbol; retry: () => void }
  | { type: 'fail' | 'recover' | 'retire'; generation: number; key: symbol }
  | { type: 'retry'; generation: number };

/** Membership and episode transitions are immutable; late generations cannot touch the current page. */
function reduceFailures(state: FailureState, action: FailureAction): FailureState {
  if (action.type === 'selection') return { selection: action.selection, generation: state.generation + 1,
    members: new Map(), notified: false, notifications: 0, ...EMPTY_FAILURES };
  if (action.generation !== state.generation) return state;
  const member = action.type === 'retry' ? undefined : state.members.get(action.key);
  if (action.type === 'retry' && (state.retrying || !state.failed)) return state;
  if (action.type === 'start' && member && member.retry === action.retry && (member.status === 'failed' || member.status === 'pending')) return state;
  const members = new Map(state.members);
  let notified = state.notified, notifications = state.notifications, retiredFailed = false;
  if (action.type === 'retry') {
    notified = false;
    for (const [key, member] of members) if (member.status === 'failed') members.set(key, { ...member, retrying: true });
  } else {
    if (action.type === 'start') {
      const status = member?.status === 'failed' ? 'failed' : 'pending';
      members.set(action.key, { retry: action.retry, status, retrying: member?.retrying ?? false });
    } else {
      if (!member) return state;
      if (action.type === 'retire') {
        members.delete(action.key);
        retiredFailed = member.status === 'failed';
      } else {
        members.set(action.key, { ...member, status: action.type === 'fail' ? 'failed' : 'ready', retrying: false });
        if (action.type === 'fail' && !notified) { notified = true; notifications += 1; }
      }
    }
  }
  let failed = false, retrying = false, ready = true;
  for (const member of members.values()) {
    failed ||= member.status === 'failed';
    retrying ||= member.retrying;
    ready &&= member.status === 'ready';
  }
  if (ready || (retiredFailed && !failed)) notified = false;
  return { ...state, members, notified, notifications, failed, retrying };
}

export function useAnalyticsFailures(selection: string) {
  const t = useTranslations('xAnalytics');
  const [state, dispatch] = useReducer(reduceFailures, selection, (selection): FailureState => ({
    selection, generation: 0, members: new Map(), notified: false, notifications: 0, ...EMPTY_FAILURES,
  }));
  if (state.selection !== selection) dispatch({ type: 'selection', selection });
  const latest = useRef(state);
  useLayoutEffect(() => { latest.current = state; }, [state]);
  const delivered = useRef({ generation: state.generation, count: 0 });
  useLayoutEffect(() => {
    if (delivered.current.generation !== state.generation) delivered.current = { generation: state.generation, count: 0 };
    while (delivered.current.count < state.notifications) {
      delivered.current.count += 1;
      notify({ type: 'error', title: t('readFailed') });
    }
  }, [state.generation, state.notifications, t]);
  const generation = state.generation;
  const reporter = useMemo<AnalyticsReadReporter>(() => ({
    start(key, retry) { dispatch({ type: 'start', generation, key, retry }); },
    fail(key) { dispatch({ type: 'fail', generation, key }); },
    recover(key) { dispatch({ type: 'recover', generation, key }); },
    retire(key) { dispatch({ type: 'retire', generation, key }); },
    retry() {
      const current = latest.current;
      if (current.generation !== generation || current.retrying || !current.failed) return;
      dispatch({ type: 'retry', generation });
      for (const member of current.members.values()) if (member.status === 'failed') member.retry();
    },
  }), [generation]);
  return { reporter, failed: state.failed, retrying: state.retrying };
}

export type AnalyticsReadQueue = RefObject<Promise<void> | null>;
/** Default consumers retain local episodes. Controlled consumers report every current attempt. */
export function useAnalyticsRead<T>(url: string | null, onFailure?: () => void, reporter?: AnalyticsReadReporter, enabled = true, queueRef?: AnalyticsReadQueue, reuse = false, settled = true) {
  const t = useTranslations('xAnalytics');
  const owner = useTabMemory();
  const memory = reuse ? owner : null;
  const cacheKey = url === null ? null : (() => {
    const parsed = new URL(url, 'http://localhost');
    parsed.searchParams.delete('revision'); parsed.searchParams.delete('refresh');
    return parsed.pathname + parsed.search;
  })();
  const generation = useSyncExternalStore(
    useCallback((listener) => memory?.subscribe(listener) ?? (() => {}), [memory]),
    useCallback(() => cacheKey === null ? 0 : memory?.generation('analytics', [cacheKey]) ?? 0, [memory, cacheKey]),
    () => 0,
  );
  const known = cacheKey === null ? null : memory?.peek<ReadResult<T>>('analytics', [cacheKey]) ?? null;
  const callbacks = useRef({ onFailure, reporter, t });
  useEffect(() => { callbacks.current = { onFailure, reporter, t }; }, [onFailure, reporter, t]);
  const [key] = useState(() => Symbol('analytics-read'));
  const identity = url === null ? null : (() => {
    const parsed = new URL(url, 'http://localhost');
    parsed.searchParams.delete('revision'); parsed.searchParams.delete('asOf'); parsed.searchParams.delete('refresh');
    return JSON.stringify([memory?.owner ?? null, parsed.pathname + parsed.search]);
  })();
  const [read, setRead] = useState<{ url: string | null; identity: string | null; result: ReadResult<T> | null; busy: boolean; failed: boolean; revision: number }>({
    url: null, identity: null, result: null, busy: false, failed: false, revision: 0,
  });
  const [revision, setRevision] = useState(0);
  if (read.url !== url || read.revision !== revision) setRead({
    url, identity, result: known ?? (read.identity === identity ? read.result : null), busy: url !== null && !known,
    failed: read.identity === identity && read.failed, revision,
  });
  const episode = useRef({ identity, failed: false });
  const request = useRef<{ url: string; revision: number; generation: number; controller: AbortController } | null>(null);
  useEffect(() => {
    return () => { request.current?.controller.abort(); request.current = null; };
  }, [url, revision, generation]);
  const retry = useCallback(() => { memory?.invalidate('analytics'); episode.current.failed = false; setRevision((n) => n + 1); }, [memory]);
  useEffect(() => {
    if (url === null) return;
    reporter?.start(key, retry);
    return () => reporter?.retire(key);
  }, [url, reporter, key, retry]);
  useEffect(() => {
    if (url === null || !enabled || memory?.active === false) return;
    if (request.current?.url === url && request.current.revision === revision && request.current.generation === generation) return;
    if (episode.current.identity !== identity) episode.current = { identity, failed: false };
    const controller = new AbortController();
    reporter?.start(key, retry);
    request.current = { url, revision, generation, controller };
    const load = async () => {
      if (controller.signal.aborted) return;
      const read = () => readAnalytics<T>(url, memory ? undefined : controller.signal);
      await (memory && cacheKey !== null ? memory.read('analytics', [cacheKey], TAB_MEMORY_MS, read, {
        settled: (result) => settled && settledAnalyticsRead(result),
      }) : read()).then((data) => {
        if (controller.signal.aborted) return;
        episode.current.failed = false;
        setRead({ url, identity, result: data, busy: false, failed: false, revision });
        callbacks.current.reporter?.recover(key);
      }).catch((error: unknown) => {
        // An aborted or superseded read never sets the error: the newer read decides the state.
        if (controller.signal.aborted || request.current?.controller !== controller || isAbortError(error)
          || error instanceof RetiredTabRead || memory?.active === false) return;
        if (error instanceof AnalyticsReadError && error.status === 401) memory?.retire();
        reportClientError(error);
        setRead((previous) => ({ ...previous, busy: false, failed: true, revision }));
        if (callbacks.current.reporter) callbacks.current.reporter.fail(key);
        else if (!episode.current.failed) {
          episode.current.failed = true;
          if (callbacks.current.onFailure) callbacks.current.onFailure();
          else notify({ type: 'error', title: callbacks.current.t('readFailed') });
        }
      });
    };
    if (queueRef) queueRef.current = (queueRef.current ?? Promise.resolve()).then(load);
    else void load();
  }, [url, identity, revision, generation, enabled, key, queueRef, reporter, retry, cacheKey, memory, settled]);
  return { result: memory?.active === false ? null : read.identity === identity ? read.result ?? known : known,
    busy: memory?.active !== false && url !== null && (read.url !== url || read.busy || read.revision !== revision),
    failed: memory?.active === false || read.identity === identity && read.failed, retry };
}

/** Full Analytics owns these entries; Home's smaller bundle and detail protocol stay separate. */
export function useAnalyticsTabRead<T>(url: string | null, reporter: AnalyticsReadReporter, settled = true) {
  return useAnalyticsRead<T>(url, undefined, reporter, true, undefined, true, settled);
}

export function settledAnalyticsRead<T>(result: ReadResult<T>): boolean {
  if (!result.data || typeof result.data !== 'object') return false;
  const data = result.data as Record<string, unknown>;
  if (typeof data.state === 'object' && data.state !== null) return !needsLiveRead(data.state as LiveState);
  if (data.state === 'empty_history') return !needsLiveRead(data as unknown as LiveState);
  const coverage = data.coverage as { status?: string } | undefined;
  return coverage?.status !== 'collecting' && coverage?.status !== 'partial';
}

export interface AnalyticsSeriesRead<T> { result: ReadResult<T> | null; busy: boolean; failed: boolean; retry: () => void }

export function needsLiveRead(state: LiveState): boolean {
  return state.coverage.status === 'collecting' || state.coverage.status === 'partial' || state.windowPending
    || ((state.activity === 'paused' || state.activity === 'resuming') && state.pendingReturnRefresh);
}

/** Bounded, visible-tab-only progress; reporting never resets the native budget or starts a new loop. */
export function useAnalyticsLiveState(initial: LiveState | null, view: string, onSettled: () => void, reporter?: AnalyticsReadReporter) {
  const t = useTranslations('xAnalytics');
  const [live, setLive] = useState<{ view: string; initial: LiveState; state: LiveState } | null>(null);
  const settle = useRef(onSettled);
  const budget = useRef({ view, count: 0, interactionStarted: false, errorEpisode: false });
  useEffect(() => { settle.current = onSettled; }, [onSettled]);
  useEffect(() => {
    if (!initial) return;
    let state = initial;
    if (budget.current.view !== view) budget.current = { view, count: 0, interactionStarted: false, errorEpisode: false };
    const episode = budget.current;
    const key = Symbol('analytics-live-state');
    let active = needsLiveRead(state);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let stopped = false;
    let polling = false;
    const schedule = () => {
      if (stopped || !active || episode.count >= 40 || document.visibilityState !== 'visible') { reporter?.retire(key); return; }
      reporter?.start(key, () => { episode.errorEpisode = false; schedule(); });
      if (timer !== undefined || polling) return;
      timer = setTimeout(async () => {
        timer = undefined;
        if (document.visibilityState !== 'visible') { reporter?.retire(key); return; }
        episode.count += 1;
        controller = new AbortController();
        polling = true;
        try {
          const result = await readAnalytics<LiveState | NoAccount>('/api/x-analytics/state', controller.signal);
          if (stopped || controller.signal.aborted) return;
          if ('state' in result.data) { active = false; reporter?.retire(key); return; }
          state = result.data;
          episode.errorEpisode = false;
          reporter?.recover(key);
          setLive({ view, initial, state });
          active = needsLiveRead(state);
          if (!active) settle.current();
        } catch {
          if (!stopped && !controller.signal.aborted) {
            if (reporter) reporter.fail(key);
            else if (!episode.errorEpisode) { episode.errorEpisode = true; notify({ type: 'error', title: t('readFailed') }); }
          }
        } finally { polling = false; }
        schedule();
      }, 15_000);
    };
    const visibility = () => {
      if (document.visibilityState !== 'visible') {
        clearTimeout(timer); timer = undefined;
        reporter?.retire(key);
        if (reporter) controller?.abort();
      } else schedule();
    };
    const interaction = () => {
      if (document.visibilityState !== 'visible' || episode.interactionStarted || initial.activity !== 'paused') return;
      episode.interactionStarted = true; active = true; schedule();
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pointerdown', interaction); window.addEventListener('keydown', interaction); window.addEventListener('popstate', interaction);
    schedule();
    return () => {
      stopped = true; clearTimeout(timer); controller?.abort(); reporter?.retire(key);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pointerdown', interaction); window.removeEventListener('keydown', interaction); window.removeEventListener('popstate', interaction);
    };
    // A view starts one bounded episode. Counts are not reset by its own progress responses.
  }, [view, initial, t, reporter]);
  return live?.view === view && live.initial === initial ? live.state : initial;
}
