'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { MyReply, MyReplyParentFields } from '@/lib/replies/my-replies';
import type { OwnPostsCoverage } from '@/lib/x-analytics/types';
import type { MyRepliesSort } from './my-replies-filter';
import { RetiredTabRead, TAB_MEMORY_MS, useTabMemory, useTabMemoryGeneration } from '../tab-memory';

export interface MyRepliesPage { replies: MyReply[]; nextCursor: string | null; coverage: OwnPostsCoverage }
interface ListState { replies: MyReply[]; nextCursor: string | null; coverage: OwnPostsCoverage | null; pending: boolean; successful: boolean; failed: boolean; accountState: 'never_connected' | 'reconnect_required' | 'no_workspace' | null; originalPending: readonly string[] }

class MyRepliesReadError extends Error {
  constructor(readonly status: number, readonly code?: string) { super('my_replies_unavailable'); }
}

/** A generation owns all page commits and stale-cursor recovery. Pagination acquires synchronously. */
export function useMyReplies(onFailure: () => void) {
  const memory = useTabMemory();
  const known = memory?.peek<MyRepliesPage>('my-replies', ['recent']);
  const [state, setState] = useState<ListState>({ replies: known?.replies ?? [], nextCursor: known?.nextCursor ?? null, coverage: known?.coverage ?? null, pending: !known, successful: !!known, failed: false, accountState: null, originalPending: [] });
  const owner = useRef({ generation: 0, sort: 'recent' as MyRepliesSort, pending: false, abort: null as AbortController | null, cursor: null as string | null, accountState: null as ListState['accountState'] });
  const memoryGeneration = useTabMemoryGeneration(memory, 'my-replies', [owner.current.sort]);
  const handledGeneration = useRef(memoryGeneration);
  /** Replies whose original retry is in flight: a second press on the same card is refused until it settles. */
  const originalsInFlight = useRef(new Set<string>());

  const request = useCallback(async function load(sort: MyRepliesSort, cursor: string | null, restart: boolean, force = false): Promise<void> {
    const current = owner.current;
    if (current.accountState) return;
    if (!restart && current.pending) return;
    const changingSort = restart && current.sort !== sort;
    if (restart) {
      current.abort?.abort();
      current.generation++;
      current.sort = sort;
      current.cursor = null;
    }
    const generation = current.generation;
    const abort = new AbortController();
    current.abort = abort;
    current.pending = true;
    if (force) {
      memory?.invalidate('my-replies');
      handledGeneration.current = memory?.generation('my-replies', [sort]) ?? 0;
    }
    const saved = cursor ? undefined : memory?.peek<MyRepliesPage>('my-replies', [sort]);
    setState((previous) => ({ ...previous,
      ...(saved ? { replies: saved.replies, nextCursor: saved.nextCursor, coverage: saved.coverage, successful: true } : {}),
      pending: cursor !== null || !saved && (!previous.successful || changingSort),
      successful: !!saved || previous.successful && !changingSort, failed: restart ? false : previous.failed,
    }));
    try {
      const read = async () => {
        const params = new URLSearchParams({ sort });
        if (cursor) params.set('cursor', cursor);
        const response = await fetch(`/api/my-replies?${params}`, { signal: memory && !cursor ? undefined : abort.signal, cache: 'no-store' });
        const body = await response.json();
        if (!response.ok || !Array.isArray(body.replies)) throw new MyRepliesReadError(response.status, body.error);
        return body as MyRepliesPage;
      };
      const page = memory && !cursor ? await memory.read('my-replies', [sort], TAB_MEMORY_MS, read) : await read();
      if (generation !== owner.current.generation || abort.signal.aborted || memory?.active === false) return;
      current.cursor = page.nextCursor;
      setState((previous) => ({ ...previous, replies: cursor ? [...previous.replies, ...page.replies] : page.replies, nextCursor: page.nextCursor, coverage: page.coverage, pending: false, successful: true, failed: false, accountState: null }));
    } catch (error) {
      if (error instanceof RetiredTabRead || memory?.active === false || generation !== owner.current.generation || abort.signal.aborted) return;
      if (error instanceof MyRepliesReadError) {
        if (error.status === 409 && error.code === 'stale_cursor') { await load(sort, null, true, true); return; }
        if (error.status === 401) memory?.retire();
        if (error.code === 'never_connected' || error.code === 'reconnect_required' || error.code === 'no_workspace') {
          memory?.invalidate('my-replies');
          current.accountState = error.code; current.cursor = null;
          setState({ replies: [], nextCursor: null, coverage: null, pending: false, successful: false, failed: false, accountState: error.code, originalPending: [] });
          return;
        }
      }
      setState((previous) => ({ ...previous, pending: false, failed: true }));
      onFailure();
    } finally {
      if (generation === owner.current.generation) current.pending = false;
    }
  }, [onFailure, memory]);

  const restart = useCallback((sort: MyRepliesSort) => { void request(sort, null, true); }, [request]);
  const loadMore = useCallback(() => {
    const current = owner.current;
    if (current.cursor && !current.pending) void request(current.sort, current.cursor, false);
  }, [request]);
  const retry = useCallback(() => { void request(owner.current.sort, null, false, true); }, [request]);

  /**
   * The addressed retry of ONE reply's original: patches that card with the parent fields the server returns.
   * Loaded pages are never reloaded or replaced, so the scroll position and every other card stay as they are.
   */
  const retryOriginal = useCallback(async (reply: MyReply): Promise<void> => {
    if (reply.parentPostId === null || originalsInFlight.current.has(reply.postId)) return;
    originalsInFlight.current.add(reply.postId);
    memory?.invalidate('my-replies');
    handledGeneration.current = memory?.generation('my-replies', [owner.current.sort]) ?? 0;
    const generation = owner.current.generation;
    setState((previous) => ({ ...previous, originalPending: [...previous.originalPending, reply.postId] }));
    try {
      const response = await fetch('/api/my-replies/original', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ postId: reply.postId, parentPostId: reply.parentPostId }),
        cache: 'no-store',
      });
      if (response.status === 401 || response.status === 403) memory?.retire();
      const body = await response.json();
      if (!response.ok || typeof body !== 'object' || body === null || !('parentContextState' in body)) throw new Error('my_replies_original_unavailable');
      memory?.invalidate('my-replies');
      handledGeneration.current = memory?.generation('my-replies', [owner.current.sort]) ?? 0;
      const fields = body as MyReplyParentFields;
      if (generation === owner.current.generation && memory?.active !== false) {
        setState((previous) => ({ ...previous, replies: previous.replies.map((item) => (item.postId === reply.postId ? { ...item, ...fields } : item)) }));
      }
    } catch {
      if (generation === owner.current.generation && memory?.active !== false) onFailure();
    } finally {
      originalsInFlight.current.delete(reply.postId);
      setState((previous) => ({ ...previous, originalPending: previous.originalPending.filter((id) => id !== reply.postId) }));
    }
  }, [onFailure, memory]);

  useEffect(() => {
    restart('recent');
    const current = owner.current;
    return () => { current.generation++; current.abort?.abort(); current.pending = false; };
  }, [restart]);
  useEffect(() => {
    if (handledGeneration.current === memoryGeneration) return;
    handledGeneration.current = memoryGeneration;
    void request(owner.current.sort, null, true);
  }, [memoryGeneration, request]);

  if (memory?.active === false) return { ...state, replies: [], nextCursor: null, coverage: null, pending: false, successful: false, failed: true,
    restart, loadMore, retry, retryOriginal };
  return { ...state, restart, loadMore, retry, retryOriginal };
}
