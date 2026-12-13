'use client';




import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { notify } from '@/lib/toast';
import { xConnectUrl } from '@/components/connections/connect-shared';
import type {
  ReplyAuthor,
  ReplyBranch,
  ReplyMessage,
  ReplyRootGroup,
  RepliesInboxResponse,
  RepliesSyncStatus,
} from '@/lib/replies/contract';
import type {
  ReplyAuthorView,
  ReplyBranchView,
  ReplyMessageView,
  ReplyRootGroupView,
  RepliesFilterState,
  RepliesPeriod,
  RepliesViewState,
} from './view-types';
import { decodeProviderText } from './format';
import { INITIAL_REPLIES_VIEW_STATE } from './view-types';
import { mentionsCoverageFresh } from '@/lib/replies/mentions-freshness';
import { SHORT_MEMORY_MS, TabMemoryScopeError, useTabMemory, type TabMemory } from '../../tab-memory';

/** Visible-tab polling cadence; the 10-minute threshold gates the actual request. */
const SYNC_POLL_MS = 60_000;
 
const SYNC_LIVE_POLL_MS = 5_000;
 
const SYNC_EMPTY_POLL_MS = 1_000;
 
const SYNC_EMPTY_FAST_WINDOW_MS = 10_000;
/** The server's 500 ms spacing remains authoritative for admitted slices. */
const SYNC_CHAIN_DELAY_MS = 500;
const SEARCH_DEBOUNCE_MS = 300;
const PAGE_LIMIT = 20;
 
async function fetchSyncStatus(): Promise<RepliesSyncStatus> {
  const response = await fetch('/api/replies/sync');
  if (response.status === 401 || response.status === 403) throw new TabMemoryScopeError(response.status);
  if (!response.ok) throw new Error('sync status unavailable');
  return await response.json() as RepliesSyncStatus;
}

export interface RepliesMessages {
  loadError: string;
  syncError: string;
  syncLimit: string;
}

export interface UseRepliesOptions {
  messages: RepliesMessages;
  /** The period the list opens with. Mentions opens on every stored mention ('all'); the default stays the 7-day window. */
  accountKey?: string | null;
  defaultPeriod?: RepliesPeriod;
}



export interface RepliesSyncFailure {
  kind: 'failed' | 'paused';
  reason: string | null;
}



type SyncOutcome = 'settled' | 'yielded';

export interface RepliesController {
  setActive(active: boolean, suspended?: boolean): void;
  filters: RepliesFilterState;
  setFilters(next: RepliesFilterState): void;
  state: RepliesViewState;
  roots: ReplyRootGroupView[];
  syncFailure: RepliesSyncFailure | null;
  hasMoreRoots: boolean;
  /** A next stored page is being read: the list shows its skeleton cards at the bottom. */
  loadingMoreRoots: boolean;
  refreshDisabledUntil: string | null;
  syncing: boolean;
  refresh(): void;
  skippedAuthorCount: number;
  /** Mention cards in scope for the current filters (server total, not the loaded count). */
  total: number;
  /** Mention cards in scope without the Mentions filters (the M of "N of M match filters"). */
  scopeTotal: number;
  updateAuthorSkips(authorId: string | null): Promise<void>;
  observePosts(postIds: readonly string[]): () => void;
  loadMoreRoots(): void;
  recordReplyPublished(targetPostId: string, patch: {
    remotePostId: string;
    publishedAt: string | null;
    authorId: string | null;
    authorAvatarUrl: string | null;
    text: string;
    url: string | null;
    authorName: string | null;
    authorHandle: string | null;
  }): void;
  openOriginal(permalink: string): void;
  reconnect(): void;
}


interface LoadedGroup {
  view: ReplyRootGroupView;
}
/** One confirmed publication retained only for the current Replies visit. */
interface SessionAnswer {
  group: LoadedGroup;
  scope: RepliesFilterState;
}



 

export function toReplyAuthorView(author: ReplyAuthor): ReplyAuthorView {
  return {
    id: author.id,
     
    name: decodeProviderText(author.name),
    handle: author.username,
    avatarUrl: author.avatarUrl,
    identityState: author.identityState,
    followersCount: author.followersCount,
    verified: author.verified,
  };
}

export function toReplyMessageView(message: ReplyMessage): ReplyMessageView {
  return {
    id: message.id,
    parentId: message.parentId,
    author: toReplyAuthorView(message.author),
     
    text: decodeProviderText(message.text),
    createdAt: message.createdAt,
    availability: message.availability,
    isOurs: message.isOurs,
    isTarget: message.isTarget,
    responseLabel: toResponseLabel(message),
    eligibility: message.eligibility,
    metrics: message.metrics
      ? {
        views: message.metrics.views,
        likes: message.metrics.likes,
        replies: message.metrics.replies,
        saved: message.metrics.saved,
        reposts: message.metrics.reposts,
        quotes: message.metrics.quotes,
      }
      : null,
    permalink: message.author.username
      ? `https://x.com/${message.author.username}/status/${message.id}`
      : null,
    media: message.media ?? null,
     
    urlEntities: message.urlEntities ?? null,
  };
}

function toResponseLabel(message: ReplyMessage): ReplyMessageView['responseLabel'] {
  if (!message.isTarget || message.responseObservation === null) return null;
  return message.responseObservation === 'answered' ? 'replied' : 'unanswered';
}

function toBranchView(branch: ReplyBranch): ReplyBranchView {
  return {
    targetId: branch.targetId,
    ancestors: branch.ancestors.map(toReplyMessageView),
    target: toReplyMessageView(branch.target),
    ourReply: branch.ourReply ? toReplyMessageView(branch.ourReply) : null,
    manuallyDismissed: branch.manuallyDismissed,
    contextOnly: branch.contextOnly ?? false,
  };
}

/** A known badge state is kept: a view that does not know it (null) never drops a badge already shown. */
export function keepKnownVerified(next: boolean | null, known: boolean | null): boolean | null {
  return next ?? known;
}

/** Maps every author of a root group (root, ancestors, targets, own replies) through `patch`. */
export function withAuthors(group: ReplyRootGroupView, patch: (author: ReplyAuthorView) => ReplyAuthorView): ReplyRootGroupView {
  return {
    ...group,
    root: { ...group.root, author: patch(group.root.author) },
    branches: group.branches.map((branch) => ({
      ...branch,
      ancestors: branch.ancestors.map((ancestor) => ({ ...ancestor, author: patch(ancestor.author) })),
      target: { ...branch.target, author: patch(branch.target.author) },
      ourReply: branch.ourReply ? { ...branch.ourReply, author: patch(branch.ourReply.author) } : null,
    })),
  };
}

 
export function toLoadedGroup(group: ReplyRootGroup): LoadedGroup {
  return { view: {
    rootId: group.rootId,
    root: toReplyMessageView(group.root),
    rootIsTarget: group.rootIsTarget,
    unansweredCount: group.unansweredCount,
    countQualified: group.countQualified,
    source: group.source,
    lane: group.lane ?? null,
    branches: group.branches.map(toBranchView),
  } };
}

/** A root whose mention cards arrive over several pages (one page = 20 cards): keep the loaded branches, append the new ones by target id. */
export function mergeRootBranches(loaded: ReplyRootGroupView, incoming: ReplyRootGroupView): ReplyRootGroupView {
  const seen = new Set(loaded.branches.map((branch) => branch.targetId));
  return {
    ...incoming,
    rootIsTarget: loaded.rootIsTarget || incoming.rootIsTarget,
    branches: [...loaded.branches, ...incoming.branches.filter((branch) => !seen.has(branch.targetId))],
  };
}

export function renderLoaded(loaded: Map<string, LoadedGroup>): ReplyRootGroupView[] {
  return [...loaded.values()].map(({ view }) => view);
}

function disconnectKindOf(state: RepliesInboxResponse['state']): string | null {
  return state === 'never_connected' || state === 'reconnect_required' ? state : null;
}



function syncFailureOf(body: unknown): RepliesSyncFailure | null {
   
  const signal = (typeof body === 'object' && body !== null ? body : {}) as Partial<Record<'status' | 'error' | 'pauseReason' | 'checkpoint', unknown>>;
  if (signal.status === 'failed') {
    return { kind: 'failed', reason: typeof signal.error === 'string' && signal.error.length > 0 ? signal.error : null };
  }
  if (signal.status === 'paused') {
     
    // (null cross-instance); the persisted cap reason rides checkpoint.pauseReason. Never
    // fall back to `error` - that plane carries disconnect/failed wording, not a pause.
    const checkpointReason = typeof signal.checkpoint === 'object' && signal.checkpoint !== null && 'pauseReason' in signal.checkpoint
      ? signal.checkpoint.pauseReason
      : undefined;
    const reason = [checkpointReason, signal.pauseReason].find((value) => typeof value === 'string' && value.length > 0);
    return { kind: 'paused', reason: typeof reason === 'string' ? reason : null };
  }
  return null;
}



function yieldedSliceOf(body: unknown, now = Date.now()): boolean {
  const signal = (typeof body === 'object' && body !== null ? body : {}) as Partial<Record<'status' | 'nextAllowedAt', unknown>>;
  if (signal.status !== 'paused' || typeof signal.nextAllowedAt !== 'string') return false;
  const at = Date.parse(signal.nextAllowedAt);
  return Number.isFinite(at) && at <= now;
}



function rateLimitedWaitOf(body: unknown, now = Date.now()): number | null {
  const signal = (typeof body === 'object' && body !== null ? body : {}) as Partial<Record<'status' | 'error' | 'nextAllowedAt' | 'checkpoint', unknown>>;
  if (signal.status !== 'paused' || typeof signal.nextAllowedAt !== 'string') return null;
  const checkpointReason = typeof signal.checkpoint === 'object' && signal.checkpoint !== null && 'pauseReason' in signal.checkpoint
    ? signal.checkpoint.pauseReason
    : undefined;
  if (signal.error !== 'rate_limited' && checkpointReason !== 'rate_limited') return null;
  const at = Date.parse(signal.nextAllowedAt);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

function newer(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** The DB-only inbox URL shape, shared by initial and continuation reads. */
function inboxQueryUrl(current: RepliesFilterState, status: RepliesFilterState['status'], cursor: string | null): string {
  const query = new URLSearchParams({
    source: current.source,
    status,
    period: current.period,
    sort: current.sort,
    limit: String(PAGE_LIMIT),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  if (current.query.trim().length > 0) query.set('query', current.query.trim());
  const mention = current.mention;
  if (mention) {
    for (const key of ['minLikes', 'minRetweets', 'minViews', 'minFollowers'] as const) if (mention[key] > 0) query.set(key, String(mention[key]));
    if (mention.verifiedOnly) query.set('verifiedOnly', '1');
  }
  if (cursor) query.set('cursor', cursor);
  return `/api/replies?${query.toString()}`;
}
/** The Mentions filters as a comparable key (a change of filters is a change of scope). */
function mentionKey(mention: RepliesFilterState['mention']): string {
  return JSON.stringify(mention ?? null);
}
 function answerMatchesScope(current: RepliesFilterState, origin: RepliesFilterState): boolean {
  return current.status === 'needs'
    && current.source === origin.source
    && current.period === origin.period
    && current.sort === origin.sort
    && current.query === origin.query
    && mentionKey(current.mention) === mentionKey(origin.mention);
}

type SyncDispatchResult = { status: RepliesSyncStatus; ok: boolean };
type SyncReason = 'auto' | 'open' | 'manual';
type SyncDispatchCallbacks = {
  onDispatched?: (reason: SyncReason) => void;
  onAdoptRunning?: (status: RepliesSyncStatus) => void;
};
const pendingSyncDispatch = new Map<TabMemory | null, Promise<SyncDispatchResult>>();

/**
 * Shared browser-side dispatch and running-job adoption for Replies and dashboard pre-warm.
 * Each caller observes its own reason and dispatch, even when it joins a pending POST.
 * The server's persisted gate remains the authority across tabs/instances.
 */
export function dispatchRepliesSync(reason: SyncReason, callbacks: SyncDispatchCallbacks = {}, memory: TabMemory | null = null): Promise<SyncDispatchResult> {
  let flight = pendingSyncDispatch.get(memory);
  if (!flight) {
    memory?.invalidate('mentions-sync');
    flight = (async () => {
      const response = await fetch('/api/replies/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      if (response.status === 401 || response.status === 403) throw new TabMemoryScopeError(response.status);
      return { status: await response.json() as RepliesSyncStatus, ok: response.ok };
    })();
    pendingSyncDispatch.set(memory, flight);
    const own = flight;
    void flight.finally(() => {
      if (pendingSyncDispatch.get(memory) === own) pendingSyncDispatch.delete(memory);
    }).catch(() => {});
  }
  callbacks.onDispatched?.(reason);
  return flight.then((result) => {
    if (result.ok && result.status.running) callbacks.onAdoptRunning?.(result.status);
    return result;
  });
}

/** Only successful, recognizable sync answers prove the short open-POST window. */
export function rememberRepliesSync(memory: TabMemory | null, accountKey: string | null, status: unknown, generation?: number, post = false): void {
  if (!memory || !accountKey) return;
  if (generation !== undefined && memory.generation('mentions-sync', [accountKey]) !== generation) return;
  if (!status || typeof status !== 'object') { memory.invalidate('mentions-sync'); return; }
  if (memory.peek('mentions-sync', [accountKey]) === status) return;
  const value = status as Partial<RepliesSyncStatus> & { transport?: string; status?: string; providerSync?: { status?: string } };
  const validTimes = [value.lastSuccessfulSyncAt, value.coveredTo, value.cooldownUntil]
    .every((at) => at === null || typeof at === 'string' && Number.isFinite(Date.parse(at)));
  const completed = value.lastSuccessfulSyncAt != null || post && value.providerSync?.status === 'completed';
  if ((value.transport !== 'provider' && value.transport !== 'off') || value.running !== false || !completed
    || value.error !== null || value.status === 'failed' || value.status === 'paused' || value.budgetPaused !== false || !validTimes) {
    memory.invalidate('mentions-sync'); return;
  }
  memory.record('mentions-sync', [accountKey], status);
}

function emitRepliesTiming(event: 'first_card' | 'first_sync_dispatch', durationMs: number): void {
  void fetch('/api/replies/timing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event, durationMs: Math.max(0, Math.round(durationMs)) }),
    keepalive: true,
  }).catch(() => {});
}

export function useReplies({ messages, defaultPeriod = '7d', accountKey = null }: UseRepliesOptions): RepliesController {
  const memory = useTabMemory();
  const suspended = useRef(false);
  const alive = useRef(true);
  const [activeState, setActiveState] = useState(false);
  const [filters, setFiltersState] = useState<RepliesFilterState>({
    source: 'all',
    status: 'needs',
    period: defaultPeriod,
    sort: 'newest',
    query: '',
  });
  const [state, setState] = useState<RepliesViewState>('initial_sync');
  const [roots, setRoots] = useState<ReplyRootGroupView[]>([]);
  const [hasMoreRoots, setHasMoreRoots] = useState(false);
  const [loadingMoreRoots, setLoadingMoreRoots] = useState(false);
  const [skippedAuthorCount, setSkippedAuthorCount] = useState(0);
  const [total, setTotal] = useState(0);
  const [scopeTotal, setScopeTotal] = useState(0);
  
  const [syncFailure, setSyncFailure] = useState<RepliesSyncFailure | null>(null);
  const [syncing, setSyncing] = useState(false);
  

  const [liveCadence, setLiveCadence] = useState(false);
   
  const [liveTabVisible, setLiveTabVisible] = useState(true);
  const [cooldownUntil, setCooldownUntil] = useState<string | null>(null);
  const liveStartedAt = useRef(0);
  const liveActive = useRef(false);
  const activatedAt = useRef<number | null>(null);
  const firstCardReported = useRef(false);
  const firstDispatchReported = useRef(false);
  

  const activeRef = useRef(false);
  const pageVersion = useRef(0);
  const pageController = useRef<AbortController | null>(null);
  const pageRequests = useRef(new Set<string>());
  const loadedCursors = useRef(new Set<string>());
  const loadErrorEpisode = useRef(false);
  const syncErrorEpisode = useRef(false);
  const syncInFlight = useRef(false);
  const statusPollInFlight = useRef(false);
  /** Root id → unsliced mapped group; the rendered feed is a limit-sliced projection. */
  const loaded = useRef(new Map<string, LoadedGroup>());
  /** Confirmed X child plus the DB-loaded target/root, retained across this visit's Needs rereads. */
  const sessionAnswers = useRef(new Map<string, SessionAnswer>());
  const sessionAnswersActivated = useRef(false);
  const lastCursor = useRef<string | null>(null);
  const lastSyncCheck = useRef<RepliesSyncStatus | null>(memory?.peek('mentions-sync', [accountKey]) ?? null);
  /** A sync/status answer that settles after hiding defers its feed re-read until re-show. */
  const readOnShow = useRef(false);
  

  const chainPending = useRef(false);
  const chainTimer = useRef<number | null>(null);
   
  const chainNotBefore = useRef(0);
  

  const pageSyncPending = useRef(false);
  const pageInitialSync = useRef(false);
  const pageCoverageUnsettled = useRef(false);
  

  const fillSettled = useRef(false);
  /**
   * The chain arms itself from inside the sync callback it starts, so the runner it schedules
   * is wired here once that callback exists.
   */
  const runContinuationRef = useRef<() => void>(() => {});
  const runFirstTickRef = useRef<() => void>(() => {});
  const runDispatchReadRef = useRef<() => void>(() => {});
  
  const filtersRef = useRef(filters);
  /** The pending debounced search read; a newer filter change supersedes it. */
  const searchTimer = useRef<number | null>(null);
  /** True once the activation read has landed; the sync tick waits for it before firing. */
  const firstReadSettled = useRef(false);
  

  const openSyncOwed = useRef(false);
  

  const presentedState = useRef<RepliesViewState>(INITIAL_REPLIES_VIEW_STATE);

  

  const refreshLiveCadence = useCallback(() => {
    const wanted = Boolean(lastSyncCheck.current?.running)
      || syncInFlight.current
      || chainPending.current
      || pageSyncPending.current
      || pageInitialSync.current
      || (pageCoverageUnsettled.current && !fillSettled.current);
    if (wanted && !liveActive.current) liveStartedAt.current = Date.now();
    liveActive.current = wanted;
    setLiveCadence((current) => (current === wanted ? current : wanted));
  }, []);

  

  const armContinuation = useCallback((delayMs: number = SYNC_CHAIN_DELAY_MS) => {
    chainPending.current = true;
    // Only a server-named wait (a rate-limited window) is a hard floor; the ordinary 500 ms
    // spacing keeps its old meaning - a re-shown tab may run the owed slice at once.
    chainNotBefore.current = delayMs > SYNC_CHAIN_DELAY_MS ? Date.now() + delayMs : 0;
    refreshLiveCadence();
    if (!activeRef.current || document.hidden || chainTimer.current !== null) return;
    chainTimer.current = window.setTimeout(() => {
      chainTimer.current = null;
      runContinuationRef.current();
    }, delayMs);
  }, [refreshLiveCadence]);

  const commitLoaded = useCallback(() => {
      setRoots(renderLoaded(loaded.current));
    }, []);
  const visiblePosts = useRef(new Map<string, number>());
  const identityQueued = useRef(false);
  /** A rendered post observed while hidden still needs its bounded identity lookup. */
  const identityOnShow = useRef(false);
  /** Suppress duplicate lookups from a re-observation of the same resumed page. */
  const identityResumedForPage = useRef<{ version: number; ids: Set<string> } | null>(null);

  /**
   * R55 visible-identity seam: POST the rendered post ids (bounded to 60 = two pages) to
   * /api/replies/identity; the server revalidates ownership, serves cached identity for
   * free and hydrates only the missing authors within the shared budget. The returned
   * rows patch the loaded groups in place - placeholders resolve without a refetch, and
   * a paused/failed lookup degrades to placeholders, never an error toast.
   */
  const hydrateVisibleIdentity = useCallback(async (version: number, signal?: AbortSignal, resumed = false) => {
    const alreadyResumed = identityResumedForPage.current;
    const renderedIds = [...visiblePosts.current.keys()].filter((id) =>
      resumed || alreadyResumed?.version !== version || !alreadyResumed.ids.has(id));
    if (renderedIds.length === 0 || !activeRef.current) return;
    if (document.hidden) {
      identityOnShow.current = true;
      return;
    }
    if (resumed) identityResumedForPage.current = { version, ids: new Set(renderedIds) };
    identityOnShow.current = false;
    for (let offset = 0; offset < renderedIds.length; offset += 60) {
      if (signal?.aborted || version !== pageVersion.current || !activeRef.current) return;
      if (document.hidden) {
        identityOnShow.current = true;
        return;
      }
      const postIds = renderedIds.slice(offset, offset + 60).filter((id) => visiblePosts.current.has(id));
      if (postIds.length === 0) continue;
    try {
      const response = await fetch('/api/replies/identity', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ postIds }),
        signal,
      });
      if (signal?.aborted || version !== pageVersion.current) return;
      if (!response.ok) return;
      const data = await response.json() as {
        authors: Record<string, ReplyAuthor>;
        paused: boolean;
      };
      if (signal?.aborted || version !== pageVersion.current) return;
      let changed = false;
      const patchAuthor = (author: ReplyAuthorView): ReplyAuthorView => {
        const fresh = author.id.length > 0 ? data.authors[author.id] : undefined;
        if (!fresh) return author;
         
        // reported changed on every identity poll and the view invariant stays decoded.
        const freshName = decodeProviderText(fresh.name);
        if (author.name === freshName && author.handle === fresh.username && author.avatarUrl === fresh.avatarUrl
          && author.identityState === fresh.identityState && author.followersCount === (fresh.followersCount ?? null) && author.verified === keepKnownVerified(fresh.verified ?? null, author.verified)) {
          return author;
        }
        changed = true;
        return {
          ...author,
          name: freshName,
          handle: fresh.username,
          avatarUrl: fresh.avatarUrl,
          identityState: fresh.identityState === 'unavailable' ? 'unavailable' : fresh.identityState === 'loaded' ? 'loaded' : 'loading',
          followersCount: fresh.followersCount ?? null,
          verified: keepKnownVerified(fresh.verified ?? null, author.verified),
        };
      };
      for (const [rootId, existing] of loaded.current) {
        const group = existing.view;
        const branches = group.branches.map((branch) => ({
          ...branch,
          ancestors: branch.ancestors.map((ancestor) => ({ ...ancestor, author: patchAuthor(ancestor.author) })),
          target: { ...branch.target, author: patchAuthor(branch.target.author) },
          ourReply: branch.ourReply ? { ...branch.ourReply, author: patchAuthor(branch.ourReply.author) } : null,
        }));
        loaded.current.set(rootId, {
          ...existing,
          view: { ...group, root: { ...group.root, author: patchAuthor(group.root.author) }, branches },
        });
      }
      if (changed) commitLoaded();
      if (data.paused) return;
    } catch {
      // Identity failure degrades to placeholders; it never blocks the inbox or generation.
    }
    }
  }, [commitLoaded]);

  const observePosts = useCallback((postIds: readonly string[]) => {
    for (const id of postIds) visiblePosts.current.set(id, (visiblePosts.current.get(id) ?? 0) + 1);
    if (!identityQueued.current) {
      identityQueued.current = true;
      queueMicrotask(() => {
        identityQueued.current = false;
        void hydrateVisibleIdentity(pageVersion.current, pageController.current?.signal);
      });
    }
    return () => {
      for (const id of postIds) {
        const count = (visiblePosts.current.get(id) ?? 1) - 1;
        if (count === 0) visiblePosts.current.delete(id);
        else visiblePosts.current.set(id, count);
      }
    };
  }, [hydrateVisibleIdentity]);

  const requestPage = useCallback(async (cursor: string | null, replace: boolean, version: number, signal?: AbortSignal) => {
    if (!activeRef.current || document.hidden || memory?.active === false) return false;
    const cursorKey = cursor ?? '__first__';
    const requestKey = `${version}:${cursorKey}`;
    if (pageRequests.current.has(requestKey)) return false;
    if (!replace && loadedCursors.current.has(cursorKey)) return false;
    pageRequests.current.add(requestKey);
    const current = filtersRef.current;
    const url = inboxQueryUrl(current, current.status, cursor);
    try {
      const response = await fetch(url, { signal });
      if (response.status === 401 || response.status === 403) { memory?.retire(); throw new TabMemoryScopeError(response.status); }
      if (!response.ok) throw new Error(String(response.status));
      const next = await response.json() as RepliesInboxResponse;
      if (signal?.aborted || version !== pageVersion.current || memory && !memory.active) return false;
      setSkippedAuthorCount(next.skippedAuthorCount ?? 0);
      setTotal(next.total ?? 0);
      setScopeTotal(next.scopeTotal ?? 0);

      loadedCursors.current.add(cursorKey);
      presentedState.current = next.state;
      // A known badge state survives a refetch that does not know it (null): collected before a replace clears the map.
      const knownVerified = new Map<string, boolean>();
      for (const existing of loaded.current.values()) {
        withAuthors(existing.view, (author) => { if (author.verified !== null) knownVerified.set(author.id, author.verified); return author; });
      }
      if (replace) {
        loaded.current = new Map();
      }
      for (const group of next.roots) {
        // A page is 20 mention cards, so one root can arrive again with its later cards: merge by target id, keeping the loaded ones.
        const incoming = toLoadedGroup(group).view;
        const existing = loaded.current.get(group.rootId);
        const view = existing ? mergeRootBranches(existing.view, incoming) : incoming;
        loaded.current.set(group.rootId, { view: withAuthors(view, (author) => ({ ...author, verified: keepKnownVerified(author.verified, knownVerified.get(author.id) ?? null) })) });
      }
      // A successful publish is confirmed by X and replies evidence. Needs no longer returns
      // that target; retain its DB-loaded target/root and real outgoing child for this visit.
      for (const [targetId, answer] of sessionAnswers.current) {
        if (!answerMatchesScope(current, answer.scope)) continue;
        const rootId = answer.group.view.rootId;
        const existing = loaded.current.get(rootId);
        if (!existing) {
          loaded.current.set(rootId, answer.group);
          continue;
        }
        if (answer.group.view.rootIsTarget && answer.group.view.root.id === targetId) {
          loaded.current.set(rootId, { ...existing, view: { ...existing.view, root: answer.group.view.root, unansweredCount: 0 } });
          continue;
        }
        const confirmed = answer.group.view.branches[0];
        const prior = existing.view.branches.find((branch) => branch.targetId === targetId);
        const branches = prior
          ? existing.view.branches.map((branch) => branch.targetId === targetId ? confirmed : branch)
          : [...existing.view.branches, confirmed];
        loaded.current.set(rootId, {
          ...existing,
          view: {
            ...existing.view,
            branches,
            unansweredCount: Math.max(0, existing.view.unansweredCount - (prior?.target.responseLabel === 'unanswered' ? 1 : 0)),
          },
        });
      }
      lastCursor.current = next.cursor;
      setHasMoreRoots(next.cursor !== null);
      setState(next.state);
       
      // two filling states (initial_sync, partial_zero) do not - a known failed/paused sync
      // stays on screen instead of being masked back to "still filling in".
      if (next.state !== 'initial_sync' && next.state !== 'partial_zero') setSyncFailure(null);
       
      // flight AND whether the walk's own certification still admits unread closable territory,
      // so the short cadence follows the chain across reads instead of being guessed.
      //
      // A state that cannot ADVANCE never arms the cadence by coverage alone. A paused or failed
      // walk keeps its own explicit state, and a disconnected account is the worst case: its stub
      // read reports incomplete coverage by construction (`complete: false`, no run), and no run
      // can ever settle because the sync gate refuses every POST before `fillSettled` is reached -
      // so arming here would poll the connect screen every 2.5s for the whole visible session,
      // which is the forever-poll shape this requirement rules out, just through another door.
      const stopped = next.state === 'budget_paused'
        || next.state === 'sync_error'
        || next.state === 'stale_cache'
        || disconnectKindOf(next.state) !== null;
      pageCoverageUnsettled.current = !next.coverage.complete && !next.coverage.budgetPaused && !stopped;
      pageSyncPending.current = next.coverage.pendingSync;
      pageInitialSync.current = next.state === 'initial_sync';
      refreshLiveCadence();
      const disconnect = disconnectKindOf(next.state);
      const seeded: RepliesSyncStatus = {
        jobId: null,
        running: next.coverage.pendingSync || Boolean(lastSyncCheck.current?.running),
        startedAt: null,
        // Monotonic: a page read assembled BEFORE an in-flight sync finished must never
        // re-stale the fresher delta the sync endpoint just reported.
        lastSuccessfulSyncAt: newer(lastSyncCheck.current?.lastSuccessfulSyncAt ?? null, next.coverage.lastSuccessfulSyncAt),
        coveredTo: lastSyncCheck.current?.coveredTo ?? null,
        cooldownUntil: lastSyncCheck.current?.cooldownUntil ?? null,
        budgetPaused: next.coverage.budgetPaused,
        error: disconnect,
      };
      lastSyncCheck.current = seeded;
      setCooldownUntil(lastSyncCheck.current.cooldownUntil);
      commitLoaded();
      loadErrorEpisode.current = false;
      return true;
    } catch {
      if (signal?.aborted || version !== pageVersion.current || memory && !memory.active) return false;
       
      // state names the failure instead of pretending an empty inbox.
       
      // state write below.
      if (presentedState.current === 'initial_sync') presentedState.current = 'sync_error';
      setState((current) => (current === 'initial_sync' ? 'sync_error' : current));
      if (!loadErrorEpisode.current) {
        notify({ type: 'error', title: messages.loadError });
        loadErrorEpisode.current = true;
      }
       
      // the short cadence armed; a run still in flight re-arms it through the status plane.
      pageSyncPending.current = false;
      pageInitialSync.current = false;
      pageCoverageUnsettled.current = false;
      refreshLiveCadence();
      return false;
    } finally {
      pageRequests.current.delete(requestKey);
      if (cursor === null && !firstReadSettled.current && activeRef.current && (!memory || memory.active)
        && !signal?.aborted && version === pageVersion.current) {
        firstReadSettled.current = true;
        runFirstTickRef.current();
      }
    }
  }, [commitLoaded, messages.loadError, refreshLiveCadence, memory]);

  const loadFirstPage = useCallback((replace: boolean) => {
    if (!activeRef.current || document.hidden) { readOnShow.current = true; return; }
    pageVersion.current += 1;
    identityResumedForPage.current = null;
    const version = pageVersion.current;
    pageController.current?.abort();
    pageController.current = new AbortController();
    if (replace) loadedCursors.current = new Set();
    void requestPage(null, true, version, pageController.current.signal);
  }, [requestPage]);
  const updateAuthorSkips = useCallback(async (authorId: string | null) => {
    const response = await fetch('/api/replies/skips', {
      method: authorId === null ? 'DELETE' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(authorId === null ? {} : { body: JSON.stringify({ authorId }) }),
    });
    if (!response.ok) throw new Error('skips_unavailable');
    const result = await response.json() as { skippedAuthorCount: number };
    setSkippedAuthorCount(result.skippedAuthorCount);
    loadFirstPage(true);
  }, [loadFirstPage]);
  const reloadAfterSync = useCallback(() => {
    if (!activeRef.current || document.hidden) readOnShow.current = true;
    else loadFirstPage(true);
  }, [loadFirstPage]);

   

  const executeSync = useCallback(async (
    reason: SyncReason,
    explicit: boolean,
    

    admitted = false,
  ): Promise<SyncOutcome> => {
    if (memory?.active === false) return 'settled';
    const ownsFlight = !syncInFlight.current;
    if (!ownsFlight && !explicit) return 'settled';
    if (ownsFlight && !admitted && lastSyncCheck.current?.running) return 'settled';
    const disconnect = lastSyncCheck.current?.error;
    if (disconnect === 'never_connected' || disconnect === 'reconnect_required') return 'settled';

    if (ownsFlight) {
      syncInFlight.current = true;
      setSyncing(true);
      refreshLiveCadence();
    }
    const deltaBefore = lastSyncCheck.current?.lastSuccessfulSyncAt ?? null;
     
    // paused or failed presentation is server truth that a settled sync can clear WITHOUT
    // advancing coverage - a partial page walk flips the paused checkpoint back to active
    // and never writes last_successful_sync_at, so the delta stays equal while the paused
    // state is already gone (measured: "Sync temporarily paused" persisted in an open tab
    // until a manual reload). Capture what the view paints BEFORE the response lands.
    const stalePausedBefore = presentedState.current === 'budget_paused';
    // The loaded-feed failure presentation is stale_cache (the "Showing saved history"
    // block) - sync_error is reachable only with zero targets (inbox.ts state machine) -
     
    const staleErrorBefore = presentedState.current === 'sync_error' || presentedState.current === 'stale_cache';
    const reportFailure = () => {
      // Explicit retries report every attempt; background failures dedupe per episode.
      if (explicit || !syncErrorEpisode.current) {
        notify({ type: 'error', title: messages.syncError });
      }
      syncErrorEpisode.current = true;
    };
    try {
      let proof = memory?.generation('mentions-sync', [accountKey]);
      const { status: nextStatus, ok } = await dispatchRepliesSync(reason, {
        onDispatched: () => {
          proof = memory?.generation('mentions-sync', [accountKey]);
          if (!firstDispatchReported.current && activatedAt.current !== null) {
            firstDispatchReported.current = true;
            emitRepliesTiming('first_sync_dispatch', performance.now() - activatedAt.current);
          }
          // The first slice may store rows before its long POST answers.
          runDispatchReadRef.current();
        },
        onAdoptRunning: () => {
          pageSyncPending.current = true;
          refreshLiveCadence();
        },
      }, memory);
      if (!alive.current || memory && !memory.active) return 'settled';
       
      if (nextStatus.error === 'daily_refresh_limit') {
        notify({ type: 'error', title: messages.syncLimit, id: 'mentions-sync-limit' });
        return 'settled';
      }
      if (ok) rememberRepliesSync(memory, accountKey, nextStatus, proof, true);
      else memory?.invalidate('mentions-sync');
      if (!ownsFlight) {
        // The original caller owns the paint; the explicit joiner still gets its own
        // failure feedback without ending the original in-flight state.
        if (!ok || syncFailureOf(nextStatus)?.kind === 'failed') reportFailure();
        return 'settled';
      }
      lastSyncCheck.current = nextStatus;
      setCooldownUntil(nextStatus.cooldownUntil);
       
      if (nextStatus.error === 'reconnect_required') setState('reconnect_required');
      if (nextStatus.error === 'never_connected' || nextStatus.error === 'reconnect_required') return 'settled';
       
      // presentation - the engine stopped at a slice boundary and has ALREADY re-admitted
      // the next one. Repaint from the DB (this slice stored its rows) and owe the
      // continuation. A cap pause and a blocked request both fail this check, so neither is
      // chained and neither loses its explicit presentation below.
      if (yieldedSliceOf(nextStatus)) {
        syncErrorEpisode.current = false;
        setSyncFailure(null);
        reloadAfterSync();
        armContinuation();
        return 'yielded';
      }
       
      // presentation - the fill keeps its skeleton/cards and the owed slice starts once the
      // server's persisted window (`nextAllowedAt`) has passed, on a visible tab.
      const rateLimitedWait = rateLimitedWaitOf(nextStatus);
      if (rateLimitedWait !== null) {
        syncErrorEpisode.current = false;
        setSyncFailure(null);
        reloadAfterSync();
        armContinuation(rateLimitedWait + SYNC_CHAIN_DELAY_MS);
        return 'yielded';
      }
       
       
      // paints its explicit state - the list never keeps "Sync is still filling in".
      // A joined job is still live; only a definite settled answer closes this window.
      if (!nextStatus.running) fillSettled.current = true;
      const failure = syncFailureOf(nextStatus);
      if (failure) {
        setSyncFailure(failure);
         
        // paused panel carries it and no red toast fires; the sync-error toast is for
        // FAILED runs only. Explicit failed retries still report every attempt.
        if (failure.kind === 'failed') reportFailure();
        return 'settled';
      }
      if (!ok) {
        reportFailure();
        return 'settled';
      }
      if (nextStatus.running) return 'settled'; // the shared dispatcher adopted this job
       
      // paused/error presentation gone, even if the success delta did not move.
      const stalePresentationCleared = (stalePausedBefore && !nextStatus.budgetPaused)
        || (staleErrorBefore && nextStatus.error === null);
      if (nextStatus.lastSuccessfulSyncAt === deltaBefore && !stalePresentationCleared) return 'settled'; // skipped (cooldown/delta): nothing to paint
      syncErrorEpisode.current = false;
      setSyncFailure(null);
      reloadAfterSync();
      return 'settled';
    } catch (error) {
      if (error instanceof TabMemoryScopeError && alive.current) memory?.retire();
      if (alive.current && (!memory || memory.active)) reportFailure();
      return 'settled';
    } finally {
      if (ownsFlight) {
        syncInFlight.current = false;
        setSyncing(false);
        refreshLiveCadence();
      }
    }
  }, [armContinuation, messages.syncError, messages.syncLimit, refreshLiveCadence, reloadAfterSync, memory, accountKey]);

   
  const deltaOlderThanThreshold = useCallback(() => !mentionsCoverageFresh(lastSyncCheck.current?.coveredTo ?? null, Date.now()), []);

  

  const runContinuation = useCallback(() => {
    if (!chainPending.current) return;
    if (!activeRef.current || document.hidden || syncInFlight.current) return;
    if (Date.now() < chainNotBefore.current) return; // a rate-limited wait has not passed yet
    chainPending.current = false;
    refreshLiveCadence();
    void executeSync('auto', false, true);
  }, [executeSync, refreshLiveCadence]);
  useEffect(() => {
    runContinuationRef.current = runContinuation;
  }, [runContinuation]);

  // The one visible-tab tick: a joined running job is polled through the side-effect-free
  // status read and the feed reloads when it settles; the activation owes one manual sync,
  // afterwards an auto delta fires only past the 10-minute threshold, and only after the
  // first page read has landed; hidden tabs pause.
  const pollRunningJob = useCallback(async () => {
    if (statusPollInFlight.current) return;
    const wasRunning = Boolean(lastSyncCheck.current?.running);
    const lastSuccessfulBeforePoll = lastSyncCheck.current?.lastSuccessfulSyncAt ?? null;
    statusPollInFlight.current = true;
    const proof = memory?.generation('mentions-sync', [accountKey]);
    try {
      const status = await fetchSyncStatus();
      if (!alive.current || memory?.active === false || proof !== memory?.generation('mentions-sync', [accountKey])) return;
      rememberRepliesSync(memory, accountKey, status, proof);
      lastSyncCheck.current = status;
      if (status.error === 'reconnect_required') setState('reconnect_required');
      setCooldownUntil(status.cooldownUntil);
       
      // the short feed cadence armed, and a settled one releases it.
      pageSyncPending.current = status.running;
      refreshLiveCadence();
       
      // state; the feed reload is skipped while nothing is loaded, so the failure is not
      // immediately masked back to a filling state by an empty re-read.
      const failure = syncFailureOf(status);
      if (failure) {
        if (!status.running) {
          fillSettled.current = true;
          refreshLiveCadence();
        }
        setSyncFailure(failure);
        if (loaded.current.size > 0) reloadAfterSync();
        return;
      }
      // GET has no yield marker. A neutral yield leaves the success delta unchanged;
      // a completed run advances it even if the last feed read still says incomplete.
      // Only the former owes another slice, on the server's persisted gates.
      const successDidNotAdvance = status.lastSuccessfulSyncAt === null
        || (lastSuccessfulBeforePoll !== null
          && Date.parse(status.lastSuccessfulSyncAt) <= Date.parse(lastSuccessfulBeforePoll));
      if (wasRunning && !status.running && successDidNotAdvance && pageCoverageUnsettled.current
        && !fillSettled.current) {
        setSyncFailure(null);
        if (!activeRef.current || document.hidden) {
          // A visible status GET can settle after hiding. Keep both the feed re-read
          // and the owed slice for re-show without issuing a hidden request.
          reloadAfterSync();
          armContinuation();
        } else {
          reloadAfterSync();
          void executeSync('auto', false, true);
        }
        return;
      }
       
      if (status.running) reloadAfterSync();
      if (!status.running) {
        fillSettled.current = true;
        refreshLiveCadence();
        setSyncFailure(null);
        reloadAfterSync();
      }
    } catch (error) {
      if (!alive.current || proof !== memory?.generation('mentions-sync', [accountKey])) return;
      if (error instanceof TabMemoryScopeError) memory?.retire();
      memory?.invalidate('mentions-sync');
       
    } finally {
      statusPollInFlight.current = false;
    }
  }, [armContinuation, executeSync, refreshLiveCadence, reloadAfterSync, memory, accountKey]);

  const tick = useCallback(() => {
    if (!activeRef.current || document.hidden || !firstReadSettled.current) return;
     
    // content; the delta re-evaluates right after Back.
    
    if (chainPending.current) {
      runContinuation();
      return;
    }
    if (lastSyncCheck.current?.running) {
      openSyncOwed.current = false; // the live run is this open's sync
      void pollRunningJob();
      return;
    }
    if (openSyncOwed.current) {
      openSyncOwed.current = false;
      if (!accountKey || !memory?.fresh('mentions-sync', [accountKey], SHORT_MEMORY_MS)) {
        void executeSync('open', false);
        return;
      }
      const answer = memory?.peek<RepliesSyncStatus>('mentions-sync', [accountKey]);
      if (answer && (!lastSyncCheck.current?.coveredTo || Date.parse(answer.coveredTo ?? '') >= Date.parse(lastSyncCheck.current.coveredTo))) lastSyncCheck.current = answer;
    }
    if (deltaOlderThanThreshold()) void executeSync('auto', false);
  }, [deltaOlderThanThreshold, executeSync, pollRunningJob, runContinuation, memory, accountKey]);

  

  const observeIdleSync = useCallback(async () => {
    if (statusPollInFlight.current) return;
    statusPollInFlight.current = true;
    const proof = memory?.generation('mentions-sync', [accountKey]);
    try {
      const status = await fetchSyncStatus();
      if (!alive.current || memory?.active === false || proof !== memory?.generation('mentions-sync', [accountKey])) return;
      rememberRepliesSync(memory, accountKey, status, proof);
      lastSyncCheck.current = status;
      setCooldownUntil(status.cooldownUntil);
      if (status.error === 'reconnect_required') setState('reconnect_required');
      refreshLiveCadence();
      if (activeRef.current) reloadAfterSync();
    } catch (error) {
      if (!alive.current || proof !== memory?.generation('mentions-sync', [accountKey])) return;
      if (error instanceof TabMemoryScopeError) memory?.retire();
      memory?.invalidate('mentions-sync');
       
    } finally {
      statusPollInFlight.current = false;
    }
  }, [refreshLiveCadence, reloadAfterSync, memory, accountKey]);
  const liveRead = useCallback(() => {
    if (!activeRef.current || document.hidden) return;
    if (pageRequests.current.size > 0) return;
    if (lastSyncCheck.current?.running) void pollRunningJob();
    else void observeIdleSync();
  }, [observeIdleSync, pollRunningJob]);
   
  const dispatchRead = useCallback(() => {
    if (!activeRef.current || document.hidden || pageRequests.current.size > 0) return;
    if (lastSyncCheck.current?.running) void pollRunningJob();
    loadFirstPage(true);
  }, [loadFirstPage, pollRunningJob]);
  useEffect(() => {
    runFirstTickRef.current = tick;
    runDispatchReadRef.current = dispatchRead;
  }, [tick, dispatchRead]);

  const reportFirstCard = useCallback(() => {
    if (!activeRef.current || !firstReadSettled.current || loaded.current.size === 0
      || firstCardReported.current || activatedAt.current === null || document.hidden) return;
    firstCardReported.current = true;
    emitRepliesTiming('first_card', performance.now() - activatedAt.current);
  }, []);

  useEffect(() => {
    if (activeState && roots.length > 0) reportFirstCard();
  }, [activeState, roots, reportFirstCard]);

  // Lifecycle: opening the section paints from the DB first, then may start ONE sync. The
  // visible-tab cadence is its own effect so a status update never restarts the feed read.
  useEffect(() => {
    if (!activeState) return;
    const stopRead = () => {
      pageVersion.current += 1;
      pageController.current?.abort();
      pageController.current = null;
    };
    if (suspended.current && firstReadSettled.current) {
      suspended.current = false;
      openSyncOwed.current = true;
      if (readOnShow.current) {
        readOnShow.current = false;
        if (!chainPending.current || syncInFlight.current || Date.now() < chainNotBefore.current) loadFirstPage(true);
      }
      runFirstTickRef.current();
      if (identityOnShow.current) void hydrateVisibleIdentity(pageVersion.current, pageController.current?.signal, true);
      return stopRead;
    }
    suspended.current = false;
     
    // cadence evidence, so a reactivation can never resurrect the previous run's short loop.
    pageSyncPending.current = false;
    pageInitialSync.current = false;
    pageCoverageUnsettled.current = false;
    fillSettled.current = false;
    firstReadSettled.current = false;
    chainPending.current = false;
    openSyncOwed.current = true;
    if (chainTimer.current !== null) {
      window.clearTimeout(chainTimer.current);
      chainTimer.current = null;
    }
    refreshLiveCadence();
    loadFirstPage(true);
    return stopRead;
  }, [activeState, loadFirstPage, refreshLiveCadence, hydrateVisibleIdentity]);

  useEffect(() => {
    if (!activeState) return;
    // The first sync decision is driven by the first read's settlement, not a timer.
    const timer = window.setInterval(tick, SYNC_POLL_MS);
    const onVisibility = () => {
      if (document.hidden) return;
      if (readOnShow.current) {
        readOnShow.current = false;
        // An owed slice dispatches its own immediate DB read. Do not duplicate the
        // deferred read when the visible tick can dispatch that slice right now.
        if (!chainPending.current || syncInFlight.current || Date.now() < chainNotBefore.current
          || !firstReadSettled.current) loadFirstPage(true);
      }
      tick();
      if (identityOnShow.current) {
        // A same-ids feed read does not re-run the presenter's observation effect.
        void hydrateVisibleIdentity(pageVersion.current, pageController.current?.signal, true);
      }
      reportFirstCard();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeState, hydrateVisibleIdentity, loadFirstPage, reportFirstCard, tick]);

   
  useEffect(() => {
    const sync = () => setLiveTabVisible(!document.hidden);
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);
  // While a run is live/owed and the feed has no roots, read every second for its first
  // ten seconds; subsequently (and with content) the 5 s cadence applies.
  useEffect(() => {
    if (!activeState || !liveCadence || !liveTabVisible) return;
    let timer: number;
    const schedule = () => {
      const fast = roots.length === 0 && Date.now() - liveStartedAt.current < SYNC_EMPTY_FAST_WINDOW_MS;
      timer = window.setTimeout(() => {
        liveRead();
        schedule();
      }, fast ? SYNC_EMPTY_POLL_MS : SYNC_LIVE_POLL_MS);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [activeState, liveCadence, liveRead, liveTabVisible, roots.length]);

  const setActive = useCallback((next: boolean, offstage = false) => {
    if (!next && offstage) {
      suspended.current = true;
      activeRef.current = false;
      setActiveState(false);
      if (chainTimer.current !== null) { window.clearTimeout(chainTimer.current); chainTimer.current = null; }
      return;
    }
    activeRef.current = next;
    if (next) {
      // A retained root makes this a warm re-entry, not another cold first-card sample.
      activatedAt.current = loaded.current.size === 0 ? performance.now() : null;
      firstCardReported.current = false;
      if (sessionAnswers.current.size > 0) sessionAnswersActivated.current = true;
      firstDispatchReported.current = false;
    } else {
      if (sessionAnswersActivated.current) {
        const answeredIds = new Set(sessionAnswers.current.keys());
        sessionAnswers.current.clear();
        sessionAnswersActivated.current = false;
        const retained = new Map(loaded.current);
        for (const [rootId, group] of retained) {
          const branches = group.view.branches.filter((branch) => !answeredIds.has(branch.targetId));
          if (branches.length === group.view.branches.length) continue;
          if (branches.length === 0) retained.delete(rootId);
          else retained.set(rootId, { ...group, view: { ...group.view, branches } });
        }
        loaded.current = retained;
        commitLoaded();
      }
      activatedAt.current = null;
    }
    setActiveState(next);
    if (!next) {
       
      // its timer clear here, so the short cadence cannot survive the surface going away.
      chainPending.current = false;
      identityOnShow.current = false;
      identityResumedForPage.current = null;
      readOnShow.current = false;
      pageSyncPending.current = false;
      pageInitialSync.current = false;
      pageCoverageUnsettled.current = false;
      if (chainTimer.current !== null) {
        window.clearTimeout(chainTimer.current);
        chainTimer.current = null;
      }
    }
    refreshLiveCadence();
  }, [commitLoaded, refreshLiveCadence]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      activeRef.current = false;
      pageVersion.current += 1;
      if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
      if (chainTimer.current !== null) window.clearTimeout(chainTimer.current);
      chainPending.current = false;
      pageController.current?.abort();
      pageController.current = null;
    };
  }, []);

   

  const loadMoreRoots = useCallback(() => {
    // DB-only pagination: a next stored page is read whether or not a sync runs (a silent return here stalled the list until the sync ended).
    if (lastCursor.current === null) return;
    setLoadingMoreRoots(true);
    void requestPage(lastCursor.current, false, pageVersion.current, pageController.current?.signal).finally(() => setLoadingMoreRoots(false));
  }, [requestPage]);

  const refresh = useCallback(() => {
    // Explicit refresh preserves the current server filter scope.
    void executeSync('manual', true);
  }, [executeSync]);

  // A server filter change reads page 1; search debounces to one read per settled term.
  const setFilters = useCallback((next: RepliesFilterState) => {
    const queryChanged = next.query !== filtersRef.current.query;
    const scopeChanged = !queryChanged && (
      next.source !== filtersRef.current.source
      || next.status !== filtersRef.current.status
      || next.period !== filtersRef.current.period
      || next.sort !== filtersRef.current.sort
      || mentionKey(next.mention) !== mentionKey(filtersRef.current.mention)
    );
    if (!queryChanged && !scopeChanged) return;
    if (searchTimer.current !== null) {
      window.clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    filtersRef.current = next;
    setFiltersState(next);
    if (!activeRef.current) return;
    if (queryChanged && next.query.trim().length > 0) {
      searchTimer.current = window.setTimeout(() => {
        searchTimer.current = null;
        if (filtersRef.current === next) loadFirstPage(true);
      }, SEARCH_DEBOUNCE_MS);
      return;
    }
    loadFirstPage(true);
  }, [loadFirstPage]);

  const recordReplyPublished = useCallback((targetPostId: string, patch: {
    text: string;
    url: string | null;
    remotePostId: string;
    publishedAt: string | null;
    authorId: string | null;
    authorName: string | null;
    authorHandle: string | null;
    authorAvatarUrl: string | null;
  }) => {
    let touched = false;
    const nextLoaded = new Map<string, LoadedGroup>();
    for (const [rootId, loadedGroup] of loaded.current) {
      if (loadedGroup.view.rootIsTarget && loadedGroup.view.root.id === targetPostId) {
        touched = true;
        const confirmed: LoadedGroup = { ...loadedGroup, view: { ...loadedGroup.view, root: { ...loadedGroup.view.root, responseLabel: 'replied' }, unansweredCount: 0, countQualified: false } };
        nextLoaded.set(rootId, confirmed);
        if (filtersRef.current.status === 'needs') {
          sessionAnswers.current.set(targetPostId, { group: confirmed, scope: filtersRef.current });
          if (activeRef.current) sessionAnswersActivated.current = true;
        }
        continue;
      }
      const branchIndex = loadedGroup.view.branches.findIndex((branch) => branch.targetId === targetPostId);
      if (branchIndex === -1) {
        nextLoaded.set(rootId, loadedGroup);
        continue;
      }
      touched = true;
      const branch = loadedGroup.view.branches[branchIndex];
      const wasCounted = branch.target.responseLabel === 'unanswered' && loadedGroup.view.unansweredCount > 0;
      const child: ReplyMessageView = {
        id: patch.remotePostId,
        parentId: targetPostId,
        eligibility: null,
        author: {
          id: patch.authorId ?? 'self',
          // The saved connection name is provider text decoded once; the authored reply
          // text below stays raw, including any literal entity the founder typed.
          name: decodeProviderText(patch.authorName),
          handle: patch.authorHandle,
          avatarUrl: patch.authorAvatarUrl,
          identityState: 'loaded',
          followersCount: null,
          verified: null,
        },
        text: patch.text,
        createdAt: patch.publishedAt,
        availability: 'available',
        isOurs: true,
        isTarget: false,
        responseLabel: null,
        metrics: null,
        permalink: patch.url,
        media: null,
      };
      const confirmed: ReplyBranchView = {
        ...branch,
        target: { ...branch.target, responseLabel: 'replied' },
        ourReply: child,
      };
      nextLoaded.set(rootId, {
        ...loadedGroup,
        view: {
          ...loadedGroup.view,
          branches: loadedGroup.view.branches.map((item, index) => index === branchIndex ? confirmed : item),
          unansweredCount: wasCounted ? loadedGroup.view.unansweredCount - 1 : loadedGroup.view.unansweredCount,
        },
      });
      if (filtersRef.current.status === 'needs') {
        sessionAnswers.current.set(targetPostId, {
          group: {
            ...loadedGroup,
            view: { ...loadedGroup.view, branches: [confirmed], unansweredCount: 0, countQualified: false },
          },
          scope: filtersRef.current,
        });
        if (activeRef.current) sessionAnswersActivated.current = true;
      }
    }
    if (touched) {
      loaded.current = nextLoaded;
      commitLoaded();
    }
  }, [commitLoaded]);

  const openOriginal = useCallback((permalink: string) => {
    window.open(permalink, '_blank', 'noopener');
  }, []);

  

  const reconnect = useCallback(() => {
    const next = `${window.location.pathname}${window.location.search}`;
     
    window.location.assign(xConnectUrl(next));
  }, []);

  return useMemo(() => ({
    setActive,
    filters,
    setFilters,
    state,
    roots,
    syncFailure,
    hasMoreRoots,
    loadingMoreRoots,
    refreshDisabledUntil: cooldownUntil,
    syncing,
    refresh,
    skippedAuthorCount,
    total,
    scopeTotal,
    updateAuthorSkips,
    observePosts,
    loadMoreRoots,
    recordReplyPublished,
    openOriginal,
    reconnect,
  }), [
    skippedAuthorCount, total, scopeTotal, updateAuthorSkips,
    cooldownUntil, filters, hasMoreRoots, loadingMoreRoots, syncFailure,
    loadMoreRoots, observePosts, openOriginal, reconnect, refresh,
    recordReplyPublished, roots, setActive, setFilters, state, syncing,
  ]);
}
