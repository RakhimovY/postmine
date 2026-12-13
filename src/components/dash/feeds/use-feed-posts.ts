'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FEEDS_RESULT_PROTOCOL, FeedsRequestError, disconnectKindOf, feedPostsResponseSchema, feedsRequest,
  isAbortError, sameFeedAuthority, feedProducerFields,
  type Feed, type FeedCacheAuthority, type FeedPost, type FeedPostsResponse,
  type FeedsDisconnectKind, type FeedsMode,
} from './feeds-api';
import {
  SAVED_FEED_POLICY, acceptFeedHead, appendFeedWalk, feedWalkExclusions, pendingFeedMetadata,
  proveSavedFeed, provenRepliedPostIds, readerFromPage, savedFeedKey, savedFeedStore,
  type FeedAnchor, type SavedFeedReader,
} from './saved-feed';
import { forgetReplied } from '../engage/replied-marks';

export type FeedPostsPhase = { kind: 'loading' | 'ready' | 'error' | 'paused' } | { kind: 'disconnected'; reason: FeedsDisconnectKind };
export type FeedNextPageStop = 'failed' | 'paused' | null;
export interface FeedPendingHead { ids: string[]; authors: string[]; count: number }
export interface FeedAcceptance { targetId: string | null; scroll: 'head' }
export interface FeedPostsState {
  readerKey: string;
  phase: FeedPostsPhase;
  posts: FeedPost[];
  hasMore: boolean;
  loadingMore: boolean;
  nextPageStop: FeedNextPageStop;
  coverage: 'complete' | 'partial' | null;
  memberCount: number | null;
  pendingHead: FeedPendingHead | null;
  acceptPending: () => Promise<FeedAcceptance | null>;
  gapAfterId: string | null;
  anchor: FeedAnchor | null;
  saveAnchor: (anchor: FeedAnchor) => void;
  retry: () => void;
  /** A positive settled reader intent; the screen consumes input before calling this. */
  loadMore: () => void;
}
export interface FeedPostsInput {
  feed: Feed | null;
  mode: FeedsMode;
  includeReplied: boolean;
  reloadToken: number;
  projectId: string;
  authority: FeedCacheAuthority | null;
  authLost?: boolean;
  recoverAuthority: () => Promise<'ok' | 'stale' | 'failed'>;
  onFailure?: (error: unknown) => void;
}
interface Snapshot {
  key: string; phase: FeedPostsPhase; reader: SavedFeedReader | null;
  loadingMore: boolean; nextPageStop: FeedNextPageStop; anchor: FeedAnchor | null;
}
interface Recovery { identityUsed: boolean; cursorUsed: boolean }
interface Session {
  key: string; epoch: number; active: boolean; busy: boolean; reader: SavedFeedReader | null;
  controller: AbortController; revision: number; persistence: boolean; anchor: FeedAnchor | null;
  recovery: Recovery; lastAttempt: number; writes: Promise<void>;
}
interface DocumentWork { epoch: number; settled: Promise<void> }
interface ReloadIntent { key: string; spent: boolean; retired: boolean }
// Document scope: StrictMode and remount never replenish a consumed logical reload.
const documents = new WeakMap<Document, { reload: ReloadIntent | null; initialized: boolean; initialInputs: string | null; work: Map<string, DocumentWork>; lastAttempt: Map<string, number> }>();

function documentState() {
  let state = documents.get(document);
  if (!state) { state = { reload: null, initialized: false, initialInputs: null, work: new Map(), lastAttempt: new Map() }; documents.set(document, state); }
  return state;
}

function initialReload(key: string, feedId: string, initialInputs: string): ReloadIntent | null {
  const state = documentState();
  if (state.initialized) {
    if (state.reload?.key !== key) { if (state.reload) state.reload.retired = true; return null; }
    return state.reload;
  }
  state.initialized = true;
  if (state.initialInputs !== initialInputs) return null;
  const entry = typeof performance.getEntriesByType === 'function' ? performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined : undefined;
  if (!entry || entry.type !== 'reload') return null;
  try {
    const initial = new URL(entry.name);
    const current = new URL(window.location.href);
    if (initial.origin !== current.origin || initial.pathname !== current.pathname
      || initial.searchParams.get('view') !== 'feeds' || current.searchParams.get('view') !== 'feeds'
      || (initial.searchParams.has('feed') && initial.searchParams.get('feed') !== feedId)) return null;
    state.reload = { key, spent: false, retired: false };
    return state.reload;
  } catch { return null; }
}

function emptySnapshot(key: string): Snapshot {
  return { key, phase: { kind: 'loading' }, reader: null, loadingMore: false, nextPageStop: null, anchor: null };
}

export function useFeedPosts(input: FeedPostsInput): FeedPostsState {
  const effectiveMode = input.feed?.kind === 'people' ? 'latest' : input.mode;
  const identity = input.authority?.identities.find((candidate) => candidate.feedId === input.feed?.id
    && candidate.mode === effectiveMode && candidate.includeReplied === input.includeReplied) ?? null;
  // Render-time stamp prevents an old owner/config/project from flashing before effect cleanup.
  const descriptor = identity ? input.feed?.id : input.feed && [input.feed.id, ...feedProducerFields(input.feed)];
  const key = JSON.stringify([identity, input.projectId, descriptor, effectiveMode, input.includeReplied, input.reloadToken, input.authLost]);
  const logicalKey = JSON.stringify([input.projectId, input.feed?.id, effectiveMode, input.includeReplied]);
  const recovery = useRef<{ key: string; value: Recovery }>({ key: logicalKey, value: { identityUsed: false, cursorUsed: false } });
  const [snapshot, setSnapshot] = useState<Snapshot>(() => emptySnapshot(key));
  const current = snapshot.key === key ? snapshot : emptySnapshot(key);
  const sessionRef = useRef<Session | null>(null);
  const epochRef = useRef(0);
  const latest = useRef(input);
  useEffect(() => { latest.current = input; });
  const methods = useRef<{ page: (retry?: boolean) => void; retry: () => void; accept: () => Promise<FeedAcceptance | null> } | null>(null);

  useEffect(() => {
    const doc = documentState();
    const initialInputs = JSON.stringify([input.projectId, input.mode, input.includeReplied]);
    doc.initialInputs ??= initialInputs;
    if (input.authLost) {
      const previous = sessionRef.current;
      if (previous?.reader) {
        void savedFeedStore.purgeOwner(previous.reader.identity.scope);
        previous.reader = null; previous.anchor = null; previous.controller.abort();
      }
    }
    if (!input.feed) {
      methods.current = null;
      return () => {
        if (new URLSearchParams(window.location.search).get('view') !== 'feeds') {
          doc.initialized = true;
          if (doc.reload) doc.reload.retired = true;
        }
      };
    }
    // A confirmed mutation invalidates provenance until its authoritative list read settles.
    if (input.authority && !identity) { methods.current = null; return; }
    if (recovery.current.key !== logicalKey) recovery.current = { key: logicalKey, value: { identityUsed: false, cursorUsed: false } };
    const epoch = ++epochRef.current;
    const session: Session = { key, epoch, active: true, busy: false, reader: null, controller: new AbortController(),
      revision: 0, persistence: identity?.protocol === FEEDS_RESULT_PROTOCOL && typeof navigator.locks?.request === 'function',
      anchor: null, recovery: recovery.current.value, lastAttempt: 0, writes: Promise.resolve() };
    sessionRef.current = session;
    const cacheKey = identity ? savedFeedKey(identity, input.projectId) : logicalKey;
    const reload = initialReload(cacheKey, input.feed.id, initialInputs);
    let cadenceTimer: number | null = null;
    const valid = () => session.active && sessionRef.current === session && epochRef.current === epoch;
    const visible = () => valid() && document.visibilityState !== 'hidden';
    const publish = (patch: Partial<Snapshot> = {}) => {
      if (!valid()) return;
      setSnapshot((stored) => ({
        ...(stored.key === key ? stored : emptySnapshot(key)),
        key, phase: session.reader ? { kind: 'ready' } : stored.key === key ? stored.phase : { kind: 'loading' },
        reader: session.reader, loadingMore: false, anchor: session.anchor, ...patch,
      }));
    };
    const persist = () => {
      const reader = session.reader;
      if (!session.persistence || !reader) return;
      session.writes = session.writes.then(async () => {
        if (!valid() || !session.persistence) return;
        const receipt = crypto.randomUUID();
        const expected = session.revision;
        const result = await savedFeedStore.commit(reader, expected, receipt);
        if (result.kind === 'committed') session.revision = result.revision;
        else if (result.kind === 'oversize') session.revision = 0; // Its own obsolete entry was removed; later fitting COMPLETE state can save again.
        else if (result.kind === 'unknown') {
          const revision = await savedFeedStore.reconcile(reader.identity, reader.projectId, expected, receipt);
          if (revision !== null) session.revision = revision;
          else session.persistence = false;
        } else session.persistence = false; // Never blindly rebase stale memory over a peer.
      });
    };
    const invalidateAuth = (error: unknown) => {
      const reason = disconnectKindOf(error);
      if (!reason && !(error instanceof FeedsRequestError && error.status === 401)) return false;
      session.controller.abort(); session.reader = null; session.anchor = null; session.persistence = false;
      if (identity) void savedFeedStore.purgeOwner(identity.scope);
      publish({ phase: reason ? { kind: 'disconnected', reason } : { kind: 'error' } });
      return true;
    };
    const recover = async () => {
      if (session.recovery.identityUsed) return false;
      session.recovery.identityUsed = true;
      session.reader = null; session.anchor = null; session.persistence = false;
      publish({ phase: { kind: 'loading' } });
      const result = await latest.current.recoverAuthority();
      return result === 'ok';
    };
    const fetchPage = async (cursor?: string | null, exclusions?: string[]): Promise<FeedPostsResponse | null> => {
      const feed = input.feed!;
      const body: Record<string, unknown> = { feedId: feed.id, includeReplied: input.includeReplied };
      if (feed.kind === 'topic') body.mode = effectiveMode;
      if (cursor) { body.cursor = cursor; body.excludePostIds = exclusions ?? []; }
      const controller = session.controller;
      const raw = await feedsRequest<unknown>(feed.kind === 'topic' ? '/api/feeds/discover' : '/api/feeds/people', { method: 'POST', body, signal: controller.signal });
      if (!valid() || controller.signal.aborted) return null;
      const parsed = feedPostsResponseSchema.safeParse(raw);
      if (!parsed.success) throw new FeedsRequestError(200, 'invalid_feed_page');
      const page = parsed.data;
      if (identity && !sameFeedAuthority(identity, page.cacheIdentity)) {
        const recovered = await recover();
        if (!recovered || valid()) throw new FeedsRequestError(409, 'cache_identity_mismatch');
        return null;
      }
      if (!identity || identity.protocol !== FEEDS_RESULT_PROTOCOL || page.cacheIdentity.protocol !== FEEDS_RESULT_PROTOCOL) {
        session.persistence = false;
        // A live DTO with matching scope/config remains readable, but no foreign cursor escapes.
        page.cursor = null; page.hasMore = false;
      }
      return page;
    };
    const failure = (error: unknown, first: boolean, background = false) => {
      if (!valid() || isAbortError(error) || session.controller.signal.aborted) return;
      if (invalidateAuth(error)) return;
      const paused = error instanceof FeedsRequestError && error.status === 503 && error.code === 'feeds_paused';
      if (!session.reader && first) publish({ phase: { kind: paused ? 'paused' : 'error' } });
      else if (!background) publish({ nextPageStop: paused ? 'paused' : 'failed' });
      if (!paused) latest.current.onFailure?.(error);
    };
    const accept = async (): Promise<FeedAcceptance | null> => {
      if (!visible() || session.busy || !session.reader?.pending) return null;
      session.busy = true;
      const reader = session.reader;
      try {
        const proven = await proveSavedFeed(reader, Date.now() + SAVED_FEED_POLICY.budgetMs, session.controller.signal);
        if (!valid() || !proven?.pending) return null;
        session.reader = acceptFeedHead(proven, proven.pending);
        publish(); persist();
        return { targetId: session.reader.posts[0]?.id ?? null, scroll: 'head' };
      } catch (error) {
        if (!invalidateAuth(error)) {
          if (error instanceof FeedsRequestError && error.code === 'cache_identity_mismatch') await recover();
          else failure(error, false, true);
        }
        return null;
      } finally { session.busy = false; }
    };
    const head = async (immediate: boolean) => {
      const page = await fetchPage();
      if (!page || !valid()) return;
      if (!session.reader) session.reader = readerFromPage(page, input.projectId);
      else {
        const pending = session.reader.pending;
        // Repeated cadence accumulates distinct candidates, while the newest response owns
        // the walk cursor/ranking. No pending-head suppression or item-count cap.
        const known = new Set(page.posts.map((post) => post.id));
        const posts = [...page.posts, ...(pending?.posts.filter((post) => !known.has(post.id)) ?? [])];
        session.reader = { ...session.reader, pending: { ...page, posts }, resultsAt: Date.now() };
        if (immediate) {
          const proven = await proveSavedFeed(session.reader, Date.now() + SAVED_FEED_POLICY.budgetMs, session.controller.signal);
          if (!valid() || !proven?.pending) return;
          session.reader = acceptFeedHead(proven, proven.pending);
        }
      }
      publish({ nextPageStop: null }); persist();
    };
    const freshness = async (immediate: boolean) => {
      if (!visible() || session.busy || (immediate && (!reload || reload.spent || reload.retired))) return;
      session.busy = true;
      const predecessor = doc.work.get(cacheKey);
      const settlement = Promise.withResolvers<void>();
      const owned: DocumentWork = { epoch, settled: settlement.promise };
      doc.work.set(cacheKey, owned);
      try {
        // Own aborted predecessor may still hold the native lock through fetch settlement.
        // Await it before ifAvailable; a null grant AFTER this is genuinely foreign work.
        await predecessor?.settled;
        if (!visible() || (immediate && (!reload || reload.spent || reload.retired))) return;
        const dispatch = async () => {
          if (!visible()) return;
          if (!immediate && Date.now() - session.lastAttempt < SAVED_FEED_POLICY.cadenceMs) return;
          const receipt = crypto.randomUUID();
          if (session.persistence && identity) {
            await session.writes;
            if (!visible()) return;
            const claimed = await savedFeedStore.claim(identity, input.projectId, receipt, immediate);
            if (claimed === 'not-due') return;
            if (claimed === 'unavailable') session.persistence = false;
          }
          if (!visible()) { if (identity) await savedFeedStore.settle(identity, input.projectId, receipt); return; }
          if (immediate && reload) reload.spent = true;
          session.lastAttempt = Date.now(); doc.lastAttempt.set(cacheKey, session.lastAttempt);
          try { await head(immediate); await session.writes; }
          finally { if (identity && session.persistence) await savedFeedStore.settle(identity, input.projectId, receipt); }
        };
        if (typeof navigator.locks?.request === 'function' && identity) {
          await navigator.locks.request(`pm.feeds:${cacheKey}`, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
            if (lock) await dispatch();
            // Peer lock is never stolen/queued; keep the authorized reader.
          });
        } else { session.persistence = false; await dispatch(); }
      } catch (error) { failure(error, !session.reader, true); }
      finally {
        if (doc.work.get(cacheKey) === owned) doc.work.delete(cacheKey);
        settlement.resolve(); session.busy = false;
      }
    };
    const scheduleCadence = () => {
      if (!valid()) return;
      if (cadenceTimer !== null) window.clearTimeout(cadenceTimer);
      const remaining = session.lastAttempt + SAVED_FEED_POLICY.cadenceMs - Date.now();
      cadenceTimer = window.setTimeout(async () => {
        cadenceTimer = null;
        await freshness(false);
        if (valid()) cadenceTimer = window.setTimeout(scheduleCadence, SAVED_FEED_POLICY.cadenceMs);
      }, Math.max(0, remaining));
    };
    const page = () => {
      if (!visible() || session.busy || !session.reader?.walks.length) return;
      const walk = session.reader.walks[0];
      session.busy = true;
      publish({ loadingMore: true });
      void (async () => {
        try {
          const result = await fetchPage(walk.restartPending ? null : walk.cursor, feedWalkExclusions(walk));
          if (!result || !valid() || !session.reader) return;
          session.reader = walk.restartPending ? acceptFeedHead({ ...session.reader, walks: session.reader.walks.slice(1) }, result) : appendFeedWalk(session.reader, result);
          publish({ nextPageStop: null }); persist();
        } catch (error) {
          if (!valid() || isAbortError(error)) return;
          if (error instanceof FeedsRequestError && error.status === 400 && error.code === 'invalid_cursor' && !session.recovery.cursorUsed && session.reader) {
            session.recovery.cursorUsed = true;
            session.reader = { ...session.reader, walks: [{ ...walk, cursor: null, restartPending: true }, ...session.reader.walks.slice(1)] };
            // Recovery is deferred to NEXT positive reader intent. No reloadToken escape.
            publish(); persist();
          } else failure(error, false);
        } finally { session.busy = false; if (valid()) { publish({ loadingMore: false }); scheduleCadence(); } }
      })();
    };
    methods.current = { page, accept, retry: () => {
      if (session.reader) page();
      else if (!session.busy && visible()) {
        session.busy = true;
        publish({ phase: { kind: 'loading' } });
        void head(false).catch((error) => failure(error, true)).finally(() => { session.busy = false; });
      }
    } };
    const initialize = async () => {
      session.busy = true;
      const predecessor = doc.work.get(cacheKey);
      const settlement = Promise.withResolvers<void>();
      const owned: DocumentWork = { epoch, settled: settlement.promise };
      doc.work.set(cacheKey, owned);
      try {
        if (!valid()) return;
        if (session.persistence && identity) {
          const deadline = Date.now() + SAVED_FEED_POLICY.budgetMs;
          const cached = await savedFeedStore.read(identity, input.projectId, deadline);
          if (!valid()) return;
          if (cached) {
            let proven: SavedFeedReader | null = null;
            try { proven = await proveSavedFeed(cached.reader, deadline, session.controller.signal); }
            catch (error) {
              if (invalidateAuth(error)) return;
              if (error instanceof FeedsRequestError && error.code === 'cache_identity_mismatch') {
                await recover();
                if (valid()) failure(error, true);
                return;
              }
            }
            if (!valid()) return;
            if (proven) {
              session.reader = proven; session.revision = cached.revision;
              const anchor = cached.anchor;
              const originalIndex = anchor ? cached.reader.posts.findIndex((post) => post.id === anchor.id) : -1;
              const surviving = new Set(proven.posts.map((post) => post.id));
              const member = anchor && (surviving.has(anchor.id) ? anchor.id
                : cached.reader.posts.slice(originalIndex + 1).find((post) => surviving.has(post.id))?.id
                  ?? cached.reader.posts.slice(0, originalIndex).reverse().find((post) => surviving.has(post.id))?.id);
              session.anchor = anchor && member ? { id: member, offset: anchor.offset } : null;
              session.lastAttempt = cached.lastAttempt; publish();
            }
          }
        }
        if (reload || session.reader) await predecessor?.settled;
        if (!valid()) return;
        if (!visible()) return;
        session.lastAttempt = Math.max(session.lastAttempt, doc.lastAttempt.get(cacheKey) ?? 0);
        if (!session.reader) {
          // A cold normal head already satisfies document reload; never dispatch a second head.
          if (!visible()) return;
          if (reload && !reload.retired) reload.spent = true;
          session.lastAttempt = Date.now(); doc.lastAttempt.set(cacheKey, session.lastAttempt);
          await head(false);
        }
      } catch (error) { failure(error, !session.reader); }
      finally {
        session.busy = false;
        if (doc.work.get(cacheKey) === owned) doc.work.delete(cacheKey);
        settlement.resolve();
      }
      if (visible() && session.reader) await freshness(Boolean(reload && !reload.spent && !reload.retired));
      scheduleCadence();
    };
    void initialize();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { session.controller.abort(); return; }
      if (!valid()) return;
      session.controller = new AbortController();
      void observePeer();
    };
    const observePeer = async () => {
      if (!visible() || session.busy) return;
      if (identity && session.persistence) {
        const deadline = Date.now() + SAVED_FEED_POLICY.budgetMs;
        const cached = await savedFeedStore.read(identity, input.projectId, deadline);
        if (cached && cached.revision > session.revision && visible()) {
          try {
            const proven = await proveSavedFeed(cached.reader, deadline, session.controller.signal);
            if (proven && visible()) {
              session.reader = proven; session.revision = cached.revision; session.lastAttempt = cached.lastAttempt; publish();
              if (reload && !reload.spent && !reload.retired && proven.pending) { reload.spent = true; await accept(); }
            }
          } catch (error) { failure(error, false, true); }
        }
      }
      await freshness(Boolean(reload && !reload.spent && !reload.retired));
      scheduleCadence();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', observePeer);
    return () => {
      session.active = false; session.controller.abort();
      if (new URLSearchParams(window.location.search).get('view') !== 'feeds') {
        doc.initialized = true;
        if (doc.reload) doc.reload.retired = true;
      }
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', observePeer);
      if (cadenceTimer !== null) window.clearTimeout(cadenceTimer);
    };
    // Input values are frozen per keyed intent; callbacks are read from latest only.
  }, [key]);

  const loadMore = useCallback(() => { methods.current?.page(); }, []);
  const retry = useCallback(() => { methods.current?.retry(); }, []);
  const acceptPending = useCallback(async () => await methods.current?.accept() ?? null, []);
  const saveAnchor = useCallback((anchor: FeedAnchor) => {
    const session = sessionRef.current;
    if (!session?.reader || !session.reader.posts.some((post) => post.id === anchor.id)) return;
    session.anchor = anchor;
    if (session.persistence) {
      void session.writes.then(() => {
        if (session.persistence && session.reader) return savedFeedStore.anchor(session.reader.identity, session.reader.projectId, session.revision, anchor);
      });
    }
  }, []);
  return { readerKey: identity ? savedFeedKey(identity, input.projectId) : logicalKey,
    phase: current.phase, posts: current.reader?.posts ?? [], hasMore: Boolean(current.reader?.walks.length),
    loadingMore: current.loadingMore, nextPageStop: current.nextPageStop, coverage: current.reader?.coverage ?? null,
    memberCount: current.reader?.memberCount ?? null, pendingHead: current.reader ? pendingFeedMetadata(current.reader) : null,
    gapAfterId: current.reader?.walks[0]?.afterId ?? null, anchor: current.anchor, saveAnchor, retry, loadMore, acceptPending };
}



export function useServerRepliedPosts({ enabled, feedId, mode, projectId, posts, onFailure }: {
  enabled: boolean; feedId: string | null; mode: FeedsMode; projectId: string; posts: readonly FeedPost[]; onFailure: () => void;
}): { replied: ReadonlySet<string>; confirm: (postIds: readonly string[]) => void } {
  const [replied, setReplied] = useState<ReadonlySet<string>>(() => new Set());
  // Each asked id keeps the signal of its proof: an id whose proof was aborted by an unmount is asked again on remount.
  const asked = useRef(new Map<string, AbortSignal>());
  const lifetime = useRef<AbortController | null>(null);
  const failing = useRef(false);
  const latestFailure = useRef(onFailure);
  useEffect(() => { latestFailure.current = onFailure; });
  useEffect(() => () => { lifetime.current?.abort(); lifetime.current = null; }, []);
  const confirm = useCallback((postIds: readonly string[]) => {
    if (postIds.length) setReplied((current) => postIds.every((id) => current.has(id)) ? current : new Set([...current, ...postIds]));
  }, []);
  // The marks become redundant only once the server-known set that keeps the card hidden or dimmed has committed.
  useEffect(() => { forgetReplied(projectId, replied); }, [projectId, replied]);
  useEffect(() => {
    if (!enabled || !feedId) return;
    const ids = [...new Set(posts.map((post) => post.id))].filter((id) => /^\d{1,20}$/.test(id) && (asked.current.get(id)?.aborted ?? true));
    if (!ids.length) return;
    lifetime.current ??= new AbortController();
    const { signal } = lifetime.current;
    for (const id of ids) asked.current.set(id, signal);
    void provenRepliedPostIds(feedId, mode, ids, signal).then((answered) => {
      failing.current = false;
      confirm(answered);
    }, () => {
      if (signal.aborted) return;
      for (const id of ids) asked.current.delete(id);
      if (failing.current) return;
      failing.current = true;
      latestFailure.current();
    });
  }, [enabled, feedId, mode, posts, confirm]);
  return { replied, confirm };
}
