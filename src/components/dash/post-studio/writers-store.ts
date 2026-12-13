

import { useSyncExternalStore } from 'react';
import type { StudioAuthorInput, StudioWriter, WriterInput } from '@/lib/post-studio/contract';
import type { WriterColorKey, WriterIconKey } from '@/components/ui/writer-icons';
import type { AboutKind, WriterAuthor, WriterSettings } from './post-studio-form-modal';

/** A writer in the form's terms (WriterSettings) plus its id, state and next run. */
export type Writer = WriterSettings & { id: string; active: boolean; deleted: boolean; nextRunAt: string | null };

/** A failed writer request; `code` is the server's error (e.g. no_main_product) or request_failed. */
export class WriterRequestError extends Error {
  constructor(readonly code: string) { super(code); }
}

type WriterState = { loaded: boolean; failed: boolean; zone: string | null; writers: Writer[] };
let state: WriterState = { loaded: false, failed: false, zone: null, writers: [] };
/** Bumped by clearWriters: a request that started before the clear never writes its answer. */
let generation = 0;
const listeners = new Set<() => void>();
const update = (next: Partial<WriterState>) => {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => state;

/** Every writer this session knows, deleted ones included (their posts keep the header). */
export function useWriterStore(): WriterState {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
export function useWriterOf(writerId: string | null): Writer | undefined {
  return useWriterStore().writers.find((writer) => writer.id === writerId);
}

export function toWriter(api: StudioWriter): Writer {
  return {
    id: api.id, active: api.active, deleted: api.deletedAt !== null, nextRunAt: api.nextRunAt,
    name: api.name, icon: api.icon as WriterIconKey, color: api.color as WriterColorKey,
    aboutKind: api.about as AboutKind, aboutValue: api.about === 'product' ? (api.productName ?? '') : (api.topic ?? ''),
    authors: api.authors ?? [],
    shape: api.shape, keywords: api.keywords.join(', '), postsPerRun: api.postsPerRun, schedule: api.schedule,
    weekday: api.weekday ?? 'mon', time: api.time, timezone: api.timeZone,
  };
}

/** The request body of a save: the form's settings plus the active flag. Keywords are split from the comma string. */
export function toInput(settings: WriterSettings, active: boolean): WriterInput {
  return {
    name: settings.name.trim(), icon: settings.icon, color: settings.color, about: settings.aboutKind,
    topic: settings.aboutKind === 'topic' ? settings.aboutValue.trim() : null, shape: settings.shape,
    keywords: settings.keywords.split(',').map((keyword) => keyword.trim()).filter(Boolean),
    // Only the author key goes out: the status is the run's, and the server keeps it for an author that stays.
    authors: settings.aboutKind === 'authors' ? settings.authors.map(({ userId, handle, name, avatar }): StudioAuthorInput => ({ userId, handle, name, avatar })) : undefined,
    postsPerRun: settings.postsPerRun, schedule: settings.schedule,
    weekday: settings.schedule === 'weekly' ? settings.weekday : null,
    time: settings.time, timeZone: settings.timezone, active,
  };
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new WriterRequestError(typeof error?.error === 'string' ? error.error : 'request_failed');
  }
  return response.status === 204 ? (null as T) : (await response.json()) as T;
}

/** The browser's zone: the hint the server resolves the Post Studio day from (queue > hint > stored). */
function browserZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export async function loadWriters(): Promise<void> {
  const hint = browserZone();
  const started = generation;
  try {
    const data = await send<{ timeZone: string; items: StudioWriter[] }>('GET',
      `/api/post-studio/writers${hint ? `?timeZoneHint=${encodeURIComponent(hint)}` : ''}`);
    if (started !== generation) return;
    const live = data.items.map(toWriter);
    const liveIds = new Set(live.map((writer) => writer.id));
    update({ loaded: true, failed: false, zone: data.timeZone,
      writers: [...live, ...state.writers.filter((writer) => writer.deleted && !liveIds.has(writer.id))] });
  } catch (error) {
    if (started !== generation) return;
    update({ loaded: true, failed: true });
    throw error;
  }
}

/** Forgets every writer and drops requests still in flight (another account signed in on this surface). */
export function clearWriters(): void {
  generation += 1;
  update({ loaded: false, failed: false, zone: null, writers: [] });
}

/** Creates (id null) or saves a writer; resolves with the saved writer. */
export async function saveWriter(id: string | null, input: WriterInput): Promise<Writer> {
  const started = generation;
  const data = await send<{ writer: StudioWriter }>(id ? 'PATCH' : 'POST',
    id ? `/api/post-studio/writers/${id}` : '/api/post-studio/writers', input);
  const writer = toWriter(data.writer);
  if (started === generation) {
    update({ writers: id ? state.writers.map((item) => (item.id === id ? writer : item)) : [...state.writers, writer] });
  }
  return writer;
}

 
export async function removeWriter(id: string): Promise<void> {
  const started = generation;
  const writer = state.writers.find((item) => item.id === id);
  if (!writer || writer.deleted) return;
  const replace = (next: Writer) => update({ writers: state.writers.map((item) => (item.id === id ? next : item)) });
  replace({ ...writer, deleted: true, active: false, nextRunAt: null });
  try {
    await send<null>('DELETE', `/api/post-studio/writers/${id}`);
  } catch (error) {
    if (started === generation) replace(writer);
    throw error;
  }
}

/** The keywords a profile or product writer starts from (server-chosen, at most five). */
export async function fetchKeywords(about: 'profile' | 'product'): Promise<string[]> {
  const data = await send<{ keywords: string[] }>('GET', `/api/post-studio/keywords?about=${about}`);
  return data.keywords;
}

/** The Context creators an Authors writer starts from (the picker's prefill on create). */
export async function fetchContextCreators(): Promise<WriterAuthor[]> {
  const data = await send<{ creators: StudioAuthorInput[] }>('GET', '/api/post-studio/context-creators');
  return data.creators;
}

 
export async function suggestKeywords(topic: string): Promise<string[]> {
  const data = await send<{ keywords: string[] }>('POST', '/api/post-studio/keywords/suggest', { topic });
  return data.keywords;
}
