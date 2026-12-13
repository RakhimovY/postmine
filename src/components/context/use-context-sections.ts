'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { ContextResponse, ContextSections } from '@/lib/ai-context/types';
import type { InterestLabel } from '@/lib/context-interests/types';
import { dismissToast, notify } from '@/lib/toast';
/** The one load-failure toast of this section; its Retry action is the only recovery control. */
const LOAD_FAILED_TOAST = 'dashboard-context-load';
import { RetiredTabRead, TAB_MEMORY_MS, TabMemoryScopeError, useAutomaticContextAdmission, useTabMemory, useTabMemoryGeneration } from '@/components/dash/tab-memory';
 
const CONTEXT_ACTIVE_POLL_MS = 5_000;
const CONTEXT_ACTIVE_SLOW_POLL_MS = 10_000;
const CONTEXT_ACTIVE_FAST_WINDOW_MS = 60_000;
export interface ContextSectionsState {
  sections: ContextSections | null; failed: boolean; inferring: boolean; saving: boolean;
  toggleInterest: (label: InterestLabel) => Promise<void>;
  refresh: () => Promise<void>; retry: () => Promise<ContextSections | null>;
}

export function useContextSections(activeProjectId: string, mode: 'context' | 'feeds' | null): ContextSectionsState {
  const t = useTranslations('dashboard.context');
  const memory = useTabMemory();
  const generation = useTabMemoryGeneration(memory, 'context');
  const account = useTabMemoryGeneration(memory, 'connections-identity');
  const [entry, setEntry] = useState({ mode, serial: 0 });
  if (entry.mode !== mode) setEntry({ mode, serial: entry.serial + 1 });
  const readKey = `${activeProjectId}:${mode}:${entry.serial}:${account}`;
  const known = memory?.peek<ContextResponse>('context')?.sections ?? null;
  const [sections, setSections] = useState<ContextSections | null>(known);
  const [loadedKey, setLoadedKey] = useState<string | null>(known ? readKey : null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [inferring, setInferring] = useState(false);
  const [saving, setSaving] = useState(false);
  const epoch = useRef(0);
  const edits = useRef(0);
  const readEpisode = useRef(false);
  const busySave = useRef(false);
  const busyInference = useRef(false);
  const automaticIntentConsumed = useRef(false);
  const consumeAutomaticIntent = useAutomaticContextAdmission();
  const activeScope = useRef(activeProjectId);
  useLayoutEffect(() => {
    activeScope.current = activeProjectId;
    return () => { activeScope.current = ''; };
  }, [activeProjectId]);
  const current = useRef<ContextSections | null>(known);
   
  const activeSince = useRef<{ scope: string; at: number } | null>(null);
  const [tabVisible, setTabVisible] = useState(true);
  useEffect(() => {
    const onVisibility = () => setTabVisible(!document.hidden);
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const reloadFailed = useRef<() => void>(() => {});
  const raiseLoadFailed = useCallback(() => notify({ type: 'error', id: LOAD_FAILED_TOAST, title: t('loadError'), duration: Infinity,
    action: { label: t('retry'), onClick: () => { dismissToast(LOAD_FAILED_TOAST); readEpisode.current = false; reloadFailed.current(); } } }), [t]);
  const load = useCallback(async (version: number, editVersion = edits.current, reportFailure = true, force = true): Promise<ContextSections | null> => {
    try {
      const read = async () => {
        const response = await fetch(`/api/context?projectId=${encodeURIComponent(activeProjectId)}`, { cache: 'no-store' });
        if (response.status === 401 || response.status === 403) throw new TabMemoryScopeError(response.status);
        if (!response.ok) throw new Error('context_unavailable');
        const payload = await response.json() as ContextResponse;
        if (payload.scope?.projectId !== activeProjectId || !payload.scope.workspaceId) throw new TabMemoryScopeError('scope_mismatch');
        return payload;
      };
      const payload = memory ? await memory.read('context', [], TAB_MEMORY_MS, read, {
        force, settled: (value) => !['active', 'pending'].includes(value.sections.interests.selection?.status ?? 'ready'),
      }) : await read();
      const data = payload.sections;
      if (activeScope.current !== activeProjectId || epoch.current !== version || edits.current !== editVersion || busySave.current) return null;
      current.current = data;
      setSections(data); setFailedKey(null); readEpisode.current = false; dismissToast(LOAD_FAILED_TOAST);
      setLoadedKey(readKey);
      return data;
    } catch (error) {
      if (error instanceof TabMemoryScopeError) memory?.retire();
      if (error instanceof RetiredTabRead || memory?.active === false || activeScope.current !== activeProjectId || epoch.current !== version) return null;
      setFailedKey(readKey);
      if (!readEpisode.current) {
        readEpisode.current = true;
        if (reportFailure) raiseLoadFailed();
      }
      return null;
    }
  }, [t, activeProjectId, readKey, memory, raiseLoadFailed]);
  useEffect(() => { reloadFailed.current = () => { void load(epoch.current); }; }, [load]);
  // A dismissed or evicted failure toast comes back when the tab is shown again, so a failed page keeps its only recovery control.
  const hiddenSince = useRef(false);
  useEffect(() => {
    if (!tabVisible) { hiddenSince.current = true; return; }
    if (!hiddenSince.current) return;
    hiddenSince.current = false;
    if (readEpisode.current) raiseLoadFailed();
  }, [tabVisible, raiseLoadFailed]);
  // An in-flight write survives navigation; settlement reconciles the current surface only.
  const activeRead = useRef({ load, mode });
  useEffect(() => { activeRead.current = { load, mode }; }, [load, mode]);

  const infer = useCallback(async (refresh: boolean, version = epoch.current) => {
    if (busyInference.current) return;
    busyInference.current = true; setInferring(true);
    memory?.invalidateKey('context', [], true);
    let failureReported = false;
    try {
      const response = await fetch('/api/context/interests', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: activeProjectId, action: refresh ? 'refresh' : 'initialize' }),
      });
      if (response.status === 401 || response.status === 403) memory?.retire();
      if (!response.ok) throw new Error('interests_unavailable');
      memory?.invalidateKey('context', [], true);
      if (refresh && activeScope.current === activeProjectId && epoch.current === version) notify({ type: 'success', title: t('interestsRefreshed') });
    } catch {
      if (memory?.active !== false && activeScope.current === activeProjectId && epoch.current === version) {
        failureReported = true;
        notify({ type: 'error', title: t('interestsError') });
      }
    } finally {
      busyInference.current = false;
      setInferring(false);
      if (activeScope.current && activeRead.current.mode) await activeRead.current.load(epoch.current, edits.current, !failureReported);
    }
  }, [t, activeProjectId, memory]);

  useEffect(() => {
    const generation = epoch;
    const version = ++generation.current;
    if (!mode) return;
    void (async () => {
      const data = await load(version, edits.current, true, false);
      const selection = data?.interests.selection;
      if (data && mode === 'context' && selection && !selection.initialized && !automaticIntentConsumed.current) {
        // Consume admission before scheduling: project/mode/effect replay never replenishes it.
        automaticIntentConsumed.current = true;
        if (consumeAutomaticIntent && !consumeAutomaticIntent()) return;
        if (selection.status !== 'active' && selection.status !== 'unavailable') void infer(false, version);
      }
    })();
    return () => { generation.current++; };
  }, [activeProjectId, mode, load, infer, consumeAutomaticIntent]);
  const observedGeneration = useRef(generation);
  useEffect(() => {
    if (observedGeneration.current === generation) return;
    observedGeneration.current = generation;
    if (mode && !busySave.current && !busyInference.current) void load(epoch.current, edits.current, true, false);
  }, [generation, mode, load]);

  // Active selection leases expire in the reader; collecting needs a later open or Refresh.
   
  useEffect(() => {
    const scope = `${activeProjectId}:${mode}`;
    if (mode !== 'context' || loadedKey !== readKey || sections?.interests.selection?.status !== 'active') { activeSince.current = null; return; }
    if (!tabVisible) return;
    if (activeSince.current?.scope !== scope) activeSince.current = { scope, at: Date.now() };
    const fast = Date.now() - activeSince.current.at < CONTEXT_ACTIVE_FAST_WINDOW_MS;
    const version = epoch.current;
    const timer = setTimeout(() => void load(version), fast ? CONTEXT_ACTIVE_POLL_MS : CONTEXT_ACTIVE_SLOW_POLL_MS);
    return () => clearTimeout(timer);
  }, [sections, mode, load, loadedKey, readKey, activeProjectId, tabVisible]);

  const toggleInterest = useCallback(async (label: InterestLabel) => {
    const previous = loadedKey === readKey ? current.current : known;
    if (busySave.current || !mode || !previous?.interests.selection) return;
    const version = epoch.current;
    const editVersion = ++edits.current;
    busySave.current = true;
    memory?.invalidateKey('context', [], true);
    const selection = previous.interests.selection;
    const labels = selection.labels.includes(label) ? selection.labels.filter((value) => value !== label) : [...selection.labels, label];
    const next = { ...previous, interests: { ...previous.interests, selection: { ...selection, labels, source: 'manual' as const, initialized: true } } };
    current.current = next; setSections(next);
    setSaving(true);
    let failureReported = false;
    try {
      const response = await fetch('/api/context/interests', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: activeProjectId, action: 'save', labels }) });
      if (response.status === 401 || response.status === 403) memory?.retire();
      if (!response.ok || (await response.json()).result !== 'saved') throw new Error('interests_save_failed');
      memory?.invalidateKey('context', [], true);
    } catch {
      if (memory?.active !== false && activeScope.current === activeProjectId && epoch.current === version && edits.current === editVersion) {
        current.current = previous; setSections(previous);
        failureReported = true;
        notify({ type: 'error', title: t('interestsError') });
      }
    } finally {
      busySave.current = false;
      setSaving(false);
      if (activeScope.current && activeRead.current.mode) await activeRead.current.load(epoch.current, edits.current, !failureReported);
    }
  }, [t, activeProjectId, mode, loadedKey, readKey, known, memory]);

  return { sections: memory?.active === false || mode === null ? null : loadedKey === readKey ? sections : known, failed: memory?.active === false || failedKey === readKey, inferring, saving, toggleInterest,
    refresh: () => infer(true), retry: () => load(epoch.current) };
}
