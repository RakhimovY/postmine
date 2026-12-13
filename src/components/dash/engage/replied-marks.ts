'use client';

import { useCallback, useSyncExternalStore } from 'react';



export type RepliedSource = 'intent' | 'native';
export type RepliedMark = { postId: string; source: RepliedSource; at: number };
export type RepliedMarks = { marks: ReadonlyMap<string, RepliedMark>; held: ReadonlySet<string> };

export const REPLIED_MARK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STORAGE_KEY = 'pm.engage.replied-marks';

type Stored = { owner: string | null; projects: Record<string, RepliedMark[]> };

const EMPTY: RepliedMarks = { marks: new Map(), held: new Set() };
const listeners = new Set<() => void>();
const holds = new Map<string, Set<string>>();
let holdVersion = 0;
/** One stable snapshot per project until the stored payload, the holds or the earliest expiry change it. */
const snapshots = new Map<string, { raw: string | null; holdVersion: number; expiresAt: number; value: RepliedMarks }>();

function isMark(value: unknown): value is RepliedMark {
  if (!value || typeof value !== 'object') return false;
  const mark = value as Record<string, unknown>;
  return typeof mark.postId === 'string' && mark.postId !== '' && (mark.source === 'intent' || mark.source === 'native')
    && typeof mark.at === 'number' && Number.isFinite(mark.at);
}

function readRaw(): string | null {
  try { return window.localStorage.getItem(STORAGE_KEY); } catch { return null; }
}

/** A corrupt payload or entry is ignored (and dropped by the next write); an expired entry is never read. */
function parse(raw: string | null, now = Date.now()): Stored {
  const empty: Stored = { owner: null, projects: {} };
  if (!raw) return empty;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object') return empty;
    const { owner, projects } = value as { owner?: unknown; projects?: unknown };
    const result: Stored = { owner: typeof owner === 'string' ? owner : null, projects: {} };
    if (!projects || typeof projects !== 'object') return result;
    for (const [projectId, entries] of Object.entries(projects as Record<string, unknown>)) {
      if (!Array.isArray(entries)) continue;
      const live = entries.filter((entry): entry is RepliedMark => isMark(entry) && now - entry.at < REPLIED_MARK_TTL_MS && entry.at <= now + REPLIED_MARK_TTL_MS);
      if (live.length) result.projects[projectId] = live;
    }
    return result;
  } catch {
    return empty;
  }
}

function emit() { for (const listener of listeners) listener(); }

/** Storage unavailable (privacy mode, quota) degrades to no mark, never to an error. */
function write(update: (stored: Stored) => Stored | null) {
  const current = parse(readRaw());
  const next = update(current);
  if (!next) return;
  try {
    const projects = Object.fromEntries(Object.entries(next.projects).filter(([, entries]) => entries.length > 0));
    if (next.owner === null && Object.keys(projects).length === 0) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ owner: next.owner, projects }));
  } catch {
    return;
  }
  emit();
}

export function markReplied(projectId: string, postId: string, source: RepliedSource): void {
  if (!projectId || !postId) return;
  write((stored) => ({ ...stored, projects: { ...stored.projects,
    [projectId]: [...(stored.projects[projectId] ?? []).filter((entry) => entry.postId !== postId), { postId, source, at: Date.now() }] } }));
}

export function unmarkReplied(projectId: string, postId: string): void {
  forgetReplied(projectId, [postId]);
}

/** The server reports these posts replied: their marks are redundant and dropped. No write when none is marked. */
export function forgetReplied(projectId: string, postIds: Iterable<string>): void {
  if (!projectId) return;
  const ids = new Set(postIds);
  if (!ids.size) return;
  write((stored) => {
    const entries = stored.projects[projectId] ?? [];
    const kept = entries.filter((entry) => !ids.has(entry.postId));
    return kept.length === entries.length ? null : { ...stored, projects: { ...stored.projects, [projectId]: kept } };
  });
}

/** The verified dashboard user: marks written under another user are cleared (account switch). */
export function setRepliedMarksOwner(owner: string): void {
  write((stored) => stored.owner === owner ? null : { owner, projects: stored.owner === null ? stored.projects : {} });
}

/** Sign-out: every mark of this browser is removed. */
export function clearRepliedMarks(): void {
  try { window.localStorage.removeItem(STORAGE_KEY); } catch { /* nothing was persisted */ }
  emit();
}

export function holdRemoval(projectId: string, postId: string): void {
  if (!projectId || !postId) return;
  const set = holds.get(projectId) ?? new Set<string>();
  if (set.has(postId)) return;
  set.add(postId);
  holds.set(projectId, set);
  holdVersion += 1;
  emit();
}

export function releaseRemoval(projectId: string, postId: string): void {
  const set = holds.get(projectId);
  if (!set?.delete(postId)) return;
  if (!set.size) holds.delete(projectId);
  holdVersion += 1;
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readRepliedMarks(projectId: string | null | undefined): RepliedMarks {
  if (!projectId || typeof window === 'undefined') return EMPTY;
  const raw = readRaw();
  const now = Date.now();
  const cached = snapshots.get(projectId);
  if (cached && cached.raw === raw && cached.holdVersion === holdVersion && now < cached.expiresAt) return cached.value;
  const entries = parse(raw, now).projects[projectId] ?? [];
  const value: RepliedMarks = { marks: new Map(entries.map((entry) => [entry.postId, entry])), held: new Set(holds.get(projectId) ?? []) };
  snapshots.set(projectId, { raw, holdVersion, expiresAt: Math.min(Infinity, ...entries.map((entry) => entry.at + REPLIED_MARK_TTL_MS)), value });
  return value;
}

const serverSnapshot = () => EMPTY;

/** The marks and removal holds of one project; a null project (no reply surface) reads none. */
export function useRepliedMarks(projectId: string | null | undefined): RepliedMarks {
  const read = useCallback(() => readRepliedMarks(projectId), [projectId]);
  return useSyncExternalStore(subscribe, read, serverSnapshot);
}
