'use client';

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Platform } from '@/lib/platforms/types';
import type { ConnectionView } from './connect-shared';
import type { VoiceState } from '@/lib/tone/writer';
import { SHORT_MEMORY_MS, RetiredTabRead, TabMemory, TabMemoryScopeError, useTabMemory } from '@/components/dash/tab-memory';

export type ConnectionMap = Partial<Record<Platform, ConnectionView>>;
export interface UseConnections {
  connections: ConnectionMap; voiceState: VoiceState; loading: boolean; error: boolean; settled: boolean;
  /** A successful value is known, including an empty/disconnected result; `error` reports the latest failed read. */
  hasValue: boolean;
  refetch: () => void; operationId: string;
}
type ConnectionData = { connections: ConnectionMap; voiceState: VoiceState; pending: boolean };
type ReaderState = { loading: boolean; error: boolean; settled: boolean; operation: number; authEnded: boolean };
type ConnectionReader = {
  subscribe(listener: () => void): () => void;
  snapshot(): ReaderState;
  load(force?: boolean, background?: boolean): Promise<void>;
  attach(): () => void;
};
const PENDING_VOICE_POLL_MS = 5_000;
const PENDING_VOICE_POLL_LIMIT_MS = 90_000;
const readers = new WeakMap<TabMemory, ConnectionReader>();

/** One pending-voice driver per scoped entry, shared by all three consumers; its bound survives detaching. */
function createReader(memory: TabMemory): ConnectionReader {
  let state: ReaderState = { loading: false, error: false, settled: false, operation: 0, authEnded: false };
  const listeners = new Set<() => void>();
  let references = 0;
  let flight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingSince: number | null = null;
  let account: string | null = null;
  let identityKnown = false;
  let lastPendingReadAt: number | null = null;
  const publish = (next: ReaderState) => { state = next; for (const listener of listeners) listener(); };
  const schedule = () => {
    clearTimeout(timer); timer = undefined;
    const data = memory.peek<ConnectionData>('connections');
    if (!references || !memory.active || flight || !data?.pending || !data.connections.x || pendingSince === null) return;
    const remaining = pendingSince + PENDING_VOICE_POLL_LIMIT_MS - Date.now();
    if (remaining <= 0 || document.visibilityState !== 'visible') return;
    timer = setTimeout(onVisible, Math.min(PENDING_VOICE_POLL_MS, remaining));
  };
  const load = (force = false, background = false): Promise<void> => {
    if (!memory.active) return Promise.resolve();
    if (force && !background) {
      memory.invalidate('connections', 'context', 'feeds', 'my-replies', 'analytics', 'queue-lists', 'queue-layout', 'queue-slots', 'queue-calendar', 'mentions-sync');
      flight = null;
    }
    if (flight) return flight;
    if (!background && !memory.fresh('connections', [], SHORT_MEMORY_MS)) {
      publish({ ...state, loading: true, error: false, operation: state.operation + 1 });
    }
    const read = async (): Promise<ConnectionData> => {
      const response = await fetch('/api/connections', { cache: 'no-store' });
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) throw new TabMemoryScopeError(response.status);
        throw new Error(String(response.status));
      }
      const body = await response.json() as { connections?: ConnectionMap; voiceState?: VoiceState };
      const connections = body.connections ?? {};
      const voiceState = body.voiceState ?? 'pending';
      return { connections, voiceState, pending: Boolean(connections.x && body.voiceState === 'pending') };
    };
    const request = (memory.userId === null
      ? read().then((data) => { memory.record('connections', [], data); return data; })
      : memory.read('connections', [], SHORT_MEMORY_MS, read, { force: background })).then((data) => {
      if (!memory.active) return;
      const nextAccount = data.connections.x?.xConnection?.externalUserId ?? data.connections.x?.id ?? null;
      if (identityKnown && account !== nextAccount) memory.invalidate('connections-identity', 'context', 'feeds', 'my-replies', 'analytics', 'queue-lists', 'queue-layout', 'queue-slots', 'queue-calendar', 'mentions-sync');
      identityKnown = true;
      if (data.pending) {
        if (account !== nextAccount || pendingSince === null) pendingSince = Date.now();
      } else { pendingSince = null; lastPendingReadAt = null; }
      account = nextAccount;
      publish({ ...state, loading: false, error: false, settled: true, authEnded: false });
    }).catch((error: unknown) => {
      if (!memory.active || error instanceof RetiredTabRead) return;
      if (error instanceof TabMemoryScopeError) {
        if (memory.userId !== null) memory.retire();
        else memory.invalidate();
        publish({ ...state, loading: false, error: true, settled: true, authEnded: true });
        return;
      }
      if (!background) publish({ ...state, loading: false, error: true, settled: true });
    }).finally(() => { if (flight === request) { flight = null; schedule(); } });
    flight = request;
    return request;
  };
  function onVisible() {
    if (!references || document.visibilityState !== 'visible' || pendingSince === null
      || Date.now() - pendingSince >= PENDING_VOICE_POLL_LIMIT_MS) return;
    if (flight || lastPendingReadAt !== null && Date.now() - lastPendingReadAt < PENDING_VOICE_POLL_MS) return;
    lastPendingReadAt = Date.now();
    void load(false, true);
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    load,
    attach() {
      references++;
      if (references === 1) {
        window.addEventListener('focus', onVisible);
        document.addEventListener('visibilitychange', onVisible);
      }
      void load();
      return () => {
        references--;
        if (references === 0) {
          clearTimeout(timer); timer = undefined;
          window.removeEventListener('focus', onVisible);
          document.removeEventListener('visibilitychange', onVisible);
        }
      };
    },
  };
}

/** No verified Grid owner means a private hook-local reader, never cross-consumer private reuse. */
export function useConnections(initial: ConnectionMap = {}, active = true): UseConnections {
  const scoped = useTabMemory();
  const [local] = useState(() => new TabMemory('unverified-hook'));
  const memory = scoped ?? local;
  const reader = useMemo(() => {
    let reader = readers.get(memory);
    if (!reader) { reader = createReader(memory); readers.set(memory, reader); }
    return reader;
  }, [memory]);
  const status = useSyncExternalStore(reader.subscribe, reader.snapshot, reader.snapshot);
  const known = memory.peek<ConnectionData>('connections');
  const [shown, setShown] = useState<{ memory: TabMemory; data: ConnectionData | undefined }>(() => ({ memory, data: known }));
  if (known && (shown.memory !== memory || shown.data !== known)) setShown({ memory, data: known });
  const data = status.authEnded ? undefined : known ?? (shown.memory === memory ? shown.data : undefined);
  useEffect(() => { if (active) return reader.attach(); }, [reader, active]);
  const refetch = useCallback(() => { void reader.load(true); }, [reader]);
  return { connections: status.authEnded ? {} : data?.connections ?? initial, voiceState: data?.voiceState ?? 'pending', loading: status.loading,
    error: status.error, settled: Boolean(data) || status.settled || Object.keys(initial).length > 0,
    hasValue: !status.authEnded && (Boolean(data) || Object.keys(initial).length > 0),
    refetch, operationId: `connections:${status.operation}` };
}
