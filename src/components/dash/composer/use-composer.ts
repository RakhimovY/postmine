'use client';
import { X_POST_LIMIT } from './composer-model';




import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { formatInTimeZone } from 'date-fns-tz';
import { isSelfHostOriginPair } from '@/lib/csp';
import { notify } from '@/lib/toast';
import { useConnections } from '@/components/connections/use-connections';
import { missionsStore } from '../home/missions/missions-store';
import { useTabMemory } from '../tab-memory';
import type { AiDetectionReason, AiDetectionResult } from '@/lib/ai-detection/contract';
import type { ComposerRemixSource } from './remix-source';
import { AiDetectionRequestError } from './ai-detection-client';
import {
  ComposerRequestError,
  type ComposerClient,
  type ComposerCounts,
  type ComposerEntry,
  type ComposerListTab,
  type ComposerPart,
  type ComposerPoll,
  type ComposerScheduleTarget,
  type ComposerThreadOptions,
  type PublishPreview,
  type ComposerDstCandidate,
} from './composer-client';
import {
  draftCanSubmit, draftFromEntry, draftHasContent, draftIsReadOnly, emptyDraft, entryFieldsOf, newPart, overLimitParts, pollIsValid, rebaseLocalEdit,
  formatComposerScheduledAt,
  type ComposerDraft, type EntryFields,
} from './composer-model';

export type ComposerTab = 'compose' | ComposerListTab;
export type SaveState = 'idle' | 'saving' | 'saved' | 'error';
export type ListState = { status: 'idle' | 'loading' | 'ready' | 'error'; entries: ComposerEntry[]; nextCursor: string | null };
export type ScheduleOutcome = { kind: 'done' } | { kind: 'dst'; error: 'dst_ambiguous' | 'dst_gap'; candidates: ComposerDstCandidate[] } | { kind: 'failed' };
export type PublishOutcome = { kind: 'sent'; entry: ComposerEntry } | { kind: 'failed'; message: string; acknowledged?: true };


export type AiDetector = (input: { draftId: string; partId: string; text: string }) => Promise<AiDetectionResult>;
/** Per-part detection state; `stale` = a result whose part text changed since (no auto re-run). */
export type AiDetectionState =
  | { status: 'idle' | 'running' | 'too_short' }
  | { status: 'done' | 'stale'; score: number; label: string; reasons: AiDetectionReason[] }
  | { status: 'error'; message: string };
type StoredDetection =
  | { status: 'running'; text: string }
  | { status: 'too_short'; text: string }
  | { status: 'done'; text: string; score: number; label: string; reasons: AiDetectionReason[] }
  | { status: 'error'; text: string; message: string };

export const AUTOSAVE_DELAY_MS = 700;
const TYPING_COALESCE_MS = 500;
const SESSION_KEY = 'pm.composer.session';
const SAVE_ERROR_TOAST = 'composer-autosave';
const CONFLICT_TOAST = 'composer-conflict';
const POLL_UNSAVED_TOAST = 'composer-poll-unsaved';
const LIST_TABS: readonly ComposerListTab[] = ['drafts', 'scheduled', 'sent'];

type History = { stack: ComposerPart[][]; index: number; lastTextEdit: { partId: string; at: number } | null };
type SlotPreset = { at: string; scope: string | null; account?: string | null };
type StudioDraft = { postId: string; ownerId?: string; onCreated(): Promise<void> };
type ComposerOpen = { parts?: ComposerPart[]; homeDraftRefId?: string; slotAt?: string; remix?: ComposerRemixSource; studioDraft?: StudioDraft };

const emptyList = (): ListState => ({ status: 'idle', entries: [], nextCursor: null });

// The owner-keyed panel may mount Home later. Its scope is JSON.stringify([userId, projectId]).
function studioHydrating(before: string | null, after: string | null, ownerId?: string): boolean {
  return before === null && !!ownerId && !!after && after.startsWith(`[${JSON.stringify(ownerId)},`);
}

function readSession(): { open: boolean; entryId: string | null; preset?: SlotPreset } {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(SESSION_KEY) ?? 'null');
    if (parsed && typeof parsed === 'object') {
      const value = parsed as { open?: unknown; entryId?: unknown; preset?: SlotPreset & { entryId: string } };
      const entryId = typeof value.entryId === 'string' ? value.entryId : null;
      const preset = value.preset;
      return {
        open: value.open === true, entryId,
        preset: entryId && preset?.entryId === entryId && typeof preset.at === 'string' && Date.parse(preset.at) > Date.now()
          ? { at: preset.at, scope: preset.scope, account: preset.account } : undefined,
      };
    }
  } catch {
    // Storage unavailable or malformed: a closed composer is the safe default.
  }
  return { open: false, entryId: null };
}

/** Which list an entry belongs to, by its server status. */
const listOf = (entry: Pick<ComposerEntry, 'status'>): keyof ComposerCounts =>
  entry.status === 'failed' ? 'failed' : entry.status === 'sent' ? 'sent' : entry.status === 'scheduled' || entry.status === 'publishing' ? 'scheduled' : 'drafts';

function sortList(tab: ComposerListTab, entries: ComposerEntry[]): ComposerEntry[] {
  const key = (entry: ComposerEntry) => (tab === 'scheduled' ? entry.scheduledAt : tab === 'sent' ? entry.sentAt : entry.updatedAt) ?? '';
  return [...entries].sort((a, b) => (tab === 'scheduled' ? key(a).localeCompare(key(b)) : key(b).localeCompare(key(a))));
}

/** Compare ordered text without turning empty-part insertion into Home save intent. */
function partsTextChanged(before: ComposerPart[], after: ComposerPart[]): boolean {
  let left = 0;
  let right = 0;
  for (;;) {
    while (left < before.length && before[left].text === '') left += 1;
    while (right < after.length && after[right].text === '') right += 1;
    if (left === before.length || right === after.length) return left !== before.length || right !== after.length;
    if (before[left].text !== after[right].text) return true;
    left += 1;
    right += 1;
  }
}

 
function announcedRefusal(error: unknown): boolean {
  return error instanceof ComposerRequestError && error.acknowledged;
}

export function useComposer({ client, detector, displayTimeZone, charLimit = X_POST_LIMIT }: { client: ComposerClient; detector: AiDetector; displayTimeZone: string; charLimit?: number }): ComposerController {
  const t = useTranslations('dashboard.composer');
  const draftErrors = useTranslations('dashboard.home.errors');
  const memory = useTabMemory();
  const [open, setOpenState] = useState(false);
  /** The composer has been opened at least once in this session (the reopen button and the shell's create fab depend on it). */
  const [everOpened, setEverOpened] = useState(false);
  /** The real open state, read by every session write: a background save never flips the stored value. */
  const openRef = useRef(false);
  const [tab, setTab] = useState<ComposerTab>('compose');
  const [draft, setDraftState] = useState<ComposerDraft>(() => emptyDraft());
  const draftRef = useRef(draft);
  const [history, setHistory] = useState<History>(() => ({ stack: [draft.parts], index: 0, lastTextEdit: null }));
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [lists, setLists] = useState<Record<ComposerListTab, ListState>>({ drafts: emptyList(), scheduled: emptyList(), sent: emptyList() });
  const [counts, setCounts] = useState<ComposerCounts | null>(null);
  // One authority: reads fence against the ref before React delivers its notification.
  const acknowledgedData = useRef(0);
  const [dataVersion, setDataVersion] = useState(0);
  const getDataVersion = useCallback(() => acknowledgedData.current, []);
  const acknowledgeData = useCallback((notify = true) => {
    acknowledgedData.current += 1;
    memory?.invalidate('queue-lists');
    if (notify) setDataVersion(acknowledgedData.current);
  }, [memory]);
  const [nextSlotState, setNextSlotState] = useState<{
    zone: string; request: number; slot: { at: string; label: string } | null; failed: boolean;
  } | null>(null);
  const [slotZone, setSlotZone] = useState(displayTimeZone);
  if (slotZone !== displayTimeZone) {
    setSlotZone(displayTimeZone);
    setNextSlotState(null);
  }
  const committedZone = useRef(displayTimeZone);
  const nextSlotRequest = useRef(0);
  useLayoutEffect(() => {
    if (committedZone.current === displayTimeZone) return;
    committedZone.current = displayTimeZone;
    nextSlotRequest.current += 1;
  }, [displayTimeZone]);
  const currentSlot = nextSlotState?.zone === displayTimeZone ? nextSlotState : null;
   
  const [presetSlot, setPresetSlot] = useState<string | null>(null);
  const presetRef = useRef<SlotPreset | null>(null);
  const [remixSource, setRemixSource] = useState<ComposerRemixSource | null>(null);
  const nextSlot = useMemo(() => presetSlot ? { at: presetSlot, label: formatComposerScheduledAt(presetSlot, displayTimeZone, 'en', 'slot') } : currentSlot?.slot ?? null,
    [presetSlot, displayTimeZone, currentSlot]);
  const nextSlotFailed = presetSlot ? false : currentSlot?.failed ?? false;
  const [busy, setBusy] = useState<null | 'schedule' | 'newDraft' | 'publish' | 'update'>(null);
  const [aiDetections, setAiDetections] = useState<Record<string, StoredDetection>>({});
  /**
   * F2: a poll still being filled in (blank or too-short choices). It stays here, out of the
   * persisted parts, so text autosaves keep succeeding; it is committed to the part once valid.
   */
  const [pendingPolls, setPendingPollsState] = useState<Record<string, ComposerPoll>>({});
  const pendingPollsRef = useRef(pendingPolls);
  const setPendingPolls = useCallback((next: Record<string, ComposerPoll>) => {
    pendingPollsRef.current = next;
    setPendingPollsState(next);
  }, []);

  const dirtyRef = useRef(false);
  const editSeqRef = useRef(0);
  // A Home seed is an editor session, not an autosave request. Its origin is never persisted in
  // sessionStorage or sent on PATCH. Scope changes drop provenance without discarding user text.
  const homeScopeRef = useRef<string | null>(memory?.owner ?? null);
  const homeOriginRef = useRef<{ draftRefId: string | null; scope: string | null; intent: boolean } | null>(null);
  const homeAccountRef = useRef<string | null | undefined>(undefined);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const studioDraftRef = useRef<(StudioDraft & { completion?: Promise<void> }) | null>(null);
  const blockedStudioSeq = useRef<number | 'explicit' | null>(null);

  const writeSession = useCallback(() => {
    const { entryId } = draftRef.current;
    const preset = entryId && presetRef.current ? { ...presetRef.current, entryId } : undefined;
    try {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ open: openRef.current, entryId, preset }));
    } catch {
      // Storage unavailable: the in-memory state still works for this page.
    }
  }, []);

  // A card may open another draft and use the same controller before React renders again.
  const getPresetSlot = useCallback(() => {
    const preset = presetRef.current;
    return preset && preset.account === homeAccountRef.current ? preset.at : null;
  }, []);

  // Keep a restored selection hidden while its connected account is still being resolved.
  const applyPreset = useCallback((preset: SlotPreset | null) => {
    const { status, scheduledAt } = draftRef.current;
    const account = homeAccountRef.current;
    if (preset && (status !== 'draft' || scheduledAt || preset.scope !== homeScopeRef.current
      || (account !== undefined && preset.account !== undefined && preset.account !== account))) preset = null;
    if (preset && account !== undefined) preset = { ...preset, account };
    presetRef.current = preset;
    setPresetSlot(getPresetSlot());
  }, [getPresetSlot]);

  const detachStudioDraft = useCallback(() => {
    if (!studioDraftRef.current) return;
    studioDraftRef.current = null;
    blockedStudioSeq.current = editSeqRef.current;
    clearTimeout(saveTimer.current ?? undefined);
    dirtyRef.current = false;
    setSaveState('idle');
  }, []);
  useLayoutEffect(() => detachStudioDraft, [detachStudioDraft]);

  const setHomeScope = useCallback((scope: string | null, xAccountId?: string | null) => {
    const scopeChanged = homeScopeRef.current !== scope;
    const accountChanged = xAccountId !== undefined && homeAccountRef.current !== undefined && homeAccountRef.current !== xAccountId;
    if (accountChanged || (scopeChanged && !studioHydrating(homeScopeRef.current, scope, studioDraftRef.current?.ownerId))) {
      detachStudioDraft();
    }
    homeScopeRef.current = scope;
    if (scopeChanged) homeAccountRef.current = undefined;
    if (xAccountId !== undefined) homeAccountRef.current = xAccountId;
    if (homeOriginRef.current && (scopeChanged || accountChanged)) homeOriginRef.current.draftRefId = null;
    if (presetRef.current) {
      applyPreset(presetRef.current);
      writeSession();
    }
  }, [applyPreset, detachStudioDraft, writeSession]);
  // Queue also owns a connections read. Observe that projection without starting a request.
  const { connections, hasValue } = useConnections(undefined, false);
  const connectedAccount = connections.x ? connections.x.xConnection?.externalUserId : null;
  useLayoutEffect(() => {
    if (memory && hasValue) setHomeScope(memory.owner, connectedAccount);
  }, [connectedAccount, hasValue, memory, setHomeScope]);
  

  const writeQueue = useRef<Promise<unknown>>(Promise.resolve());
  const saveFailingRef = useRef(false);
  /** What the last acknowledged write did: a created row, or an update of the open draft. Read by New post's toast. */
  const writeKindRef = useRef<'created' | 'updated' | null>(null);
  /** The editable fields the server last confirmed: the base a local edit is rebased from. */
  const baseRef = useRef<EntryFields | null>(null);
  /** A photo write moved the server past `baseRef` (S1 F2); the next save re-reads first. */
  const serverAheadRef = useRef(false);
  /** Entries confirmed deleted: a late write completion for one of them is ignored (F3). */
  const deletedIdsRef = useRef(new Set<string>());
  /** Bumped by every confirmed Delete; a list read that spans one is read again (F3 round 2). */
  const deleteGenerationRef = useRef(0);
  const listRequest = useRef<Record<ComposerListTab, number>>({ drafts: 0, scheduled: 0, sent: 0 });
  const listsRef = useRef(lists);
  useLayoutEffect(() => { listsRef.current = lists; }, [lists]);
  const sessionRestored = useRef(false);

  const commitDraft = useCallback((next: ComposerDraft) => {
    draftRef.current = next;
    setDraftState(next);
    if (presetRef.current && (next.status !== 'draft' || next.scheduledAt)) applyPreset(null);
  }, [applyPreset]);

  /** Replaces the editor content wholesale (load, clear): a fresh history, nothing pending. */
  const resetDraft = useCallback((next: ComposerDraft, preset: SlotPreset | null = null) => {
    clearTimeout(saveTimer.current ?? undefined);
    dirtyRef.current = false;
    homeOriginRef.current = null;
    studioDraftRef.current = null;
    blockedStudioSeq.current = null;
    editSeqRef.current += 1;
    baseRef.current = next.entryId ? entryFieldsOf(next) : null;
    serverAheadRef.current = false;
    commitDraft(next);
    applyPreset(preset);
    setHistory({ stack: [next.parts], index: 0, lastTextEdit: null });
    setSaveState(next.entryId ? 'saved' : 'idle');
    setAiDetections({});
    setPendingPolls({});
    writeSession();
  }, [applyPreset, commitDraft, setPendingPolls, writeSession]);

  /* ---------- lists ---------- */

  const upsertListEntry = useCallback((entry: ComposerEntry) => {
    if (deletedIdsRef.current.has(entry.id)) return;
    setLists((current) => {
      const target = listOf(entry);
      const next = { ...current };
      for (const tabKey of LIST_TABS) {
        const without = current[tabKey].entries.filter((item) => item.id !== entry.id);
        next[tabKey] = { ...current[tabKey], entries: tabKey === target ? sortList(tabKey, [entry, ...without]) : without };
      }
      return next;
    });
  }, []);

  const removeListEntry = useCallback((id: string) => {
    setLists((current) => {
      const next = { ...current };
      for (const tabKey of LIST_TABS) next[tabKey] = { ...current[tabKey], entries: current[tabKey].entries.filter((item) => item.id !== id) };
      return next;
    });
  }, []);

  const moveCount = useCallback((from: keyof ComposerCounts | null, to: keyof ComposerCounts | null) => {
    if (from === to) return;
    setCounts((current) => {
      if (!current) return current;
      const next = { ...current };
      if (from) next[from] = Math.max(0, next[from] - 1);
      if (to) next[to] += 1;
      return next;
    });
  }, []);

  const loadList = useCallback(async (tabKey: ComposerListTab, append = false) => {
    const request = ++listRequest.current[tabKey];
    const cursor = append ? listsRef.current[tabKey].nextCursor : null;
    setLists((current) => ({ ...current, [tabKey]: { ...current[tabKey], status: append ? current[tabKey].status : current[tabKey].status === 'ready' && current[tabKey].entries.length > 0 ? 'ready' : 'loading' } }));
    try {
      /*
       * F3 round 2: a page read that was on the wire while a Delete was confirmed may still hold the
       * deleted entry and its count, so it is discarded and read again; a stale page never restores
       * what the user already deleted.
       */
      let page;
      for (;;) {
        const deletesAtSend = deleteGenerationRef.current;
        page = await client.list(tabKey, cursor);
        if (request !== listRequest.current[tabKey]) return;
        if (deleteGenerationRef.current === deletesAtSend) break;
      }
      setCounts(page.counts);
      setLists((current) => ({
        ...current,
        [tabKey]: { status: 'ready', entries: append ? [...current[tabKey].entries, ...page.entries] : page.entries, nextCursor: page.nextCursor },
      }));
    } catch (error) {
      if (request !== listRequest.current[tabKey]) return;
      setLists((current) => ({ ...current, [tabKey]: { ...current[tabKey], status: current[tabKey].status === 'ready' ? 'ready' : 'error' } }));
      if (!announcedRefusal(error)) notify({ type: 'error', title: t('toast.listFailed'), id: `composer-list-${tabKey}` });
    }
  }, [client, t]);

  const refreshNextSlot = useCallback(async () => {
    const zone = committedZone.current;
    const request = ++nextSlotRequest.current;
    setNextSlotState({ zone, request, slot: null, failed: false });
    try {
      const slot = await client.nextSlot(zone);
      if (request !== nextSlotRequest.current || zone !== committedZone.current) return;
      setNextSlotState({ zone, request, slot, failed: false });
    } catch {
      if (request !== nextSlotRequest.current || zone !== committedZone.current) return;
      setNextSlotState({ zone, request, slot: null, failed: true });
    }
  }, [client]);

  /* ---------- persistence ---------- */

  // A replay can return the other tab's part IDs. Match the sent order once, then carry those
  // IDs through any local moves, edits and undo snapshots without replacing newer content.
  const completeStudioDraft = useCallback((studio: StudioDraft, sent: ComposerPart[], saved: ComposerPart[]) => {
    if (sent.some((part, index) => part.id !== saved[index].id)) {
      const ids = new Map(sent.map((part, index) => [part.id, saved[index].id]));
      const remap = (parts: ComposerPart[]) => parts.map((part) => ({ ...part, id: ids.get(part.id) ?? part.id }));
      commitDraft({ ...draftRef.current, parts: remap(draftRef.current.parts) });
      setHistory((previous) => ({ ...previous, stack: previous.stack.map(remap), lastTextEdit: null }));
      setPendingPolls(Object.fromEntries(Object.entries(pendingPollsRef.current).map(([id, poll]) => [ids.get(id) ?? id, poll])));
    }
    // First save and replay have the same response. Only the server knows the new count.
    void loadList('drafts');
    return studio.onCreated();
  }, [commitDraft, loadList, setPendingPolls]);

  const applySavedEntry = useCallback((entry: ComposerEntry, seqAtSend: number) => {
    if (deletedIdsRef.current.has(entry.id)) return;
    const current = draftRef.current;
    const unchanged = editSeqRef.current === seqAtSend;
    baseRef.current = entryFieldsOf(entry);
    commitDraft({
      ...current,
      entryId: entry.id,
      revision: Math.max(current.revision, entry.revision),
      status: entry.status,
      scheduledAt: entry.scheduledAt,
      permalink: entry.permalink,
      error: entry.error,
    });
    if (unchanged) dirtyRef.current = false;
    writeSession();
  }, [commitDraft, writeSession]);

  /** The queue itself: every write of the open entry, one at a time, in call order. */
  const serialWrite = useCallback(<T,>(write: () => Promise<T>): Promise<T> => {
    const next = writeQueue.current.then(write, write);
    writeQueue.current = next.catch(() => undefined);
    return next;
  }, []);

  

  const adoptEntryRevision = useCallback((entryRevision: number) => {
    const current = draftRef.current;
    if (!current.entryId || entryRevision <= current.revision) return;
    acknowledgeData();
    serverAheadRef.current = true;
    commitDraft({ ...current, revision: entryRevision });
  }, [acknowledgeData, commitDraft]);

  

  const runEntryMutation = useCallback(<T,>(fn: (revision: number) => Promise<{ entryRevision: number; value: T }>): Promise<T> => (
    serialWrite(async () => {
      const { entryRevision, value } = await fn(draftRef.current.revision);
      adoptEntryRevision(entryRevision);
      return value;
    })
  ), [adoptEntryRevision, serialWrite]);

  /** Loads the server entry over the editor after a conflict the rebase could not join. */
  /**
   * Loads the server entry over the editor after a conflict the rebase must not join (F1). The
   * local text is never lost: the conflict toast stays until dismissed and copies it on demand.
   */
  const reloadStale = useCallback((entry: ComposerEntry) => {
    const mine = draftRef.current.parts.map((part) => part.text).filter((text) => text.trim() !== '').join('\n\n');
    resetDraft(draftFromEntry(entry));
    upsertListEntry(entry);
    notify({
      type: 'warning',
      id: CONFLICT_TOAST,
      title: t('toast.staleLoaded'),
      ...(mine ? {
        description: t('toast.conflictDescription'),
        duration: Infinity,
        action: {
          label: t('toast.copyMine'),
          onClick: () => {
            void navigator.clipboard.writeText(mine).then(
              () => notify({ type: 'success', title: t('toast.mineCopied') }),
              () => notify({ type: 'error', title: t('toast.mineCopyFailed') }),
            );
          },
        },
      } : {}),
    });
    saveFailingRef.current = false;
  }, [resetDraft, t, upsertListEntry]);

  /**
   * Replays the latest local edit onto `server` (newer than our base) and commits it to the editor.
   * Returns the fields to PATCH at `server.revision`, or null when the edit cannot be joined.
   */
  const rebaseOnto = useCallback((server: ComposerEntry): EntryFields | null => {
    const local = draftRef.current;
    const rebased = baseRef.current ? rebaseLocalEdit(baseRef.current, entryFieldsOf(local), entryFieldsOf(server)) : null;
    if (!rebased) return null;
    baseRef.current = entryFieldsOf(server);
    serverAheadRef.current = false;
    commitDraft({ ...local, ...rebased, revision: server.revision, status: server.status });
    return rebased;
  }, [commitDraft]);

  /**
   * Sends the pending edit. Runs INSIDE the queue (callers go through `flushSave` or a queued action).
   * Resolves with the saved draft, or null when nothing could be saved.
   * `forceCreate` creates the draft even while it is empty (media-first posts need an owner id).
   */
  const saveNow = useCallback(async ({ forceCreate = false }: { forceCreate?: boolean } = {}): Promise<ComposerDraft | null> => {
    const current = draftRef.current;
    // A failed publication is frozen: nothing it holds is ever PATCHed.
    if (draftIsReadOnly(current)) {
      dirtyRef.current = false;
      return current;
    }
    if (!current.entryId && homeOriginRef.current && !homeOriginRef.current.intent) return null;
    // A queued debounce or pagehide cannot tell whether the server stored a lost CREATE.
    if (!current.entryId && (blockedStudioSeq.current === editSeqRef.current || blockedStudioSeq.current === 'explicit')) {
      if (!studioDraftRef.current) dirtyRef.current = false;
      return null;
    }
    if (forceCreate && !current.entryId) dirtyRef.current = true;
    if (!dirtyRef.current) return current.entryId ? current : null;
    if (!current.entryId && !forceCreate && !draftHasContent(current)) {
      dirtyRef.current = false;
      return null;
    }
    const seq = editSeqRef.current;
    const studio = studioDraftRef.current;
    setSaveState('saving');
    try {
      if (!current.entryId) {
        const origin = homeOriginRef.current;
        const created = await client.create({
          ...entryFieldsOf(current),
          ...(studio ? { studioPostId: studio.postId }
            : origin?.draftRefId && origin.scope === homeScopeRef.current ? { homeDraftRefId: origin.draftRefId } : {}),
        });
        if (studio && studioDraftRef.current !== studio) return null;
        if (studio && (!created.id || created.status !== 'draft' || created.revision !== 1
          || created.parts?.length !== current.parts.length)) throw new Error('draft_not_persisted');
        missionsStore.refreshAfter('create_post');
        // A failed/lost response retains the exact origin. Only an acknowledged CREATE consumes it.
        if (homeOriginRef.current === origin) homeOriginRef.current = null;
        acknowledgeData();
        applySavedEntry(created, seq);
        upsertListEntry(created);
        writeKindRef.current = 'created';
        if (studio) {
          studioDraftRef.current = null;
          studio.completion = completeStudioDraft(studio, current.parts, created.parts);
        } else moveCount(null, 'drafts');
      } else {
        const id = current.entryId;
        let fields = entryFieldsOf(current);
        let revision = current.revision;
        // A photo write changed the server under us: rebase onto what it holds now, not onto a guess.
        if (serverAheadRef.current) {
          const server = await client.get(id);
          if (!server) {
            notify({ type: 'error', title: t('toast.entryNotFound') });
            dirtyRef.current = false;
            setSaveState('error');
            return null;
          }
          const rebased = rebaseOnto(server);
          if (!rebased) {
            reloadStale(server);
            return null;
          }
          fields = rebased;
          revision = server.revision;
        }
        let outcome = await client.patch(id, revision, fields);
        // A 409: rebase the latest local edit onto the returned entry and retry it once.
        if (outcome.kind === 'stale') {
          const rebased = rebaseOnto(outcome.entry);
          if (rebased) outcome = await client.patch(id, outcome.entry.revision, rebased);
        }
        if (outcome.kind === 'stale') {
          reloadStale(outcome.entry);
          return null;
        }
        if (outcome.kind === 'not_editable') {
          dirtyRef.current = false;
          setSaveState('error');
          notify({ type: 'error', title: t('toast.notEditable') });
          return null;
        }
        acknowledgeData();
        applySavedEntry(outcome.entry, seq);
        upsertListEntry(outcome.entry);
        writeKindRef.current = 'updated';
      }
      saveFailingRef.current = false;
      setSaveState(dirtyRef.current ? 'saving' : 'saved');
      return draftRef.current;
    } catch (error) {
      if (studio && studioDraftRef.current !== studio) return null;
      setSaveState('error');
      if (studio && !(error instanceof ComposerRequestError && error.status === 400)) {
        // Only validation proves this edit was refused before saving. An uncertain or conflicting
        // CREATE waits for explicit retry, with the same card and no revision adopted for PATCH.
        blockedStudioSeq.current = 'explicit';
        const conflict = error instanceof ComposerRequestError && error.code === 'stale_revision';
        if (!announcedRefusal(error)) notify({ type: 'error', title: draftErrors(conflict ? 'conflict' : 'draft'), id: SAVE_ERROR_TOAST });
        return null;
      }
      if (studio) blockedStudioSeq.current = seq;
      // One toast per continuous failure episode; the indicator keeps showing the retry state.
      if (!saveFailingRef.current && !announcedRefusal(error)) notify({ type: 'error', title: t('toast.saveFailed'), id: SAVE_ERROR_TOAST });
      saveFailingRef.current = true;
      return null;
    }
  }, [acknowledgeData, applySavedEntry, client, completeStudioDraft, draftErrors, moveCount, rebaseOnto, reloadStale, t, upsertListEntry]);

  /** Sends the pending edit through the queue now. */
  const flushSave = useCallback((options: { forceCreate?: boolean } = {}): Promise<ComposerDraft | null> => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    // The save already committed the revision it produced, so adopting it again is a no-op.
    return runEntryMutation(async () => {
      const value = await saveNow(options);
      return { entryRevision: draftRef.current.revision, value };
    });
  }, [runEntryMutation, saveNow]);

  /**
   * Inside the queue: saves whatever the editor holds (creating the draft if needed) until nothing
   * is pending, so a schedule/publish that follows acts on exactly the saved content.
   */
  const saveForAction = useCallback(async (): Promise<ComposerDraft | null> => {
    if (homeOriginRef.current) homeOriginRef.current.intent = true;
    if (!draftRef.current.entryId) dirtyRef.current = true;
    let saved = await saveNow();
    if (saved?.entryId && dirtyRef.current) saved = await saveNow();
    return saved?.entryId ? saved : null;
  }, [saveNow]);

  const ensureInFlight = useRef<Promise<{ draftId: string; partIds: string[] }> | null>(null);
  

  const ensurePersistedDraft = useCallback(({ userAction = false }: { userAction?: boolean } = {}): Promise<{ draftId: string; partIds: string[] }> => {
    if (userAction && homeOriginRef.current) homeOriginRef.current.intent = true;
    const current = draftRef.current;
    if (current.entryId && !dirtyRef.current) {
      return Promise.resolve({ draftId: current.entryId, partIds: current.parts.map((part) => part.id) });
    }
    if (ensureInFlight.current) return ensureInFlight.current;
    const pending = flushSave({ forceCreate: true }).then((saved) => {
      if (!saved?.entryId) throw new Error('draft_not_persisted');
      return { draftId: saved.entryId, partIds: saved.parts.map((part) => part.id) };
    }).finally(() => { ensureInFlight.current = null; });
    ensureInFlight.current = pending;
    return pending;
  }, [flushSave]);

  const scheduleSave = useCallback(() => {
    if (!draftRef.current.entryId && homeOriginRef.current && !homeOriginRef.current.intent) return;
    dirtyRef.current = true;
    editSeqRef.current += 1;
    clearTimeout(saveTimer.current ?? undefined);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      void flushSave().then((saved) => {
        // An edit that landed while the save was on the wire is saved next.
        if (saved && dirtyRef.current && !saveTimer.current) void flushSave();
      });
    }, AUTOSAVE_DELAY_MS);
  }, [flushSave]);

  /** The indicator's Retry after a failed autosave: send the pending edit again now. */
  const retrySave = useCallback(() => {
    if (studioDraftRef.current) blockedStudioSeq.current = null;
    dirtyRef.current = true;
    void flushSave();
  }, [flushSave]);

  /* ---------- editing ---------- */

  /** Every content edit: updates the draft, records undo history and queues the autosave. */
  const editParts = useCallback((update: (parts: ComposerPart[]) => ComposerPart[], textEditPartId: string | null = null) => {
    const current = draftRef.current;
    if (draftIsReadOnly(current)) return;
    const parts = update(current.parts);
    if (homeOriginRef.current && partsTextChanged(current.parts, parts)) homeOriginRef.current.intent = true;
    // An edit answers the last refusal: its error stays until the content changes.
    commitDraft({ ...current, parts, error: null });
    setHistory((previous) => {
      const now = Date.now();
      const coalesce = textEditPartId !== null && previous.lastTextEdit?.partId === textEditPartId
        && now - previous.lastTextEdit.at < TYPING_COALESCE_MS && previous.index === previous.stack.length - 1 && previous.index > 0;
      const base = previous.stack.slice(0, coalesce ? previous.index : previous.index + 1);
      const stack = [...base, parts];
      return { stack, index: stack.length - 1, lastTextEdit: textEditPartId ? { partId: textEditPartId, at: now } : null };
    });
    scheduleSave();
  }, [commitDraft, scheduleSave]);

  const setPartText = useCallback((partId: string, text: string) => {
    editParts((parts) => parts.map((part) => (part.id === partId ? { ...part, text } : part)), partId);
  }, [editParts]);

  const updatePart = useCallback((partId: string, patch: Partial<ComposerPart>) => {
    editParts((parts) => parts.map((part) => (part.id === partId ? { ...part, ...patch } : part)));
  }, [editParts]);

  

  const setPartPhotos = useCallback((partId: string, photos: ComposerPart['photos'], { save = false }: { save?: boolean } = {}) => {
    const current = draftRef.current;
    if (draftIsReadOnly(current)) return;
    const swap = (parts: ComposerPart[]) => parts.map((part) => (part.id === partId ? { ...part, photos } : part));
    commitDraft({ ...current, parts: swap(current.parts) });
    setHistory((previous) => ({ ...previous, stack: previous.stack.map(swap) }));
    if (save) scheduleSave();
    else if (baseRef.current) baseRef.current = { ...baseRef.current, parts: swap(baseRef.current.parts) };
  }, [commitDraft, scheduleSave]);

  /** F2: the poll a part shows - the one being filled in, else the saved one. */
  const pollFor = useCallback((partId: string): ComposerPoll | null => (
    pendingPolls[partId] ?? draft.parts.find((part) => part.id === partId)?.poll ?? null
  ), [draft.parts, pendingPolls]);

  /** F2: a valid poll is committed to the part (and autosaved); an incomplete one stays pending. */
  const setPartPoll = useCallback((partId: string, poll: ComposerPoll | null) => {
    if (draftIsReadOnly(draftRef.current)) return;
    const { [partId]: _dropped, ...rest } = pendingPollsRef.current;
    void _dropped;
    if (poll && !pollIsValid(poll)) {
      setPendingPolls({ ...rest, [partId]: poll });
      return;
    }
    setPendingPolls(rest);
    const stored = draftRef.current.parts.find((part) => part.id === partId)?.poll ?? null;
    if (JSON.stringify(stored) !== JSON.stringify(poll)) updatePart(partId, { poll });
  }, [setPendingPolls, updatePart]);

  /** Schedule/Publish gate: complete parts within limits, and no poll still being filled in. */
  const canSubmitNow = useCallback(() => {
    const current = draftRef.current;
    const pending = current.parts.some((part) => pendingPollsRef.current[part.id]);
    return !draftIsReadOnly(current) && !pending && draftCanSubmit(current.parts, current.threadOptions, charLimit);
  }, [charLimit]);

  const addPartAfter = useCallback((partId: string | null): string => {
    const part = newPart();
    editParts((parts) => {
      const index = partId ? parts.findIndex((item) => item.id === partId) : parts.length - 1;
      return [...parts.slice(0, index + 1), part, ...parts.slice(index + 1)];
    });
    return part.id;
  }, [editParts]);

  const removePart = useCallback((partId: string) => {
    editParts((parts) => (parts.length > 1 ? parts.filter((part) => part.id !== partId) : parts));
  }, [editParts]);

  const movePart = useCallback((partId: string, toIndex: number) => {
    editParts((parts) => {
      const from = parts.findIndex((part) => part.id === partId);
      if (from < 0 || from === toIndex) return parts;
      const next = [...parts];
      const [moved] = next.splice(from, 1);
      next.splice(Math.max(0, Math.min(toIndex, next.length)), 0, moved);
      return next;
    });
  }, [editParts]);

  const setMeta = useCallback((patch: { title?: string; scratchpad?: string; threadOptions?: ComposerThreadOptions }) => {
    if (draftIsReadOnly(draftRef.current)) return;
    commitDraft({ ...draftRef.current, ...patch });
    scheduleSave();
  }, [commitDraft, scheduleSave]);

  const restoreHistory = useCallback((index: number) => {
    const parts = history.stack[index];
    if (!parts || draftIsReadOnly(draftRef.current)) return;
    if (homeOriginRef.current && partsTextChanged(draftRef.current.parts, parts)) {
      homeOriginRef.current.intent = true;
    }
    commitDraft({ ...draftRef.current, parts });
    setHistory((previous) => ({ ...previous, index, lastTextEdit: null }));
    scheduleSave();
  }, [commitDraft, history.stack, scheduleSave]);

  const canUndo = history.index > 0;
  const canRedo = history.index < history.stack.length - 1;
  const undo = useCallback(() => { if (canUndo) restoreHistory(history.index - 1); }, [canUndo, history.index, restoreHistory]);
  const redo = useCallback(() => { if (canRedo) restoreHistory(history.index + 1); }, [canRedo, history.index, restoreHistory]);

  /* ---------- open / session ---------- */

  const setOpen = useCallback((next: boolean) => {
    openRef.current = next;
    setOpenState(next);
    if (next) setEverOpened(true);
    writeSession();
  }, [writeSession]);

  /**
   * Fix round 2 (F9, F2). Before the editor is replaced, the current draft must be safe: a poll still
   * being filled in is local-only, and a save that just failed leaves unsaved text. Either way the
   * replacement is refused and the current draft stays exactly as it is - text, dirty flag and the
   * indicator's Retry - with a toast; nothing is reset. Returns true when the editor may be replaced.
   */
  const releaseCurrentDraft = useCallback(async (): Promise<boolean> => {
    if (draftRef.current.parts.some((part) => pendingPollsRef.current[part.id])) {
      notify({ type: 'warning', title: t('toast.pollUnsaved'), id: POLL_UNSAVED_TOAST });
      return false;
    }
    await flushSave();
    if (dirtyRef.current && !draftIsReadOnly(draftRef.current)) {
      return false;
    }
    return true;
  }, [flushSave, t]);

  const openEntry = useCallback(async (entry: ComposerEntry) => {
    if (!await releaseCurrentDraft()) return;
    resetDraft(draftFromEntry(entry), draftRef.current.entryId === entry.id ? presetRef.current : null);
    setTab('compose');
    setOpen(true);
  }, [releaseCurrentDraft, resetDraft, setOpen]);

  /** Home and Studio origins attach only after the previous editor has accepted replacement. */
  const openComposer = useCallback(async ({ parts, homeDraftRefId, slotAt, remix, studioDraft: studio }: ComposerOpen = {}): Promise<boolean> => {
    if (studio && (homeDraftRefId || busy === 'newDraft')) return false;
    const scopeAtOpen = homeScopeRef.current;
    const accountAtOpen = homeAccountRef.current;
    if (parts) {
      // Retry this card with the current text, thread and attachments, never a fresh unbound draft.
      if (studio && studioDraftRef.current?.postId === studio.postId && studioDraftRef.current.ownerId === studio.ownerId) {
        setTab('compose');
        setOpen(true);
        return true;
      }
      if (!await releaseCurrentDraft()) {
        // The current draft stays on screen, so the user sees what still needs saving.
        setTab('compose');
        setOpen(true);
        return false;
      }
      const scopeChanged = homeScopeRef.current !== scopeAtOpen && !studioHydrating(scopeAtOpen, homeScopeRef.current, studio?.ownerId);
      const accountChanged = accountAtOpen !== undefined && homeAccountRef.current !== accountAtOpen;
      if ((homeDraftRefId || studio) && (scopeChanged || accountChanged)) return false;
      resetDraft(emptyDraft(parts.length > 0 ? parts : [newPart()]));
      if (studio) studioDraftRef.current = { ...studio };
      if (homeDraftRefId) {
        homeOriginRef.current = { draftRefId: homeDraftRefId, scope: homeScopeRef.current, intent: false };
      } else if (parts.some((part) => part.text.trim() !== '')) scheduleSave();
    }
    setRemixSource(remix ?? null);
    if (slotAt) applyPreset({ at: slotAt, scope: scopeAtOpen, account: accountAtOpen });
    setTab('compose');
    setOpen(true);
    return true;
  }, [applyPreset, busy, releaseCurrentDraft, resetDraft, scheduleSave, setOpen]);
  const clearRemix = useCallback(() => setRemixSource(null), []);


  // Restored after the first paint (sessionStorage and the URL are browser-only, and the server
  // render must match the first client render); the ref is spent only when the frame runs.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (sessionRestored.current) return;
      sessionRestored.current = true;
      const session = readSession();
      const entryId = session.entryId;
      if (session.open) { openRef.current = true; setOpenState(true); setEverOpened(true); }
      if (!entryId) return;
      // One GET by id (never a walk over the lists); a missing entry leaves the composer empty.
      const before = draftRef.current;
      const scope = homeScopeRef.current;
      if (session.preset && session.preset.scope !== scope) { writeSession(); return; }
      void client.get(entryId).then((entry) => {
        if (draftRef.current !== before || before.entryId || dirtyRef.current || presetRef.current || homeScopeRef.current !== scope) return;
        if (entry?.id !== entryId) { writeSession(); return; }
        resetDraft(draftFromEntry(entry), session.preset);
      }).catch((error: unknown) => { if (!announcedRefusal(error)) notify({ type: 'error', title: t('toast.entryLoadFailed') }); });
    });
    return () => cancelAnimationFrame(frame);
  }, [client, resetDraft, t, writeSession]);

  // The first open reads the counts (from Drafts) and the footer slot; a list tab reads its list.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      if (listsRef.current.drafts.status === 'idle') void loadList('drafts');
      void refreshNextSlot();
    });
    return () => cancelAnimationFrame(frame);
  }, [displayTimeZone, loadList, open, refreshNextSlot]);

  // A list tab loads in the layout phase: its first paint is the skeleton (or the warm entries), never a stale empty list.
  useLayoutEffect(() => {
    if (tab === 'compose') return;
    void loadList(tab);
  }, [loadList, tab]);

  // Leaving the page flushes a pending edit instead of dropping it.
  useEffect(() => {
    const onHide = () => { if (dirtyRef.current) void flushSave(); };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, [flushSave]);

  // F2 round 2: a poll still being filled in exists only here, so a reload or tab close asks first.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!draftRef.current.parts.some((part) => pendingPollsRef.current[part.id])) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  /* ---------- actions ---------- */

  const clearEditor = useCallback(() => resetDraft(emptyDraft()), [resetDraft]);

  /** Saves whatever the editor holds and returns its server id (creating the draft if needed). */
  const ensureSaved = useCallback(() => serialWrite(saveForAction), [serialWrite, saveForAction]);

  /** A publish answer for the open entry: its revision, status and error, and the new rebase base. */
  const adoptPublishAnswer = useCallback((entry: ComposerEntry) => {
    if (draftRef.current.entryId !== entry.id) return;
    if (entry.errorCode === 'native_quota_exhausted') {
      resetDraft(draftFromEntry(entry)); // Restore the exact frozen server snapshot, not later local edits.
      return;
    }
    baseRef.current = entryFieldsOf(entry);
    commitDraft({ ...draftRef.current, revision: Math.max(draftRef.current.revision, entry.revision), status: entry.status, error: entry.error });
  }, [commitDraft, resetDraft]);

  const newDraft = useCallback(async (): Promise<boolean> => {
    if (busy) return false;
    if (draftRef.current.parts.some((part) => pendingPollsRef.current[part.id])) {
      notify({ type: 'warning', title: t('toast.pollUnsaved'), id: POLL_UNSAVED_TOAST });
      return false;
    }
    // A scheduled post is never saved as a draft: leaving it only clears the editor, and claims no save.
    if (draftRef.current.status === 'scheduled') { clearEditor(); return false; }
    writeKindRef.current = null;
    const studio = studioDraftRef.current;
    if (studio) blockedStudioSeq.current = null;
    setBusy('newDraft');
    try {
      const saved = await ensureSaved();
      // A refused save keeps the editor and its inline error; nothing is cleared and no success is claimed.
      if (!saved) return false;
      const written = writeKindRef.current;
      if (studio) {
        await studio.completion;
        if (draftRef.current !== saved || dirtyRef.current) return false;
      }
      clearEditor();
      if (written === 'created') notify({ type: 'success', title: t('toast.savedToDrafts') });
      else if (written === 'updated') notify({ type: 'success', title: t('toast.draftUpdated') });
      return true;
    } finally {
      setBusy(null);
    }
  }, [busy, clearEditor, ensureSaved, t]);

  const settleScheduled = useCallback((entry: ComposerEntry, from: ComposerListTab) => {
    acknowledgeData();
    memory?.invalidate('queue-slots', 'queue-calendar');
    upsertListEntry(entry);
    moveCount(from, 'scheduled');
    clearEditor();
    notify({ type: 'success', title: t('toast.scheduled', { label: entry.scheduledAt ? formatComposerScheduledAt(entry.scheduledAt, committedZone.current, 'en', 'slot') : '' }) });
    void refreshNextSlot();
  }, [acknowledgeData, clearEditor, moveCount, refreshNextSlot, t, upsertListEntry, memory]);

  const sendFailure = useCallback((error: unknown, action: 'preview' | 'publish' | 'retry' | 'schedule' | 'reschedule'): PublishOutcome => {
    const request = error instanceof ComposerRequestError ? error : null;
    // The publish dialog normally attributes a refusal to X. A local refusal never reached X.
    if (request?.code === 'x_send_disabled') {
      const message = t('toast.xSendDisabled');
      notify({ type: 'error', title: message });
      return { kind: 'failed', message, acknowledged: true };
    }
    const message = (action !== 'reschedule' && request?.detail)
      || t(action === 'schedule' || action === 'reschedule' ? 'toast.scheduleFailed' : 'toast.publishFailed');
    if (announcedRefusal(error)) return { kind: 'failed', message, acknowledged: true };
    if (action !== 'publish') notify({ type: 'error', title: message });
    return { kind: 'failed', message };
  }, [t]);

  /** Main Schedule (next slot) or the dialog's chosen time; a DST question returns to the caller. */
  const schedule = useCallback(async (target: ComposerScheduleTarget): Promise<ScheduleOutcome> => {
    if (busy || !canSubmitNow()) return { kind: 'failed' };
    setBusy('schedule');
    try {
      // Save, preview and confirm as ONE queued write: nothing of this entry runs in between.
      return await serialWrite(async (): Promise<ScheduleOutcome> => {
        const saved = await saveForAction();
        if (!saved?.entryId) return { kind: 'failed' };
        const from: ComposerListTab = saved.status === 'scheduled' ? 'scheduled' : 'drafts';
        // A clicked empty slot is the exact instant to book, as a wall clock in the display zone.
        const presetSlot = getPresetSlot();
        const preview = await client.schedulePreview(saved.entryId, target.mode === 'next' && presetSlot ? {
          mode: 'at', localDate: formatInTimeZone(new Date(presetSlot), displayTimeZone, 'yyyy-MM-dd'),
          localTime: formatInTimeZone(new Date(presetSlot), displayTimeZone, 'HH:mm'), timeZone: displayTimeZone,
        } : target);
        if (preview.kind === 'dst') return preview;
        if (preview.preview.blockers.length > 0) {
          notify({ type: 'error', title: preview.preview.blockers[0] });
          return { kind: 'failed' };
        }
        const entry = await client.schedule(saved.entryId, preview.preview.previewId);
        settleScheduled(entry, from);
        missionsStore.refreshAfter('schedule_post');
        return { kind: 'done' };
      });
    } catch (error) {
      sendFailure(error, 'schedule');
      return { kind: 'failed' };
    } finally {
      setBusy(null);
    }
  }, [busy, canSubmitNow, client, displayTimeZone, getPresetSlot, serialWrite, saveForAction, sendFailure, settleScheduled]);

  const scheduleNext = useCallback(() => schedule({ mode: 'next', displayTimezone: displayTimeZone }), [displayTimeZone, schedule]);

  /** Editing a Scheduled entry: Update saves it in place (the server keeps its slot). */
  const updateScheduled = useCallback(async () => {
    if (busy || !canSubmitNow()) return;
    setBusy('update');
    try {
      dirtyRef.current = true;
      const saved = await flushSave();
      if (!saved) return;
      clearEditor();
      notify({ type: 'success', title: t('toast.updated') });
    } finally {
      setBusy(null);
    }
  }, [busy, canSubmitNow, clearEditor, flushSave, t]);

  const preparePublish = useCallback(async (): Promise<{ entryId: string; preview: PublishPreview } | null> => {
    if (!canSubmitNow()) return null;
    try {
      return await serialWrite(async () => {
        const saved = await saveForAction();
        if (!saved?.entryId) return null;
        return { entryId: saved.entryId, preview: await client.publishPreview(saved.entryId) };
      });
    } catch (error) {
      sendFailure(error, 'preview');
      return null;
    }
  }, [canSubmitNow, client, serialWrite, saveForAction, sendFailure]);

  /** A Post Studio post published as its own composer entry: the editor and its draft stay untouched. */
  const preparePublishPost = useCallback(async (parts: ComposerPart[]): Promise<{ entryId: string; preview: PublishPreview } | null> => {
    if (isSelfHostOriginPair()) {
      notify({ type: 'error', title: t('toast.xSendDisabled') });
      return null;
    }
    try {
      return await serialWrite(async () => {
        const entry = await client.create({ parts });
        missionsStore.refreshAfter('create_post');
        acknowledgeData();
        upsertListEntry(entry);
        moveCount(null, 'drafts');
        return { entryId: entry.id, preview: await client.publishPreview(entry.id) };
      });
    } catch (error) {
      sendFailure(error, 'preview');
      return null;
    }
  }, [acknowledgeData, client, moveCount, sendFailure, serialWrite, t, upsertListEntry]);

  const publish = useCallback(async (entryId: string, previewId: string): Promise<PublishOutcome> => {
    setBusy('publish');
    const from: ComposerListTab = draftRef.current.entryId === entryId && draftRef.current.status === 'scheduled' ? 'scheduled' : 'drafts';
    try {
      const entry = await serialWrite(async () => {
        const answer = await client.publish(entryId, previewId);
        acknowledgeData();
        memory?.invalidate('queue-slots', 'queue-calendar');
        // The existing DTO omits intent: a sent reply is covered without changing the wire contract.
        if (answer.status === 'sent') memory?.invalidate('analytics', 'my-replies');
        missionsStore.refreshAfter('publish_post');
        return answer;
      });
      upsertListEntry(entry);
      if (entry.status === 'sent') {
        moveCount(from, 'sent');
        return { kind: 'sent', entry };
      }
      /*
       * X's own answer stays with the entry. Returned as `draft`, nothing was posted and it stays
       * editable; returned as `failed` (partial/unknown), the editor turns read-only.
       */
      moveCount(from, listOf(entry));
      adoptPublishAnswer(entry);
      const message = entry.error ?? t('toast.publishFailed');
      return { kind: 'failed', message: entry.status === 'failed' ? `${message} ${t('toast.publishFailedLocation')}` : message };
    } catch (error) {
      return sendFailure(error, 'publish');
    } finally {
      setBusy(null);
    }
  }, [acknowledgeData, adoptPublishAnswer, client, sendFailure, serialWrite, moveCount, t, upsertListEntry, memory]);

  const finishPublished = useCallback(() => {
    clearEditor();
  }, [clearEditor]);

  

  const retryPublish = useCallback(async (entryId: string): Promise<PublishOutcome> => {
    if (busy) return { kind: 'failed', message: t('toast.publishFailed') };
    setBusy('publish');
    try {
      const entry = await serialWrite(async () => {
        const answer = await client.publishRetry(entryId);
        acknowledgeData();
        memory?.invalidate('queue-slots', 'queue-calendar');
        if (answer.status === 'sent') memory?.invalidate('analytics', 'my-replies');
        return answer;
      });
      upsertListEntry(entry);
      moveCount('failed', listOf(entry));
      if (entry.status === 'sent') {
        if (draftRef.current.entryId === entry.id) clearEditor();
        notify({ type: 'success', title: t('toast.published') });
        return { kind: 'sent', entry };
      }
      adoptPublishAnswer(entry);
      const message = entry.error ?? t('toast.publishFailed');
      notify({ type: 'error', title: message });
      return { kind: 'failed', message };
    } catch (error) {
      return sendFailure(error, 'retry');
    } finally {
      setBusy(null);
    }
  }, [acknowledgeData, adoptPublishAnswer, busy, clearEditor, client, sendFailure, serialWrite, moveCount, t, upsertListEntry, memory]);

  const removeEntry = useCallback(async (entry: Pick<ComposerEntry, 'id' | 'status'>, onAcknowledged: () => void): Promise<boolean> => {
    // A doomed entry's pending autosave is dropped, not sent ahead of its own Delete.
    if (draftRef.current.entryId === entry.id) {
      clearTimeout(saveTimer.current ?? undefined);
      saveTimer.current = null;
      dirtyRef.current = false;
    }
    try {
      // F3: behind every write already in flight for the entry, so none of them lands after it.
      const outcome = await serialWrite(async () => {
        const answer = await client.remove(entry.id);
        if (answer.kind !== 'x_delete_failed') {
          onAcknowledged();
          if (entry.status !== 'draft') memory?.invalidate('queue-slots', 'queue-calendar');
          if (entry.status === 'sent') memory?.invalidate('analytics', 'my-replies');
        }
        return answer;
      });
      if (outcome.kind === 'x_delete_failed') {
        notify({ type: 'error', title: t('toast.xDeleteFailed'), description: outcome.detail || undefined });
        return false;
      }
      deletedIdsRef.current.add(entry.id);
      deleteGenerationRef.current += 1;
      removeListEntry(entry.id);
      moveCount(listOf(entry), null);
      if (draftRef.current.entryId === entry.id) clearEditor();
      return true;
    } catch (error) {
      // A named refusal (e.g. x_reconnect_required) carries its own English reason.
      const detail = error instanceof ComposerRequestError ? error.detail ?? undefined : undefined;
      if (!announcedRefusal(error)) notify({ type: 'error', title: t('toast.deleteFailed'), description: detail });
      return false;
    }
  }, [clearEditor, client, moveCount, removeListEntry, serialWrite, t, memory]);

  const deleteEntry = useCallback((entry: Pick<ComposerEntry, 'id' | 'status'>) => removeEntry(entry, acknowledgeData), [acknowledgeData, removeEntry]);
  const deleteEntries = useCallback(async (entries: readonly Pick<ComposerEntry, 'id' | 'status'>[]) => {
    let deleted = 0;
    let acknowledged = false;
    try {
      for (const entry of entries) if (await removeEntry(entry, () => {
        acknowledgeData(false);
        acknowledged = true;
      })) deleted += 1;
      if (deleted > 0) notify({ type: 'success', title: t('toast.deleted') });
      return deleted;
    } finally {
      if (acknowledged) setDataVersion(acknowledgedData.current);
    }
  }, [acknowledgeData, removeEntry, t]);

  const unschedule = useCallback(async (entry: ComposerEntry) => {
    try {
      const next = await serialWrite(async () => {
        const answer = await client.unschedule(entry.id);
        acknowledgeData();
        memory?.invalidate('queue-slots', 'queue-calendar');
        return answer;
      });
      upsertListEntry(next);
      moveCount('scheduled', 'drafts');
      notify({ type: 'success', title: t('toast.unscheduled') });
      void refreshNextSlot();
    } catch (error) {
      if (!announcedRefusal(error)) notify({ type: 'error', title: t('toast.unscheduleFailed') });
    }
  }, [acknowledgeData, client, moveCount, refreshNextSlot, serialWrite, t, upsertListEntry, memory]);

  const reschedule = useCallback(async (entries: readonly ComposerEntry[], target: ComposerScheduleTarget): Promise<ScheduleOutcome> => {
    try {
      const outcome = await serialWrite(async () => {
        const answer = await client.reschedule(entries.map((entry) => entry.id), target);
        if (answer.kind !== 'dst' && answer.entries.length > 0) {
          acknowledgeData();
          memory?.invalidate('queue-slots', 'queue-calendar');
        }
        return answer;
      });
      if (outcome.kind === 'dst') return outcome;
      for (const entry of outcome.entries) upsertListEntry(entry);
      notify({ type: 'success', title: t('toast.rescheduled', { count: outcome.entries.length }) });
      void refreshNextSlot();
      return { kind: 'done' };
    } catch (error) {
      sendFailure(error, 'reschedule');
      return { kind: 'failed' };
    }
  }, [acknowledgeData, client, refreshNextSlot, sendFailure, serialWrite, t, upsertListEntry, memory]);

  /**
   * Sent/failed → Reuse post: a new unsaved draft. Only transferable content is copied - text, GIF,
   * poll, disclosures and thread options (F4): a photo asset belongs to the old post and S1 refuses
   * it on a new one (`image_referenced`), so photos are left for the user to add again.
   */
  const reuseEntry = useCallback(async (entry: Pick<ComposerEntry, 'parts' | 'threadOptions'>) => {
    if (!await releaseCurrentDraft()) {
      setTab('compose');
      return;
    }
    resetDraft({
      ...emptyDraft(entry.parts.map((part) => ({ ...part, id: crypto.randomUUID(), photos: [] }))),
      threadOptions: entry.threadOptions,
    });
    setTab('compose');
    scheduleSave();
  }, [releaseCurrentDraft, resetDraft, scheduleSave]);

  

  const runAiDetection = useCallback(async (partId: string) => {
    const part = draftRef.current.parts.find((candidate) => candidate.id === partId);
    if (!part) return;
    const text = part.text;
    const fail = (message: string) => {
      setAiDetections((current) => ({ ...current, [partId]: { status: 'error', text, message } }));
    };
    setAiDetections((current) => ({ ...current, [partId]: { status: 'running', text } }));
    let draftId: string;
    try {
      const persisted = await ensurePersistedDraft({ userAction: true });
      if (!persisted.partIds.includes(partId)) throw new Error('part_not_persisted');
      draftId = persisted.draftId;
    } catch {
      fail(t('toast.saveFailed'));
      return;
    }
    try {
      const result = await detector({ draftId, partId, text });
      setAiDetections((current) => ({
        ...current,
        [partId]: result.status === 'too_short'
          ? { status: 'too_short', text }
          : { status: 'done', text, score: result.score, label: result.label, reasons: result.reasons },
      }));
    } catch (error) {
      const code = error instanceof AiDetectionRequestError ? error.code : 'detection_unavailable';
      const message = code === 'detection_busy'
        ? t('aiDetectionBusy')
        : code === 'text_too_long' ? t('aiDetectionTooLong') : t('aiDetectionFailed');
      if (!(error instanceof AiDetectionRequestError && error.acknowledged)) notify({ type: 'error', title: message });
      fail(message);
    }
  }, [detector, ensurePersistedDraft, t]);

  const aiDetectionFor = useCallback((partId: string): AiDetectionState => {
    const stored = aiDetections[partId];
    if (!stored) return { status: 'idle' };
    if (stored.status === 'running') return { status: 'running' };
    if (stored.status === 'error') return { status: 'error', message: stored.message };
    const current = draft.parts.find((part) => part.id === partId)?.text;
    if (stored.status === 'too_short') return current === stored.text ? { status: 'too_short' } : { status: 'idle' };
    return { status: current === stored.text ? 'done' : 'stale', score: stored.score, label: stored.label, reasons: stored.reasons };
  }, [aiDetections, draft.parts]);


  return useMemo(() => ({
    open, setOpen, everOpened, tab, setTab,
    homeSeeded: homeOriginRef.current !== null,
    dataVersion, getDataVersion,
    draft, readOnly: draftIsReadOnly(draft), saveState, retrySave, ensurePersistedDraft, adoptEntryRevision, runEntryMutation,
    canSubmit: !draftIsReadOnly(draft) && !draft.parts.some((part) => pendingPolls[part.id]) && draftCanSubmit(draft.parts, draft.threadOptions, charLimit), busy,
    pollFor, setPartPoll,
    unsavedPoll: draft.parts.some((part) => pendingPolls[part.id]),
    overLimit: overLimitParts(draft.parts, draft.threadOptions, charLimit),
    setPartText, updatePart, setPartPhotos, addPartAfter, removePart, movePart, setMeta,
    undo, redo, canUndo, canRedo,
    lists, counts, loadList, nextSlot, nextSlotFailed,
    newDraft, schedule, scheduleNext, updateScheduled, preparePublish, preparePublishPost, publish, retryPublish, finishPublished,
    deleteEntry, deleteEntries, unschedule, reschedule, reuseEntry, openEntry, openComposer, setHomeScope, remixSource, clearRemix,
    aiDetectionFor, runAiDetection, displayTimeZone, charLimit,
  }), [
    dataVersion, getDataVersion,
    addPartAfter, adoptEntryRevision, aiDetectionFor, busy, counts, deleteEntries, deleteEntry, displayTimeZone, draft, runEntryMutation, pollFor, setPartPoll, pendingPolls, retrySave, ensurePersistedDraft,
    finishPublished, lists, loadList, movePart, newDraft, nextSlot, nextSlotFailed, open, openComposer, openEntry, setHomeScope, remixSource, clearRemix,
    preparePublish, preparePublishPost, publish, retryPublish, redo, removePart, reschedule, reuseEntry, runAiDetection, saveState, schedule, setPartPhotos,
    scheduleNext, setMeta, setOpen, setPartText, tab, undo, unschedule, updatePart, updateScheduled,
    canRedo, canUndo, charLimit, everOpened,
  ]);
}

export interface ComposerController {
  /** An unacknowledged Home-seeded session, including its passive-save fence. */
  homeSeeded: boolean;
  /** React notification and synchronous getter of the same acknowledged-entry counter. */
  dataVersion: number;
  getDataVersion(): number;
  open: boolean;
  /** Opened at least once in this session: the desktop reopen button and the shell's create fab depend on it. */
  everOpened: boolean;
  setOpen(next: boolean): void;
  tab: ComposerTab;
  setTab(next: ComposerTab): void;
  draft: ComposerDraft;
  /** A failed (partial/unknown) publication: content frozen, only Retry, Reuse and Delete remain. */
  readOnly: boolean;
  saveState: SaveState;
  retrySave(): void;
  /** Creates the draft if needed (even empty) and returns its id and part ids; single-flight. */
  ensurePersistedDraft(options?: { userAction?: boolean }): Promise<{ draftId: string; partIds: string[] }>;
  /** S3 calls this with the `entryRevision` of a photo write; monotonic, never touches editor text. */
  adoptEntryRevision(entryRevision: number): void;
  

  runEntryMutation<T>(fn: (revision: number) => Promise<{ entryRevision: number; value: T }>): Promise<T>;
  canSubmit: boolean;
  /** Part indexes over X's limit once numbering and the finisher are added at publish (r11). */
  overLimit: ReadonlySet<number>;
  /** The account's X character limit (25,000 paid, else 280): the ring and the submit gate use it. */
  charLimit: number;
  busy: null | 'schedule' | 'newDraft' | 'publish' | 'update';
  setPartText(partId: string, text: string): void;
  updatePart(partId: string, patch: Partial<ComposerPart>): void;
   
  setPartPhotos(partId: string, photos: ComposerPart['photos'], options?: { save?: boolean }): void;
  /** F2: the poll the part shows: one still being filled in (not yet saved), else the saved one. */
  pollFor(partId: string): ComposerPoll | null;
  /** F2: commits a valid poll to the part; keeps an incomplete one pending, out of the saved parts. */
  setPartPoll(partId: string, poll: ComposerPoll | null): void;
  /** F2 round 2: a poll edit exists only locally (incomplete); the header must not claim Saved. */
  unsavedPoll: boolean;
  addPartAfter(partId: string | null): string;
  removePart(partId: string): void;
  movePart(partId: string, toIndex: number): void;
  setMeta(patch: { title?: string; scratchpad?: string; threadOptions?: ComposerThreadOptions }): void;
  undo(): void;
  redo(): void;
  canUndo: boolean;
  canRedo: boolean;
  lists: Record<ComposerListTab, ListState>;
  counts: ComposerCounts | null;
  loadList(tab: ComposerListTab, append?: boolean): Promise<void>;
  nextSlot: { at: string; label: string } | null;
  nextSlotFailed: boolean;
  newDraft(): Promise<boolean>;
  schedule(target: ComposerScheduleTarget): Promise<ScheduleOutcome>;
  scheduleNext(): Promise<ScheduleOutcome>;
  updateScheduled(): Promise<void>;
  preparePublish(): Promise<{ entryId: string; preview: PublishPreview } | null>;
  /** A Post Studio post published as its own composer entry: the editor and its draft stay untouched. */
  preparePublishPost(parts: ComposerPart[]): Promise<{ entryId: string; preview: PublishPreview } | null>;
  publish(entryId: string, previewId: string): Promise<PublishOutcome>;
  retryPublish(entryId: string): Promise<PublishOutcome>;
  finishPublished(): void;
  deleteEntry(entry: Pick<ComposerEntry, 'id' | 'status'>): Promise<boolean>;
  deleteEntries(entries: readonly Pick<ComposerEntry, 'id' | 'status'>[]): Promise<number>;
  unschedule(entry: ComposerEntry): Promise<void>;
  reschedule(entries: readonly ComposerEntry[], target: ComposerScheduleTarget): Promise<ScheduleOutcome>;
  reuseEntry(entry: Pick<ComposerEntry, 'parts' | 'threadOptions'>): Promise<void>;
  openEntry(entry: ComposerEntry): Promise<void>;
   
  openComposer(input?: ComposerOpen): Promise<boolean>;
  /** The author's own post the draft is written from (Continue or Rephrase); null when none is attached. */
  remixSource: ComposerRemixSource | null;
  clearRemix(): void;
  /** Readonly dashboard identity fence; never a request authority or public Home scope DTO. */
  setHomeScope(scope: string | null, xAccountId?: string | null): void;
  /** The per-part detection state; a changed part reads `stale` until re-run. */
  aiDetectionFor(partId: string): AiDetectionState;
  runAiDetection(partId: string): Promise<void>;
  displayTimeZone: string;
}
