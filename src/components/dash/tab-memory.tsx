'use client';

import { createContext, Fragment, useCallback, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';

export const TAB_MEMORY_MS = 300_000;
export const SHORT_MEMORY_MS = 60_000;

export class RetiredTabRead extends Error {
  constructor() { super('retired_tab_read'); }
}

/** Observed wire identity only; no session, credential or authorization result is retained. */
export class TabMemoryScopeError extends Error {
  constructor(readonly reason: 401 | 403 | 'scope_mismatch') { super('private_read_unavailable'); }
}

type Entry = {
  resource: string;
  value: unknown;
  known: boolean;
  succeededAt: number | null;
  settled: boolean;
  generation: number;
  flight: Promise<unknown> | null;
  consumers: number;
};

/** Browser DTO memory only. Hits never move succeededAt; invalidation retires pending answers. */
export class TabMemory {
  private entries = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private passive = new Map<string, number>();
  private versions = new Map<string, number>();
  private revision = 0;
  active = true;

  constructor(readonly owner: string, readonly userId: string | null = null) {}

  private entry(resource: string, params: readonly unknown[]): Entry {
    const key = JSON.stringify([this.owner, resource, params]);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { resource, value: undefined, known: false, succeededAt: null, settled: false, generation: 0, flight: null, consumers: 0 };
      this.entries.set(key, entry);
    }
    return entry;
  }

  demand(resource: string, params: readonly unknown[]): () => void {
    const entry = this.entry(resource, params);
    entry.consumers++;
    return () => { entry.consumers--; };
  }

  demanded(resource: string, params: readonly unknown[]): boolean {
    return this.active && this.entry(resource, params).consumers > 0;
  }

  peek<T>(resource: string, params: readonly unknown[] = []): T | undefined {
    if (!this.active || typeof window === 'undefined') return undefined;
    return this.entry(resource, params).value as T | undefined;
  }

  fresh(resource: string, params: readonly unknown[], windowMs: number): boolean {
    if (!this.active || typeof window === 'undefined') return false;
    const entry = this.entry(resource, params);
    return entry.known && entry.settled && entry.succeededAt !== null && Date.now() - entry.succeededAt < windowMs;
  }

  generation(resource: string, params: readonly unknown[]): number {
    if (!this.active) return this.revision;
    return this.entry(resource, params).generation;
  }

  read<T>(resource: string, params: readonly unknown[], windowMs: number, load: () => Promise<T>, options: {
    force?: boolean; settled?: (value: T) => boolean;
  } = {}): Promise<T> {
    if (!this.active) return Promise.reject(new RetiredTabRead());
    // Client effects own all reads; SSR never installs a private process-global snapshot.
    if (typeof window === 'undefined') return load();
    const entry = this.entry(resource, params);
    if (!options.force && this.fresh(resource, params, windowMs)) return Promise.resolve(entry.value as T);
    if (entry.flight) return entry.flight as Promise<T>;
    const generation = entry.generation;
    const flight = load().then((value) => {
      if (!this.active || entry.generation !== generation) throw new RetiredTabRead();
      entry.value = value;
      entry.known = true;
      entry.succeededAt = Date.now();
      entry.settled = options.settled?.(value) ?? true;
      this.publish();
      return value;
    }, (error: unknown) => {
      if (!this.active || entry.generation !== generation) throw new RetiredTabRead();
      if (error instanceof TabMemoryScopeError
        || error instanceof Error && 'status' in error && (error.status === 401 || error.status === 403)) this.retire();
      throw error;
    }).finally(() => { if (entry.flight === flight) entry.flight = null; });
    entry.flight = flight;
    return flight;
  }

  /** Already validated successful wire answers, never cache hits or mutation acknowledgements. */
  record<T>(resource: string, params: readonly unknown[], value: T, settled = true): void {
    if (!this.active || typeof window === 'undefined') return;
    const entry = this.entry(resource, params);
    entry.value = value; entry.known = true; entry.settled = settled; entry.succeededAt = Date.now();
    this.publish();
  }

  invalidate(...resources: string[]): void {
    if (!this.active) {
      for (const current of owners.values()) {
        if (current !== this && (current.owner === this.owner || this.userId !== null && current.userId === this.userId)) current.invalidate(...resources);
      }
      return;
    }
    for (const entry of this.entries.values()) {
      if (resources.length && !resources.includes(entry.resource)) continue;
      this.clear(entry);
    }
    this.publish();
  }

  /** Project values stay project-local; workspace-level Context fields also evict a current project of the same user. */
  invalidateKey(resource: string, params: readonly unknown[] = [], shared = false): void {
    if (shared && this.userId !== null) {
      if (this.active) this.invalidateKey(resource, params);
      for (const current of owners.values()) if (current !== this && current.userId === this.userId) current.invalidateKey(resource, params);
      return;
    }
    if (!this.active) {
      const current = owners.get(this.owner);
      if (current && current !== this) current.invalidateKey(resource, params);
      return;
    }
    this.clear(this.entry(resource, params));
    this.publish();
  }

  private clear(entry: Entry): void {
    entry.generation++; entry.value = undefined; entry.known = false;
    entry.succeededAt = null; entry.settled = false; entry.flight = null;
  }

  /** An acknowledged domain version invalidates every selection once, not once per consumer. */
  synchronize(resource: string, version: number): void {
    if (!this.active) return;
    const previous = this.versions.get(resource);
    this.versions.set(resource, version);
    if (previous !== undefined && previous !== version) this.invalidate(resource);
  }

  /** Passive visibility/poll starts are bounded even when the last attempt failed. */
  admitPassive(resource: string, interval: number): boolean {
    if (!this.active) return false;
    const previous = this.passive.get(resource);
    if (previous !== undefined && Date.now() - previous < interval) return false;
    this.passive.set(resource, Date.now());
    return true;
  }

  retire(notify = true): void {
    if (!this.active) return;
    this.active = false;
    for (const entry of this.entries.values()) this.clear(entry);
    this.entries.clear();
    this.passive.clear(); this.versions.clear();
    if (owners.get(this.owner) === this) owners.delete(this.owner);
    this.revision++;
    if (notify) for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.revision;
  private publish(): void {
    this.revision++;
    for (const listener of this.listeners) listener();
  }
}

const owners = new Map<string, TabMemory>();
const TabMemoryContext = createContext<TabMemory | null>(null);
const subscribeNone = () => () => {};
const ContextAdmissionContext = createContext<(() => boolean) | null>(null);

/** Native one-shot inference admission survives project DTO retirement; it is not a cached read. */
function ContextAdmissionOwner({ children }: { children: ReactNode }) {
  const consumed = useRef(false);
  const consume = useCallback(() => {
    if (consumed.current) return false;
    consumed.current = true;
    return true;
  }, []);
  return <ContextAdmissionContext.Provider value={consume}>{children}</ContextAdmissionContext.Provider>;
}

export function useAutomaticContextAdmission(): (() => boolean) | null {
  return useContext(ContextAdmissionContext);
}

const attachments = new WeakMap<TabMemory, number>();
/** One observed verified namespace, following the existing Home slot's synchronous retirement invariant. */
export function TabMemoryOwner({ authUserId, activeProjectId, children }: {
  authUserId: string; activeProjectId: string; children: ReactNode;
}) {
  const key = authUserId && activeProjectId ? JSON.stringify([authUserId, activeProjectId]) : null;
  const memory = useMemo(() => {
    if (typeof window === 'undefined') return null;
    for (const [owner, prior] of owners) {
      if (owner === key) continue;
      prior.retire(false); owners.delete(owner);
    }
    if (!key) return null;
    let memory = owners.get(key);
    if (!memory?.active) { memory = new TabMemory(key, authUserId); owners.set(key, memory); }
    return memory;
  }, [key, authUserId]);
  const active = useSyncExternalStore(memory?.subscribe ?? subscribeNone, () => memory?.active ?? false, () => Boolean(key));
  useLayoutEffect(() => {
    if (!memory || !key) return;
    // StrictMode cleanup must not retire the same immediately reattached owner.
    attachments.set(memory, (attachments.get(memory) ?? 0) + 1);
    return () => {
      attachments.set(memory, (attachments.get(memory) ?? 1) - 1);
      queueMicrotask(() => {
        if (owners.get(key) === memory && attachments.get(memory) === 0) { memory.retire(); owners.delete(key); }
      });
    };
  }, [memory, key]);
  // After observed auth end, discard owned local state too. Native reads/Retry remain available without reusable ownership.
  return <ContextAdmissionOwner key={authUserId}><TabMemoryContext.Provider value={active ? memory : null}>
    <Fragment key={active ? key : 'unverified'}>{children}</Fragment>
  </TabMemoryContext.Provider></ContextAdmissionOwner>;
}

export function useTabMemory(): TabMemory | null {
  const memory = useContext(TabMemoryContext);
  useSyncExternalStore(memory?.subscribe ?? subscribeNone, () => memory?.active ?? false, () => false);
  return memory;
}

export function useTabMemoryGeneration(memory: TabMemory | null, resource: string, params: readonly unknown[] = []): number {
  return useSyncExternalStore(memory?.subscribe ?? subscribeNone, () => memory?.generation(resource, params) ?? 0, () => 0);
}
