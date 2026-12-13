'use client';

import { useSyncExternalStore } from 'react';
import type { MissionId } from '@/lib/ai-credits/contracts';
import { missionsSchema, type MissionsReadModel } from '@/lib/onboarding/missions-wire';



export type MissionsRead =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; episode: number }
  | { status: 'ready'; model: MissionsReadModel; cached?: true };

export type MissionsSnapshot = {
  owner: string | null;
  read: MissionsRead;
};

const SERVER_SNAPSHOT: MissionsSnapshot = { owner: null, read: { status: 'idle' } };
/** Some completions are written by the server a moment after the action returns: one follow-up read covers them. */
const FOLLOW_UP_MS = 2_000;

/** The last good read model per owner: the next visit renders it at once, then the fresh read reconciles. */
function cacheKey(owner: string) { return `pm.home.missions.cache:${owner}`; }
function readCache(owner: string): MissionsReadModel | null {
  try {
    const parsed = missionsSchema.safeParse(JSON.parse(window.localStorage.getItem(cacheKey(owner)) ?? 'null'));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
function writeCache(owner: string, model: MissionsReadModel) {
  try {
    window.localStorage.setItem(cacheKey(owner), JSON.stringify(model));
  } catch {
    // Privacy mode: the cache lasts for this page only.
  }
}
 
function removeRetiredKeys(owner: string) {
  try {
    window.localStorage.removeItem(`pm.home.missions.closed:${owner}`);
    window.localStorage.removeItem(`pm.home.missions.tip-seen:${owner}`);
  } catch {
    // Privacy mode: nothing was persisted.
  }
}

export async function fetchMissions(signal?: AbortSignal): Promise<MissionsReadModel> {
  const response = await fetch('/api/credits/missions', { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`missions_${response.status}`);
  return missionsSchema.parse(await response.json());
}

/** The first frame's known state from the owner's last good read: true = first steps (the Home card renders for any non-empty list), false = none, null = unknown. */
export function cachedFirstSteps(owner: string): boolean | null {
  const model = readCache(owner);
  return model ? model.missions.length > 0 : null;
}

export interface MissionsStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): MissionsSnapshot;
  getServerSnapshot(): MissionsSnapshot;
  /** Called by the dashboard with the verified auth user; a different user drops all state. */
  setOwner(owner: string): void;
  /** Resolves true only when this read's response was published as the current ready model (false: no owner, failed, or superseded). */
  refresh(): Promise<boolean>;
  /** After a successful action that can complete `id`: one read now, and one more in 2 s if it is still pending. */
  refreshAfter(id: MissionId): void;
}

export function createMissionsStore(load: (signal?: AbortSignal) => Promise<MissionsReadModel> = fetchMissions): MissionsStore {
  let snapshot: MissionsSnapshot = SERVER_SNAPSHOT;
  let flight: Promise<boolean> | null = null;
  let abort: AbortController | null = null;
  let episode = 0;
  const listeners = new Set<() => void>();
  const followUps = new Map<MissionId, number>();
  const publish = (update: Partial<MissionsSnapshot>) => {
    snapshot = { ...snapshot, ...update };
    for (const listener of listeners) listener();
  };
  const isPending = (id: MissionId) => snapshot.read.status === 'ready'
    && snapshot.read.model.missions.some((mission) => mission.id === id && mission.state === 'pending');

  const refresh = (): Promise<boolean> => {
    const owner = snapshot.owner;
    if (!owner) return Promise.resolve(false);
    if (flight) return flight;
    const controller = new AbortController();
    abort = controller;
    // A refresh over a shown model keeps it on screen (no content -> skeleton flicker).
    if (snapshot.read.status !== 'ready') publish({ read: { status: 'loading' } });
    const operation = (async (): Promise<boolean> => {
      try {
        const model = await load(controller.signal);
        if (controller.signal.aborted || snapshot.owner !== owner) return false;
        writeCache(owner, model);
        publish({ read: { status: 'ready', model } });
        return true;
      } catch {
        if (controller.signal.aborted || snapshot.owner !== owner) return false;
        // A failed refresh never replaces known progress with an error or with zero.
        if (snapshot.read.status === 'ready') return false;
        episode += 1;
        publish({ read: { status: 'error', episode } });
        return false;
      }
    })();
    flight = operation;
    void operation.finally(() => { if (flight === operation) flight = null; });
    return operation;
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    getServerSnapshot: () => SERVER_SNAPSHOT,
    setOwner(owner: string) {
      if (snapshot.owner === owner) return;
      abort?.abort();
      flight = null;
      for (const timer of followUps.values()) window.clearTimeout(timer);
      followUps.clear();
      removeRetiredKeys(owner);
      const cached = readCache(owner);
      publish({ owner, read: cached ? { status: 'ready', model: cached, cached: true } : { status: 'idle' } });
      void refresh();
    },
    refresh,
    refreshAfter(id: MissionId) {
      if (!snapshot.owner) return;
      // Concurrent actions share one read; a mission gets at most one pending follow-up.
      void refresh().then(() => {
        if (!isPending(id) || followUps.has(id)) return;
        followUps.set(id, window.setTimeout(() => {
          followUps.delete(id);
          void refresh();
        }, FOLLOW_UP_MS));
      });
    },
  };
}

/** The dashboard session's one store. Tests create their own with `createMissionsStore`. */
export const missionsStore: MissionsStore = createMissionsStore();

export function useMissions(store: MissionsStore = missionsStore): MissionsSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
}
