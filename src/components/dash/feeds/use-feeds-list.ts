'use client';




import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RetiredTabRead, TAB_MEMORY_MS, useTabMemory } from '../tab-memory';

import {
  FeedsRequestError,
  disconnectKindOf,
  feedsRequest,
  feedCacheAuthoritySchema,
  feedProducerFields,
  type Feed,
  type FeedPatchBody,
  type FeedPresetOption,
  type FeedsDisconnectKind,
  type FeedsListResponse,
  type NewFeedBody,
  type FeedCacheAuthority,
} from './feeds-api';

const ACTIVE_FEED_STORAGE_KEY = 'pm.feeds.active';

export type FeedsListStatus =
  | { kind: 'loading' }
  | { kind: 'ready'; readState?: 'failed' | 'retrying' }
  | { kind: 'error' }
  | { kind: 'disconnected'; reason: FeedsDisconnectKind };

export type FeedWriteResult = { ok: true } | { ok: false; status: number; code: string | null };

function readStoredActive(): string | null {
  if (typeof window === 'undefined') return null;
  const addressed = new URLSearchParams(window.location.search).get('feed');
  if (addressed) return addressed;
  try {
    return window.localStorage.getItem(ACTIVE_FEED_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeActive(id: string | null) {
  try {
    if (id) window.localStorage.setItem(ACTIVE_FEED_STORAGE_KEY, id);
    else window.localStorage.removeItem(ACTIVE_FEED_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in privacy mode; the in-memory selection still works.
  }
}

function writeFailure(error: unknown): FeedWriteResult {
  return error instanceof FeedsRequestError
    ? { ok: false, status: error.status, code: error.code }
    : { ok: false, status: 0, code: null };
}

export interface FeedsList {
  status: FeedsListStatus;
  feeds: Feed[];
  presets: FeedPresetOption[];
  activeFeed: Feed | null;
  cacheAuthority: FeedCacheAuthority | null;
  authLost: boolean;
  provenancePending: boolean;
  /** Feeds whose mutation controls are disabled: a write is pending or awaits reconciliation. */
  locked: ReadonlySet<string>;
  reconcileFailed: boolean;
  /** Bumped by every confirmed write and reconciliation: the active feed's posts reload. */
  reloadToken: number;
  load: () => Promise<'ok' | 'stale' | 'failed'>;
  reconcile: () => Promise<void>;
  selectFeed: (id: string) => void;
  patchFeed: (id: string, patch: FeedPatchBody) => Promise<FeedWriteResult>;
  deleteFeed: (id: string) => Promise<FeedWriteResult>;
  createFeeds: (body: NewFeedBody) => Promise<FeedWriteResult & { created?: Feed[] }>;
  /** Re-reads after a create; a failure keeps the rows the POST already returned. */
  refresh: () => Promise<'ok' | 'stale' | 'failed'>;
}

export function useFeedsList(): FeedsList {
  const memory = useTabMemory();
  const known = memory?.peek<FeedsListResponse>('feeds');
  const [status, setStatus] = useState<FeedsListStatus>(known ? { kind: 'ready' } : { kind: 'loading' });
  const [feeds, setFeeds] = useState<Feed[]>(known?.feeds ?? []);
  const [presets, setPresets] = useState<FeedPresetOption[]>(known?.presets ?? []);
  const [cacheAuthority, setCacheAuthority] = useState<FeedCacheAuthority | null>(() => {
    const authority = feedCacheAuthoritySchema.safeParse(known?.cacheAuthority);
    return authority.success ? authority.data : null;
  });
  const [authLost, setAuthLost] = useState(false);
  const [provenancePending, setProvenancePending] = useState(false);
  const provenanceInvalidated = useRef(false);
  const [storedActiveId, setStoredActiveId] = useState<string | null>(readStoredActive);
  /** Feeds whose write is pending or not yet reconciled after a failure. */
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const [reconcileFailed, setReconcileFailed] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const generation = useRef(0);
  const pending = useRef(new Set<string>());
  /** Failed writes awaiting an authoritative re-read, with the failure sequence number. */
  const unreconciled = useRef(new Map<string, number>());
  const failureSeq = useRef(0);
  const reconciling = useRef(false);
  const mounted = useRef(true);
  const feedsRef = useRef(feeds);
  useEffect(() => { feedsRef.current = feeds; }, [feeds]);
  const activeIdRef = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const syncLocks = useCallback(() => {
    setLocked(new Set([...pending.current, ...unreconciled.current.keys()]));
  }, []);

  /** One authoritative re-read; `stale` when a later write or re-read superseded it. */
  const readList = useCallback(async (force = true, failureOwner: 'caller' | 'list' = 'caller'): Promise<'ok' | 'stale' | 'failed'> => {
    const own = ++generation.current;
    if (force && failureOwner === 'caller') memory?.invalidate('feeds');
    try {
      const read = () => feedsRequest<FeedsListResponse>('/api/feeds', { method: 'GET' });
      const body = memory ? await memory.read('feeds', [], TAB_MEMORY_MS, read, { force }) : await read();
      if (own !== generation.current || !mounted.current) return 'stale';
      setFeeds(body.feeds);
      setPresets(body.presets);
      const authority = feedCacheAuthoritySchema.safeParse(body.cacheAuthority);
      setCacheAuthority(authority.success ? authority.data : null);
      provenanceInvalidated.current = false;
      setProvenancePending(false);
      setAuthLost(false);
      setStatus({ kind: 'ready' });
      return 'ok';
    } catch (error) {
      if (error instanceof RetiredTabRead || memory?.active === false) return 'stale';
      if (own !== generation.current || !mounted.current) return 'stale';
      // An unavailable cache-authority read cannot strand a confirmed mutation. Fall
      // back to ordinary live memory loading only; no saved data/cursor is authorized.
      if (provenanceInvalidated.current) setCacheAuthority(null);
      provenanceInvalidated.current = false;
      setProvenancePending(false);
      const reason = disconnectKindOf(error);
      const scopeLost = error instanceof FeedsRequestError && (error.status === 401 || error.status === 403);
      if (reason || scopeLost) {
        if (scopeLost) memory?.retire();
        else memory?.invalidate('feeds');
        setFeeds([]);
        setCacheAuthority(null);
        setAuthLost(true);
      }
      if (reason) setStatus({ kind: 'disconnected', reason });
      else if (scopeLost) setStatus({ kind: 'error' });
      else if (failureOwner === 'list') setStatus((current) => current.kind === 'ready'
        ? { kind: 'ready', readState: 'failed' } : { kind: 'error' });
      return 'failed';
    }
  }, [memory]);

  const load = useCallback(async () => {
    setStatus((current) => (current.kind === 'ready' ? { kind: 'ready', readState: 'retrying' } : { kind: 'loading' }));
    return readList(true, 'list');
  }, [readList]);

  useEffect(() => {
    let lastAttempt = -Infinity;
    const revalidate = () => {
      if (document.visibilityState === 'hidden' || memory?.fresh('feeds', [], TAB_MEMORY_MS)) return;
      if (memory ? !memory.admitPassive('feeds', 60_000) : Date.now() - lastAttempt < 60_000) return;
      lastAttempt = Date.now();
      void readList(false, 'list');
    };
    document.addEventListener('visibilitychange', revalidate);
    return () => document.removeEventListener('visibilitychange', revalidate);
  }, [readList, memory]);

  useEffect(() => {
    // The initial read sets state only after its await resolves (the rule cannot see through it).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void readList(false, 'list');
  }, [readList]);

  /**
   * ONE reconciliation loop for every failed write (review F2): a second failure while a loop runs
   * joins it instead of starting a rival loop whose reads would keep superseding each other. A
   * landed read clears exactly the failures recorded before it started (a later failure may have
   * committed after that snapshot), and the loop re-reads until none remain. A read superseded by
   * a later write is repeated; a failed read stops the loop with an explicit Retry.
   */
  const reconcile = useCallback(async () => {
    if (reconciling.current) return;
    reconciling.current = true;
    setReconcileFailed(false);
    try {
      while (unreconciled.current.size > 0) {
        const failuresBefore = failureSeq.current;
        const result = await readList();
        if (!mounted.current) return;
        if (result === 'failed') {
          setReconcileFailed(true);
          return;
        }
        if (result === 'ok') {
          for (const [id, seq] of unreconciled.current) if (seq <= failuresBefore) unreconciled.current.delete(id);
          syncLocks();
          setReloadToken((token) => token + 1);
        }
      }
    } finally {
      reconciling.current = false;
    }
  }, [readList, syncLocks]);

  const beginWrite = useCallback((id: string) => {
    if (pending.current.has(id) || unreconciled.current.has(id)) return false;
    pending.current.add(id);
    memory?.invalidate('feeds');
    generation.current += 1;
    syncLocks();
    return true;
  }, [syncLocks, memory]);

  const failWrite = useCallback((id: string) => {
    pending.current.delete(id);
    failureSeq.current += 1;
    unreconciled.current.set(id, failureSeq.current);
    syncLocks();
    void reconcile();
  }, [reconcile, syncLocks]);

  const patchFeed = useCallback(async (id: string, patch: FeedPatchBody): Promise<FeedWriteResult> => {
    if (!beginWrite(id)) return { ok: false, status: 409, code: 'locked' };
    try {
      const body = await feedsRequest<{ feed: Feed }>(`/api/feeds/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
      memory?.invalidate('feeds');
      if (!mounted.current) return { ok: true };
      generation.current += 1;
      pending.current.delete(id);
      const previous = feedsRef.current.find((feed) => feed.id === id);
      const producerChanged = !previous || JSON.stringify(feedProducerFields(previous)) !== JSON.stringify(feedProducerFields(body.feed));
      setFeeds((current) => current.map((feed) => (feed.id === id ? body.feed : feed)));
      if (producerChanged) {
        setCacheAuthority(null);
        provenanceInvalidated.current = true;
        setProvenancePending(true);
        setReloadToken((token) => token + 1);
      }
      syncLocks();
      // PATCH acknowledgement owns form completion; the independent provenance read must
      // not keep successful keyword drafts/actions pending until another GET finishes.
      void readList();
      return { ok: true };
    } catch (error) {
      if (error instanceof FeedsRequestError && (error.status === 401 || error.status === 403)) memory?.retire();
      if (mounted.current) failWrite(id);
      return writeFailure(error);
    }
  }, [beginWrite, failWrite, readList, syncLocks, memory]);

  const deleteFeed = useCallback(async (id: string): Promise<FeedWriteResult> => {
    if (!beginWrite(id)) return { ok: false, status: 409, code: 'locked' };
    try {
      await feedsRequest<void>(`/api/feeds/${encodeURIComponent(id)}`, { method: 'DELETE' });
      memory?.invalidate('feeds');
      if (!mounted.current) return { ok: true };
      generation.current += 1;
      pending.current.delete(id);
      const current = feedsRef.current;
      const index = current.findIndex((feed) => feed.id === id);
      const rest = current.filter((feed) => feed.id !== id);
      setFeeds(rest);
       
      // when the last was deleted).
      if (activeIdRef.current === id) {
        const next = rest[Math.min(Math.max(index, 0), rest.length - 1)] ?? null;
        storeActive(next?.id ?? null);
        setStoredActiveId(next?.id ?? null);
      }
      syncLocks();
      return { ok: true };
    } catch (error) {
      if (error instanceof FeedsRequestError && (error.status === 401 || error.status === 403)) memory?.retire();
      if (mounted.current) failWrite(id);
      return writeFailure(error);
    }
  }, [beginWrite, failWrite, syncLocks, memory]);

  const createFeeds = useCallback(async (body: NewFeedBody): Promise<FeedWriteResult & { created?: Feed[] }> => {
    memory?.invalidate('feeds');
    try {
      const result = await feedsRequest<{ feeds: Feed[] }>('/api/feeds', { method: 'POST', body });
      memory?.invalidate('feeds');
      if (!mounted.current) return { ok: true, created: result.feeds };
      generation.current += 1;
      setCacheAuthority(null);
      provenanceInvalidated.current = true;
      setProvenancePending(true);
      setFeeds((current) => {
        const known = new Set(current.map((feed) => feed.id));
        return [...current, ...result.feeds.filter((feed) => !known.has(feed.id))]
          // A newly created row has no resolved producer identity until the list read.
          .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
      });
      setStatus({ kind: 'ready' });
      return { ok: true, created: result.feeds };
    } catch (error) {
      if (error instanceof FeedsRequestError && (error.status === 401 || error.status === 403)) memory?.retire();
      return writeFailure(error);
    }
  }, [memory]);

  const selectFeed = useCallback((id: string) => {
    storeActive(id);
    setStoredActiveId(id);
    const url = new URL(window.location.href);
    if (url.searchParams.get('view') === 'feeds' && url.searchParams.get('feed') !== id) {
      url.searchParams.set('feed', id);
      window.history.pushState(window.history.state, '', url);
    }
  }, []);

   
  const activeFeed = useMemo(
    () => feeds.find((feed) => feed.id === storedActiveId) ?? feeds[0] ?? null,
    [feeds, storedActiveId],
  );
  useEffect(() => { activeIdRef.current = activeFeed?.id ?? null; }, [activeFeed]);

  useEffect(() => {
    const traverse = () => setStoredActiveId(readStoredActive());
    window.addEventListener('popstate', traverse);
    return () => window.removeEventListener('popstate', traverse);
  }, []);
  useEffect(() => {
    if (status.kind !== 'ready') return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('view') !== 'feeds') return;
    if (activeFeed) url.searchParams.set('feed', activeFeed.id);
    else url.searchParams.delete('feed');
    window.history.replaceState(window.history.state, '', url);
  }, [activeFeed, status.kind]);

  if (memory?.active === false) return { status: { kind: 'error' }, feeds: [], presets: [], activeFeed: null, cacheAuthority: null,
    authLost: true, provenancePending: false, locked, reconcileFailed, reloadToken, load, reconcile, selectFeed, patchFeed, deleteFeed, createFeeds, refresh: readList };
  return {
    status,
    feeds,
    presets,
    activeFeed,
    cacheAuthority,
    authLost,
    provenancePending,
    locked,
    reconcileFailed,
    reloadToken,
    load,
    reconcile,
    selectFeed,
    patchFeed,
    deleteFeed,
    createFeeds,
    refresh: readList,
  };
}
