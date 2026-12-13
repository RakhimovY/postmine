'use client';



import { useEffect, useState, useSyncExternalStore } from 'react';
import { notify } from '@/lib/toast';
import { track } from '@/lib/analytics';
import {
  postsListResponseSchema, runsListResponseSchema, studioPostSchema, type StudioPost, type StudioPostStatus, type StudioRun, type StudioRunStatus,
} from '@/lib/post-studio/contract';

type Transport = (path: string, init?: RequestInit) => Promise<Response>;
let transport: Transport = (path, init) => fetch(path, { cache: 'no-store', ...init });
/** The extension panel routes these calls through its owner-scoped transport (the composer's fetch). */
export function setPostStudioTransport(next: Transport): void {
  transport = next;
}
/** The same transport for the Daily batch request (daily-ensure.ts). */
export function studioFetch(path: string, init?: RequestInit): Promise<Response> {
  return transport(path, init);
}

type Source = {
  key: string;
  list: 'review' | 'history' | 'runs';
  /** Rows of the first request; later More/scroll pages are `pageSize`. */
  firstPage: number;
  pageSize: number;
  /** Every page is loaded at refresh (the review list), committed page by page; later paging happens on the client. */
  all: boolean;
  path: (limit: number, cursor: string | null) => string;
  schema: typeof postsListResponseSchema | typeof runsListResponseSchema;
};
export type ListSlice<T> = {
  items: T[];
  next: string | null;
  today: string | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  loadingMore: boolean;
};
const IDLE: ListSlice<never> = { items: [], next: null, today: null, status: 'idle', loadingMore: false };

const slices = new Map<string, ListSlice<unknown>>();
/** One source object per key, so hook dependencies stay stable across renders. */
const registry = new Map<string, Source>();
const inflight = new Map<string, Promise<boolean>>();
/** The latest read started per key; an older read commits nothing once a newer one starts. */
const sequence = new Map<string, number>();
/** Bumped by clearPostStudioLists: a read that started before the clear never writes its answer. */
let generation = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const emit = () => { for (const listener of listeners) listener(); };

function sourceOf(next: Source): Source {
  const known = registry.get(next.key);
  if (known) return known;
  registry.set(next.key, next);
  return next;
}

function setSlice(key: string, patch: Partial<ListSlice<unknown>>): void {
  slices.set(key, { ...(slices.get(key) ?? IDLE), ...patch });
  emit();
}

function listPath(kind: 'posts' | 'runs', params: Record<string, string>, statuses: readonly string[], limit: number,
  cursor: string | null): string {
  const query = new URLSearchParams(params);
  for (const status of statuses) query.append('status', status);
  query.set('limit', String(limit));
  if (cursor) query.set('cursor', cursor);
  query.set('timeZoneHint', Intl.DateTimeFormat().resolvedOptions().timeZone);
  return `/api/post-studio/${kind}?${query.toString()}`;
}

function postsSource(view: 'review' | 'history', statuses: readonly StudioPostStatus[], firstPage: number, pageSize: number): Source {
  return sourceOf({
    key: `${view}:${statuses.join(',')}`,
    list: view,
    firstPage,
    pageSize,
    all: view === 'review',
    path: (limit, cursor) => listPath('posts', { view }, statuses, limit, cursor),
    schema: postsListResponseSchema,
  });
}

function runsSource(statuses: readonly StudioRunStatus[]): Source {
  return sourceOf({
    key: `runs:${statuses.join(',')}`,
    list: 'runs',
    firstPage: 3,
    pageSize: 10,
    all: false,
    path: (limit, cursor) => listPath('runs', {}, statuses, limit, cursor),
    schema: runsListResponseSchema,
  });
}

/** The review list: today's new posts, read in pages of 100 (the first page commits at once). */
const REVIEW = postsSource('review', [], 100, 100);

/** Drops a post that left `new` from the review slice (see settlePostStatus). */
function dropFromReview(postId: string): void {
  const slice = slices.get(REVIEW.key) as ListSlice<StudioPost> | undefined;
  if (slice) setSlice(REVIEW.key, { items: slice.items.filter((post) => post.id !== postId) });
}

async function fetchPage(source: Source, cursor: string | null, limit: number): Promise<{ today: string; items: unknown[]; next: string | null }> {
  const response = await transport(source.path(limit, cursor));
  if (!response.ok) throw new Error(`post_studio_${response.status}`);
  return source.schema.parse(await response.json());
}

/** One read of a list. `current` says whether this read is still the latest and the list still belongs to this account. */
async function load(source: Source, current: () => boolean): Promise<boolean> {
  const loaded = slices.get(source.key)?.items.length ?? 0;
  const commit = (patch: Partial<ListSlice<unknown>>) => { if (current()) setSlice(source.key, patch); };
  // Only a list that has never loaded shows its skeleton: a refresh or revalidation keeps what is on screen, even when it is empty.
  if ((slices.get(source.key)?.status ?? 'idle') === 'idle') commit({ status: 'loading' });
  try {
    const first = await fetchPage(source, null, Math.min(100, Math.max(source.firstPage, loaded)));
    let items = first.items;
    let next = first.next;
    commit({ items, next: source.all ? null : next, today: first.today, status: 'ready' });
    while (source.all && next) {
      const page = await fetchPage(source, next, 100);
      items = [...items, ...page.items];
      next = page.next;
      commit({ items });
    }
    return true;
  } catch {
    commit({ status: 'error' });
    return false;
  }
}

/**
 * Reads the list's first page (every page for `all` sources). Joins a read already in flight unless `fresh`, which always
 * starts a new read that supersedes the older one. False = the read failed.
 */
function refresh(source: Source, fresh = false): Promise<boolean> {
  const running = inflight.get(source.key);
  if (running && !fresh) return running;
  const seq = (sequence.get(source.key) ?? 0) + 1;
  sequence.set(source.key, seq);
  const started = generation;
  const current = () => started === generation && sequence.get(source.key) === seq;
  const job: Promise<boolean> = load(source, current).finally(() => {
    if (inflight.get(source.key) === job) inflight.delete(source.key);
  });
  inflight.set(source.key, job);
  return job;
}

/** Appends the next page of a history or runs list. False = failed. */
async function loadMore(source: Source): Promise<boolean> {
  const slice = slices.get(source.key);
  if (!slice?.next || slice.loadingMore) return true;
  const started = generation;
  setSlice(source.key, { loadingMore: true });
  try {
    const page = await fetchPage(source, slice.next, source.pageSize);
    if (started === generation) setSlice(source.key, { items: [...(slices.get(source.key)?.items ?? []), ...page.items], next: page.next, loadingMore: false });
    return true;
  } catch {
    if (started === generation) setSlice(source.key, { loadingMore: false });
    return false;
  }
}

/** Revalidates every loaded list on focus and when the page becomes visible. Joins reads in flight. */
let revalidating = false;
function startRevalidation(): void {
  if (revalidating) return;
  revalidating = true;
  const sweep = () => {
    if (document.visibilityState !== 'visible') return;
    for (const source of registry.values()) if (slices.has(source.key)) void refresh(source);
  };
  window.addEventListener('focus', sweep);
  document.addEventListener('visibilitychange', sweep);
}

function useSlice<T>(key: string): ListSlice<T> {
  return useSyncExternalStore(subscribe, () => (slices.get(key) ?? IDLE) as ListSlice<T>, () => IDLE as ListSlice<T>);
}

/** Post-list analytics (skeleton, shown, empty, error): one event each time a list's state changes. */
function useListAnalytics(list: Source['list'], status: ListSlice<unknown>['status'], count: number): void {
  const state =
    status === 'loading' && count === 0 ? 'skeleton'
      : status === 'error' ? 'error'
        : status === 'ready' ? (count > 0 ? 'shown' : 'empty')
          : null;
  useEffect(() => {
    if (state) track('post_studio_list', { list, state });
  }, [list, state]);
}

/** Loads the source when enabled, and again on every mount (joins a read in flight). One toast per list on failure. */
function useLoaded<T>(source: Source, enabled: boolean, failedTitle: string): ListSlice<T> {
  const slice = useSlice<T>(source.key);
  useListAnalytics(source.list, slice.status, slice.items.length);
  useEffect(() => {
    if (!enabled) return;
    startRevalidation();
    void refresh(source).then((ok) => {
      if (!ok) notify({ type: 'error', title: failedTitle, id: `post-studio-list:${source.key}` });
    });
  }, [enabled, source, failedTitle]);
  return slice;
}

function pagedLoader(source: Source, failedTitle: string): () => void {
  return () => {
    void loadMore(source).then((ok) => {
      if (!ok) notify({ type: 'error', title: failedTitle, id: `post-studio-list:${source.key}` });
    });
  };
}

/** To review: today's new posts of every kind, all loaded. Shared by Post Studio, the composer block, Home and the extension. */
export function useReviewPosts(enabled: boolean, failedTitle: string): ListSlice<StudioPost> {
  return useLoaded<StudioPost>(REVIEW, enabled, failedTitle);
}

 
let freshReads = 0;

/**
 * One post's photos, read from the server (the read Post Studio's list uses). Undefined until a read settles. After a refresh starts,
 * the last photos stay but `current` is false until a read of that refresh lands. A failed read sets `failed`; `retry` reads again.
 * `postId` null reads nothing.
 */
export function useStudioPostPhotos(postId: string | null): { imageAssetIds: string[]; current: boolean; failed: boolean; retry: () => void } | undefined {
  const version = useSyncExternalStore(subscribe, () => freshReads, () => freshReads);
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ postId: string; version: number; imageAssetIds: string[] | null } | null>(null);
  useEffect(() => {
    if (!postId) return;
    let live = true;
    const settle = (imageAssetIds: string[] | null) => { if (live) setRead({ postId, version, imageAssetIds }); };
    void studioFetch(`/api/post-studio/posts/${encodeURIComponent(postId)}`)
      .then(async (response) => {
        const body = response.ok ? studioPostSchema.safeParse(await response.json()) : null;
        settle(body?.success ? body.data.imageAssetIds : null);
      })
      .catch(() => settle(null));
    return () => { live = false; };
  }, [postId, version, attempt]);
  if (!read || read.postId !== postId) return undefined;
  return {
    imageAssetIds: read.imageAssetIds ?? [], current: read.imageAssetIds !== null && read.version === version, failed: read.imageAssetIds === null,
    retry: () => setAttempt((count) => count + 1),
  };
}

/** Post history: retention-window posts with the given statuses, newest first, ten per page. Empty statuses load nothing. */
export function useHistoryPosts(statuses: readonly StudioPostStatus[], failedTitle: string): { slice: ListSlice<StudioPost>; loadMore: () => void } {
  const source = postsSource('history', statuses, 10, 10);
  return { slice: useLoaded<StudioPost>(source, statuses.length > 0, failedTitle), loadMore: pagedLoader(source, failedTitle) };
}

/** Runs with the given statuses, newest first: three first, then ten per More. Empty statuses load nothing. */
export function useRuns(statuses: readonly StudioRunStatus[], failedTitle: string): { slice: ListSlice<StudioRun>; loadMore: () => void } {
  const source = runsSource(statuses);
  return { slice: useLoaded<StudioRun>(source, statuses.length > 0, failedTitle), loadMore: pagedLoader(source, failedTitle) };
}

/**
 * Sends a status change for one post, then settles it (drops it from To review and re-reads every loaded post list). A refused
 * change raises one toast (same id) and keeps the card; a 409 (the post moved on elsewhere) also re-reads. Returns false when the
 * server refused it. `hold` sends the change only: the caller settles it when the card's own dialog is done (a publish).
 */
export async function changePostStatus(postId: string, status: StudioPostStatus, failedTitle: string, hold = false,
  rollback?: () => void): Promise<boolean> {
  const response = await transport(`/api/post-studio/posts/${encodeURIComponent(postId)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }),
  }).catch(() => null);
  if (!response?.ok) {
    notify({ type: 'error', title: failedTitle, id: 'post-studio-status' });
    rollback?.();
    // A conflict (the post moved on elsewhere) then reads the lists from the server; if that read fails, the rolled-back state stays.
    if (response?.status === 409) await refreshPosts();
    return false;
  }
  if (!hold) await settlePostStatus(postId, status);
  return true;
}

/** A post that left `new` drops from To review at once; the refetch that follows only confirms it. */
export async function settlePostStatus(postId: string, status: StudioPostStatus): Promise<void> {
  if (status !== 'new') dropFromReview(postId);
  await refreshPosts();
}



export async function dismissPost(postId: string, failedTitle: string): Promise<boolean> {
  const undo: (() => void)[] = [];
  for (const source of registry.values()) {
    const slice = slices.get(source.key) as ListSlice<StudioPost> | undefined;
    const index = slice?.items.findIndex((post) => post.id === postId) ?? -1;
    if (source.list === 'runs' || !slice || index < 0) continue;
    const post = slice.items[index]!;
    const key = source.key;
    if (source.list === 'review') {
      setSlice(key, { items: slice.items.filter((item) => item.id !== postId) });
      undo.push(() => {
        const items = [...(slices.get(key)?.items ?? [])] as StudioPost[];
        if (items.some((item) => item.id === postId)) return;
        items.splice(index, 0, post);
        setSlice(key, { items });
      });
    } else {
      setSlice(key, { items: slice.items.map((item) => (item.id === postId ? { ...item, status: 'dismissed' } : item)) });
      undo.push(() => setSlice(key, { items: ((slices.get(key)?.items ?? []) as StudioPost[]).map((item) => (item.id === postId ? post : item)) }));
    }
  }
  return changePostStatus(postId, 'dismissed', failedTitle, false, () => { for (const restore of undo) restore(); });
}

/** Fresh read of every loaded post list (review and the history lists): a status change moves a post between them. */
export async function refreshPosts(): Promise<void> {
  freshReads += 1;
  emit();
  const loaded = [...registry.values()].filter((source) => source.list !== 'runs' && slices.has(source.key));
  await Promise.all(loaded.map((source) => refresh(source, true)));
}

 
export async function refreshLoadedLists(): Promise<void> {
  const loaded = [...registry.values()].filter((source) => slices.has(source.key));
  await Promise.all(loaded.map((source) => refresh(source, true)));
}

/** Forgets every list and drops reads still in flight (another account signed in on this surface). */
export function clearPostStudioLists(): void {
  generation += 1;
  slices.clear();
  inflight.clear();
  emit();
}
