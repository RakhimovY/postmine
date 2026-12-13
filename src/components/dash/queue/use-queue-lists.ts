'use client';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import type { ComposerTab } from '@/lib/composer-drafts/contract';
import type { ComposerClient, ComposerCounts, ComposerEntry } from '../composer/composer-client';
import type { ComposerController } from '../composer/use-composer';
import { SHORT_MEMORY_MS, RetiredTabRead, useTabMemory, useTabMemoryGeneration } from '../tab-memory';

type QueuePage = { entries: ComposerEntry[]; loading: boolean; failed: boolean; complete: boolean };
type CompleteWalk = { page: QueuePage; counts: ComposerCounts };
type Stamp = { client: ComposerClient; getter: () => number; version: number };
const initialPage: QueuePage = { entries: [], loading: true, failed: false, complete: false };
const noAcknowledgements = () => 0;

/** Only complete, acknowledged-version walks are reusable; activity belongs to each consumer. */
export function useQueueLists(client: ComposerClient, tab: ComposerTab, composer: ComposerController | null, initialCounts: ComposerCounts | null = null, active = true) {
  const t = useTranslations('dashboard.queue');
  const memory = useTabMemory();
  const getter = composer?.getDataVersion ?? noAcknowledgements;
  const notification = composer?.dataVersion ?? 0;
  const currentVersion = getter();
  const memoryGeneration = useTabMemoryGeneration(memory, 'queue-lists', [tab, currentVersion]);
  const committed = useRef({ client, getter, tab, active });
  useLayoutEffect(() => { committed.current = { client, getter, tab, active }; }, [client, getter, tab, active]);
  useLayoutEffect(() => {
    memory?.synchronize('queue-lists', currentVersion);
    if (active) return memory?.demand('queue-lists', [tab, currentVersion]);
  }, [active, currentVersion, memory, tab]);
  const [cache, setCache] = useState<Partial<Record<ComposerTab, { stamp: Stamp; page: QueuePage }>>>({});
  const [countCache, setCountCache] = useState<{ stamp: Stamp; counts: ComposerCounts } | null>(() => (initialCounts ? { stamp: { client, getter, version: currentVersion }, counts: initialCounts } : null));
  const generation = useRef(0);
  const alive = useRef(true);
  const effectRead = useRef<{ client: ComposerClient; getter: () => number; notification: number; tab: ComposerTab; generation: number; promise: Promise<void> } | null>(null);
  const loadList = useCallback(async (target: ComposerTab, force = true) => {
    const source = committed.current;
    if (!source.active) return;
    const stamp: Stamp = { client, getter: source.getter, version: source.getter() };
    const token = ++generation.current;
    if (force) memory?.invalidate('queue-lists');
    const valid = () => alive.current && generation.current === token && memory?.active !== false
      && committed.current.client === stamp.client && committed.current.getter === stamp.getter
      && committed.current.tab === source.tab && stamp.getter() === stamp.version;
    setCache(current => {
      const saved = current[target];
      const valid = saved && saved.stamp.client === stamp.client && saved.stamp.getter === stamp.getter && saved.stamp.version === stamp.version;
      return valid ? current : { ...current, [target]: { stamp, page: initialPage } };
    });
    const params = [target, stamp.version];
    try {
      const walk = async (): Promise<CompleteWalk> => {
        const entries = new Map<string, ComposerEntry>();
        let cursor: string | null = null;
        do {
          if (stamp.getter() !== stamp.version || (memory ? !memory.demanded('queue-lists', params) : !committed.current.active || !valid())) throw new RetiredTabRead();
          const page = await client.list(target, cursor);
          if (stamp.getter() !== stamp.version || memory?.active === false) throw new RetiredTabRead();
          for (const entry of page.entries) entries.set(entry.id, entry);
          cursor = page.nextCursor;
          const next: QueuePage = { entries: [...entries.values()], loading: false, failed: false, complete: !cursor };
          if (valid()) setCache(current => ({ ...current, [target]: { stamp, page: next } }));
          if (!cursor) return { page: next, counts: page.counts };
        } while (cursor);
        throw new RetiredTabRead();
      };
      const next = memory ? await memory.read('queue-lists', params, SHORT_MEMORY_MS, walk) : await walk();
      if (!valid()) return;
      setCache(current => ({ ...current, [target]: { stamp, page: next.page } }));
      setCountCache({ stamp, counts: next.counts });
    } catch (error) {
      if (error instanceof RetiredTabRead || !valid()) return;
      // A same-version complete list survives a failed background refresh; canonical counts remain its envelope's.
      setCache(current => {
        const saved = current[target];
        return { ...current, [target]: { stamp, page: saved?.stamp.version === stamp.version && saved.page.complete
          ? { ...saved.page, failed: true } : { entries: [], loading: false, failed: true, complete: false } } };
      });
      setCountCache(current => current?.stamp.version === stamp.version ? current : null);
      notify({ type: 'error', title: t('loadFailed'), id: `queue-list-${target}` });
    }
  }, [client, t, memory]);
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!active) return;
    const pending = effectRead.current;
    if (pending?.client === client && pending.getter === getter && pending.notification === notification && pending.tab === tab && pending.generation === memoryGeneration) return;
    const read = { client, getter, notification, tab, generation: memoryGeneration, promise: loadList(tab, false) };
    effectRead.current = read;
    void read.promise.finally(() => { if (effectRead.current === read) effectRead.current = null; });
  }, [active, client, getter, notification, loadList, tab, memoryGeneration]);
  const pages = Object.fromEntries((['scheduled', 'drafts', 'sent', 'failed'] as const).map(key => {
    const saved = cache[key];
    const known = memory?.peek<CompleteWalk>('queue-lists', [key, currentVersion]);
    return [key, saved && saved.stamp.client === client && saved.stamp.getter === getter && saved.stamp.version === currentVersion ? saved.page : known?.page ?? initialPage];
  })) as Record<ComposerTab, QueuePage>;
  const known = memory?.peek<CompleteWalk>('queue-lists', [tab, currentVersion]);
  return { pages, counts: countCache && countCache.stamp.client === client && countCache.stamp.getter === getter && countCache.stamp.version === currentVersion ? countCache.counts : known?.counts ?? null, loadList };
}
