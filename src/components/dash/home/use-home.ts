'use client';

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { timeZoneHintSchema, type HomeCardView, type HomeView } from '@/lib/home/contract';
import { createHomeClient, HomeRequestError, type HomeClient, type HomeRecoverGuard } from './home-client';
import type { ReplyDrafts } from '../engage/reply-store';

// Work progress is DB-only; hidden-work continuation retains its existing backoff.
const PROGRESS_MS = 5_000;
const INVOCATION_MS = 330_000;
const SAVE_MS = 700;
 
const HOME_DRAFT_READ_CONCURRENCY = 3;


const CONTINUATION_MAX_POLLS = 40;
const CONTINUATION_MAX_MS = 6 * 60_000;
function continuationDelay(polls: number): number {
  return polls < 4 ? 2_500 : polls < 8 ? 5_000 : 10_000;
}

 
const REQUEST_DEADLINE_MS = 15_000;
 
const RECOVERY_WINDOW_MS = 120_000;
class HomeDeadlineError extends Error {}
/** Runs one request under the deadline. Expiry aborts it and rejects; callers check their own signal before applying. */
function deadlined<T>(parent: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const own = new AbortController();
  const abort = () => own.abort();
  parent.addEventListener('abort', abort, { once: true });
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => { own.abort(); reject(new HomeDeadlineError()); }, REQUEST_DEADLINE_MS);
  return Promise.race([run(own.signal), expired]).finally(() => {
    clearTimeout(timer);
    parent.removeEventListener('abort', abort);
  });
}

export type HomeDraftState = {
  state: 'unhydrated' | 'hydrated' | 'dirty' | 'saving' | 'conflict';
  actualRevision: number | null;
  baseline: string | null;
  text: string;
  userTouched: boolean;
  editSequence: number;
  readFailed: boolean;
};
type DraftRecord = {
  value: HomeDraftState;
  read: Promise<void> | null;
  write: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  preserveOriginal: boolean;
  readActivation: number;
  readSeed: string | null;
};
export type HomeSnapshot = {
  view: HomeView | null;
  busy: boolean;
  failed: boolean;
  /** Eligible progress episode (including a visibility pause), not a claim that the server finished. */
  continuing: boolean;
  /** Latched until a genuine activation/retry; readonly reconciliation cannot bring placeholders back. */
  listSettled: boolean;
  /** The account has no connected X yet (403 never_connected): an expected state that shows Home's connect block, not a failure. */
  notConnected: boolean;
  /** The connected X account's stored grant lacks read/identity capabilities (403 reconnect_required): Home shows the reconnect prompt, not a failure. */
  reconnectRequired: boolean;
  active: boolean;
  activation: number;
  drafts: ReadonlyMap<string, HomeDraftState>;
  dismissing: ReadonlySet<string>;
};
export type HomeFailure = 'read' | 'progress' | 'dismiss' | 'draft' | 'conflict';
/** A never-connected 403 is expected (no X account yet), not a read failure: Home shows its connect block instead of the error toast. */
function notConnectedError(error: unknown): boolean {
  return error instanceof HomeRequestError && error.status === 403 && error.code === 'never_connected';
}
/** A reconnect 403 is expected too: the stored grant needs the same X reconnect the other surfaces ask for, not a read failure. */
function reconnectRequiredError(error: unknown): boolean {
  return error instanceof HomeRequestError && error.status === 403 && error.code === 'reconnect_required';
}
const sessions = new Map<string, HomeSession>();
/** Created only by an actual existing Home navigation click; not a server scope or response DTO. */
export type HomeNavigationActivation = { scopeKey: string; timeZoneHint: string | null };
/** The live address, read at the moment an entry would fire: a committed Home tree can outlive the address that left it. */
export type HomeAddress = { isHome(): boolean; subscribe(listener: () => void): () => void };
export function captureHomeNavigationActivation(authUserId: string, activeProjectId: string): HomeNavigationActivation {
  const scopeKey = JSON.stringify([authUserId, activeProjectId]);
  const waiting = sessions.get(scopeKey)?.getSnapshot().view?.readiness === 'waiting_for_zone';
  const hint = waiting ? timeZoneHintSchema.safeParse(Intl.DateTimeFormat().resolvedOptions().timeZone) : null;
  return { scopeKey, timeZoneHint: hint?.success ? hint.data : null };
}

/** Public states prove ongoing admitted work; aggregate partial alone does not. */
export function homeHasWork(view: HomeView | null): boolean {
  if (!view?.attempt || view.readiness !== 'available' || view.attempt.allHandled) return false;
  if (view.attempt.status === 'empty' || view.attempt.status === 'failed') return false;
  return view.attempt.status === 'pending' || view.attempt.status === 'preparing'
    || view.sources.some(source => source.status === 'pending') || view.cards.some(card => card.status === 'active' && (
    card.preparation.kind === 'reply' ? card.preparation.state === 'preparing'
      : card.preparation.variants.some(variant => variant.state === 'preparing')
  ));
}

/** One loading policy for unknown entry, visible work and hidden admitted work. */
export function homeListLoading(snapshot: HomeSnapshot): boolean {
  if (snapshot.failed || snapshot.notConnected || snapshot.reconnectRequired || snapshot.view?.attempt?.allHandled) return false;
  return !snapshot.listSettled && (!snapshot.view || snapshot.busy || homeHasWork(snapshot.view)
    || snapshot.continuing);
}

/** Retained SPA partition. Read/progress lifetime and durable write lifetime are deliberately separate. */
class HomeSession {
  private replyStores = new Map<string, ReplyDrafts>();
  replyDraftsFor = (draftRefId: string): ReplyDrafts => {
    let store = this.replyStores.get(draftRefId);
    if (!store) { store = new Map(); this.replyStores.set(draftRefId, store); }
    return store;
  };
  private snapshot: HomeSnapshot = { view: null, busy: false, failed: false, continuing: false, listSettled: false, notConnected: false, reconnectRequired: false, active: false, activation: 0, drafts: new Map(), dismissing: new Set() };
  private listeners = new Set<() => void>();
  private refs = new Map<string, DraftRecord>();
  private generation = 0;
  private users = 0;
  private visible = false;
  private readAbort = new AbortController();
  private flight: Promise<void> | null = null;
  /** Ordered application tail: reads may overlap, their results still land in request order. */
  private readTail: Promise<void> = Promise.resolve();
  private readSlots = 0;
  private readWaiters: (() => void)[] = [];
  private progressTimer: ReturnType<typeof setTimeout> | null = null;
  private stoppedAttempt: string | null = null;
  /** Survives hide/remount/ordinary joined entry; only an accepted explicit retry can renew this backstop. */
  private admission: { attemptId: string; deadline: number } | null = null;
  private progressErrors = 0;
  private reconciliation = false;
  private failures = new Set<string>();
  private failureListener: ((kind: HomeFailure) => void) | null = null;
  private navigationActivation: HomeNavigationActivation | null = null;
  private homeAddress: HomeAddress | null = null;
  private queuedActivation: Promise<void> | null = null;
   
  private continuation: { attemptId: string; polls: number; startedAt: number } | null = null;
  /** One final existing progress POST exposes late committed targets; hidden cancellation never renews this latch. */
  private finalExposure: string | null = null;
  private finalAttempted = false;
   
  private recovery: { guard: HomeRecoverGuard; until: number; spent: boolean } | null = null;
  /** An expired window shows the existing failed-read state until the next hidden-to-visible change reopens it. */
  private recoveryEnded = false;
   
  private finalFromRecovery = false;
   
  private recoveryExpiry: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly userId: string, readonly projectId: string, private readonly client: HomeClient) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;

  private publish(update: Partial<HomeSnapshot> = {}) {
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of this.listeners) listener();
  }
  private draftChanged() {
    this.publish({ drafts: new Map([...this.refs].map(([id, record]) => [id, record.value])) });
  }
  private failed(kind: HomeFailure, key: string = kind) {
    if (!this.failures.has(key)) {
      this.failures.add(key);
      if (this.users && this.visible) this.failureListener?.(kind);
    }
  }
  private apply(view: HomeView, generation: number, recovered = false) {
    if (generation !== this.generation || !this.users || !this.visible) return;
    const previous = this.snapshot.view?.attempt;
    const attempt = view.attempt;
    if (attempt && (attempt.pending || homeHasWork(view)) && this.admission?.attemptId !== attempt.attemptId) {
      this.admission = { attemptId: attempt.attemptId, deadline: Date.now() + INVOCATION_MS };
    }
    const terminal = !attempt || attempt.allHandled || !attempt.pending;
     
    const owedFinal = !this.finalAttempted && !!attempt && !attempt.pending
      && (recovered ? !attempt.allHandled : previous?.pending === true && attempt.attemptId === previous.attemptId);
    // Success is exposed cards only: a ready-unexposed view under a live owner never settles the list and never releases the owner.
    const owned = this.recovery !== null;
    const unexposed = owned && attempt?.status === 'ready' && attempt.pending === false && !attempt.allHandled && view.cards.length === 0;
    if (owedFinal && attempt) {
      this.finalExposure = attempt.attemptId;
      this.finalFromRecovery = recovered || owned;
    }
    const holdsForExposure = recovered && owedFinal;
    const settled = this.snapshot.listSettled || (terminal && !holdsForExposure && !unexposed);
    this.publish({ view, failed: false, notConnected: false, reconnectRequired: false,
      listSettled: settled, continuing: !settled && (attempt?.pending === true || homeHasWork(view)),
      ...(holdsForExposure ? { busy: true } : {}) });
    if (settled) this.clearRecovery();
    // HomeRecommendations owns source retries. Only a failed card preparation needs a separate progress error.
    const failedPreparation = view.cards.some(card => card.status === 'active' && (card.preparation.kind === 'reply'
      ? card.preparation.state === 'failed' || card.preparation.state === 'failed_unreconciled'
      : card.preparation.variants.some(variant => variant.state === 'failed' || variant.state === 'failed_unreconciled')));
    if (failedPreparation) this.failed('progress');
    else if (this.progressErrors === 0) this.failures.delete('progress');
  }
  private resetReads() {
    this.generation += 1;
    this.readAbort.abort();
    this.readAbort = new AbortController();
    clearTimeout(this.progressTimer ?? undefined);
    clearTimeout(this.recoveryExpiry ?? undefined);
    this.recoveryExpiry = null;
    this.progressTimer = null;
    this.reconciliation = false;
    if (this.recovery && this.flight) this.recovery.spent = true;
    this.flight = null;
    for (const record of this.refs.values()) record.read = null;
    this.publish({ busy: false, active: false });
  }
  attach(failed: (kind: HomeFailure) => void, navigationActivation: HomeNavigationActivation | null, homeAddress: HomeAddress) {
    const wasActive = this.snapshot.active;
    const navigation = navigationActivation?.scopeKey === JSON.stringify([this.userId, this.projectId])
      && navigationActivation !== this.navigationActivation ? navigationActivation : null;
    if (navigation) this.navigationActivation = navigation;
    this.users += 1;
    this.failureListener = failed;
    this.homeAddress = homeAddress;
    // The address leaving Home cancels this session's Home work (in flight responses are fenced by the generation).
    const stopAddress = homeAddress.subscribe(() => { if (!homeAddress.isHome() && this.snapshot.active) this.leaveHome(); });
    this.visible = document.visibilityState !== 'hidden';
    this.publish({ active: this.visible });
    // StrictMode's detach/attach replay does not abort or start another activation flight.
    if (this.users === 1 && (navigation || !wasActive && !this.flight)) {
      void this.activate(Boolean(navigation), navigation?.timeZoneHint);
    }
    return () => {
      stopAddress();
      this.users = Math.max(0, this.users - 1);
      queueMicrotask(() => {
        if (this.users) return;
        this.resetReads();
        this.failureListener = null;
        void this.flushAll();
      });
    };
  }
  /** The address moved off Home: cancel this session's queued or in-flight Home work (responses are fenced by the generation). */
  private leaveHome() {
    this.queuedActivation = null;
    this.resetReads();
  }
  private onHome(): boolean {
    return this.homeAddress?.isHome() ?? false;
  }
  visibilityChanged() {
    this.visible = document.visibilityState !== 'hidden';
    if (!this.visible) {
      this.resetReads();
      void this.flushAll();
    } else {
      // Visibility restoration is not ENTRY, browser hint authority or a provider dispatch.
      this.publish({ active: this.users > 0 });
      if (this.recoveryEnded) {
         
        this.recoveryEnded = false;
        this.stoppedAttempt = null;
        this.failures.delete('read');
        this.publish({ failed: false, listSettled: false });
        this.recoverLater('visible');
      } else if (this.recovery?.spent) {
        // An interrupted recovery-owned request: one fresh readonly read, then the normal step for the state it returns.
        this.recovery.spent = false;
        if (this.finalExposure) this.scheduleProgress('visible');
        else this.recoverLater('visible');
      } else this.scheduleProgress('visible');
    }
  }
  retire() {
    this.resetReads();
    this.users = 0;
    this.failureListener = null;
    void this.flushAll();
    this.replyStores.clear();
    this.publish({ view: null, drafts: new Map() });
  }

  /** Genuine Home mount/nav activation; only a second explicit waiting-state gesture supplies a hint. */
  activate = (gesture: boolean, capturedHint?: string | null): Promise<void> => {
    const waiting = this.snapshot.view?.readiness === 'waiting_for_zone';
    const parsedHint = gesture && waiting && capturedHint === undefined
      ? timeZoneHintSchema.safeParse(Intl.DateTimeFormat().resolvedOptions().timeZone) : null;
    const hint = gesture && waiting ? capturedHint ?? (parsedHint?.success ? parsedHint.data : null) : null;
    if (this.flight) {
      if (!gesture) return this.flight;
      if (this.queuedActivation) return this.queuedActivation;
      const generation = this.generation;
      const previous = this.flight;
      const queued = previous.then(() => {
        if (!this.users || !this.visible || generation !== this.generation) return;
        this.queuedActivation = null;
        return this.activate(true, hint);
      }).finally(() => { if (this.queuedActivation === queued) this.queuedActivation = null; });
      this.queuedActivation = queued;
      return queued;
    }
    if (!this.users || !this.visible || !this.onHome()) return Promise.resolve();
    this.resetReads();
    for (const record of this.refs.values()) record.preserveOriginal = false;
    for (const card of this.snapshot.view?.cards ?? []) {
      if (card.preparation.kind !== 'reply' || !card.post.id) continue;
      const original = this.replyStores.get(card.preparation.draftRefId)?.get(card.post.id)?.attempt;
      const record = this.refs.get(card.preparation.draftRefId);
      if (original && record) {
        record.preserveOriginal = true;
        record.value = { ...record.value, text: original.request.text };
      }
    }
    for (const record of this.refs.values()) {
      if (record.value.state === 'hydrated' && !record.preserveOriginal) record.value = { ...record.value, state: 'unhydrated' };
      else if (record.preserveOriginal && record.value.actualRevision !== null && record.value.state === 'unhydrated') {
        record.value = { ...record.value, state: 'hydrated' };
      }
    }
    this.draftChanged();
    if (gesture) this.failures.delete('read');
    const generation = this.generation;
    const signal = this.readAbort.signal;
    this.stoppedAttempt = null;
    this.continuation = null;
     
    this.clearRecovery();
    this.recoveryEnded = false;
    this.finalFromRecovery = false;
    this.finalExposure = null;
    this.finalAttempted = false;
    this.progressErrors = 0;
    this.publish({ busy: true, active: true, failed: false, notConnected: false, reconnectRequired: false,
      listSettled: false, continuing: false, activation: this.snapshot.activation + 1 });
    const operation = (async () => {
      try {
        const next = await deadlined(signal, s => this.client.enter(hint ? { timeZoneHint: hint } : {}, s));
        this.apply(next, generation);
        this.failures.delete('read');
      } catch (error) {
        if (signal.aborted || generation !== this.generation) return;
        if (error instanceof HomeDeadlineError) { this.recoverLater('entry-deadline'); return; }
        this.privateFailure(error);
        if (notConnectedError(error)) this.publish({ failed: false, notConnected: true });
        else if (reconnectRequiredError(error)) this.publish({ failed: false, reconnectRequired: true });
        else {
          this.publish({ failed: true });
          this.failed('read');
        }
      } finally {
        if (generation === this.generation) this.publish({ busy: false });
      }
    })();
    this.flight = operation;
    void operation.finally(() => {
      if (this.flight === operation) this.flight = null;
      if (generation === this.generation) this.scheduleProgress();
    });
    return operation;
  };
  private privateFailure(error: unknown) {
    if (error instanceof HomeRequestError && (error.status === 401 || error.status === 403)) {
      this.refs.clear();
      this.replyStores.clear();
      this.clearRecovery();
      this.finalExposure = null;
      this.finalAttempted = true;
      this.publish({ view: null, drafts: new Map(), continuing: false, listSettled: true });
      this.resetReads();
    }
  }
  private stopProgress(attemptId: string) {
    this.stoppedAttempt = attemptId;
    clearTimeout(this.progressTimer ?? undefined);
    this.progressTimer = null;
     
    const unexposedOwner = this.recovery !== null && (this.snapshot.view?.cards.length ?? 0) === 0;
    if (unexposedOwner) this.endRecovery();
    else this.clearRecovery();
    this.reconciliation = false;
    if (!this.finalAttempted && !unexposedOwner) this.finalExposure = attemptId;
    this.publish({ continuing: false, listSettled: true });
  }
  /** 404 recovery stays readonly: a missing attempt is not permission for another exposing POST. */
  private async recoverMissingAttempt(attemptId: string, generation: number, signal: AbortSignal) {
    this.finalExposure = null;
    this.finalAttempted = true;
    this.stopProgress(attemptId);
    try { this.apply(await this.client.read(signal), generation); }
    catch (error) {
      if (signal.aborted || generation !== this.generation) return;
      this.privateFailure(error);
      if (!this.failures.has('progress')) this.failed('read');
    }
  }
  /** Once per eligible episode, through the full existing reconciliation/exposure path, never ENTRY or retry. */
  private reconcileFinal(): Promise<void> {
    if (this.flight || !this.finalExposure || this.finalAttempted || !this.users || !this.visible) return this.flight ?? Promise.resolve();
    const attemptId = this.finalExposure;
    if (this.snapshot.view?.attempt?.attemptId !== attemptId) { this.finalExposure = null; return Promise.resolve(); }
    const generation = this.generation;
    const activation = this.snapshot.activation;
    const signal = this.readAbort.signal;
     
    const owned = this.finalFromRecovery && this.recovery !== null;
    // Consume before await. Even an abort on hide cannot resend this operation on visible return.
    this.finalExposure = null;
    this.finalFromRecovery = false;
    this.finalAttempted = true;
    this.publish(owned ? { busy: true, listSettled: false, continuing: false } : { listSettled: true, continuing: false });
    const operation = (async () => {
      try {
        const next = await deadlined(signal, s => this.client.prepare({ attemptId }, s));
        if (signal.aborted || generation !== this.generation || activation !== this.snapshot.activation
          || this.snapshot.view?.attempt?.attemptId !== attemptId || next.attempt?.attemptId !== attemptId) return;
        this.apply(next, generation);
      } catch (error) {
        if (signal.aborted || generation !== this.generation || activation !== this.snapshot.activation
          || this.snapshot.view?.attempt?.attemptId !== attemptId) return;
        if (owned) {
          this.privateFailure(error);
          if (generation === this.generation) {
            // A known HTTP error or the request's own deadline ends the owner at once: the existing failed-read state.
            if (error instanceof HomeRequestError || error instanceof HomeDeadlineError) this.endRecovery();
            // An unknown outcome keeps the bounded readonly owner; its next 5 s read decides between cards and the window end.
            else if (this.recovery) this.recovery.spent = true;
          }
        } else if (error instanceof HomeRequestError && error.status === 404) await this.recoverMissingAttempt(attemptId, generation, signal);
        else {
          this.privateFailure(error);
          if (generation !== this.generation) this.publish({ failed: true });
          this.failed('progress');
        }
      }
    })();
    this.flight = operation;
    void operation.finally(() => {
      if (this.flight === operation) this.flight = null;
      if (owned && generation === this.generation && !this.recoveryEnded) {
        this.publish({ busy: false });
        this.scheduleProgress();
      }
    });
    return operation;
  }
   
  private recoverLater(guard: HomeRecoverGuard) {
    if (this.recoveryEnded || !this.users || !this.visible || !this.snapshot.active || !this.onHome()) return;
    const now = Date.now();
    if (!this.recovery) this.recovery = { guard, until: now + RECOVERY_WINDOW_MS, spent: false };
    const { until } = this.recovery;
    if (now >= until) { this.expireRecovery(); return; }
    clearTimeout(this.recoveryExpiry ?? undefined);
    this.recoveryExpiry = setTimeout(() => this.expireRecovery(), until - now);
    clearTimeout(this.progressTimer ?? undefined);
    this.publish({ continuing: true });
    this.progressTimer = setTimeout(() => { this.progressTimer = null; void this.recoverRead(); }, Math.min(PROGRESS_MS, until - now));
  }
  /** Closes the recovery owner: an admitted attempt or a settled list has taken over. */
  private clearRecovery() {
    this.recovery = null;
    clearTimeout(this.recoveryExpiry ?? undefined);
    this.recoveryExpiry = null;
  }
  /** The absolute owner deadline: abort and invalidate any recovery-owned request, then enter the failed-read state once. */
  private expireRecovery() {
    this.recoveryExpiry = null;
    if (!this.recovery || this.recoveryEnded) return;
    this.resetReads();
    this.finalExposure = null;
    this.finalFromRecovery = false;
    this.publish({ active: this.users > 0 && this.visible });
    this.endRecovery();
  }
  private endRecovery() {
    this.clearRecovery();
    this.recoveryEnded = true;
    this.publish({ continuing: false, failed: true, busy: false });
    this.failed('read');
  }
  private recoverRead() {
    if (this.flight || !this.recovery || this.recoveryEnded || !this.users || !this.visible || !this.snapshot.active || !this.onHome()) return;
    // The absolute deadline wins over a read that is only now being dispatched.
    if (Date.now() >= this.recovery.until) { this.expireRecovery(); return; }
    const generation = this.generation;
    const signal = this.readAbort.signal;
    const guard = this.recovery.guard;
    const operation = (async () => {
      try {
        const next = await deadlined(signal, s => this.client.read(s, guard));
        if (signal.aborted || generation !== this.generation) return;
        this.apply(next, generation, true);
      } catch (error) {
        // A failed or timed-out read keeps the owner: the finally below schedules the next bounded read.
        if (signal.aborted || generation !== this.generation) return;
        this.privateFailure(error);
        if (this.recovery) this.recovery.spent = true;
      }
    })();
    this.flight = operation;
    void operation.finally(() => {
      if (this.flight === operation) this.flight = null;
      if (generation === this.generation) this.scheduleProgress(guard);
    });
  }
  private scheduleProgress(guard: HomeRecoverGuard = 'unavailable') {
    if (this.progressTimer || this.flight || !this.users || !this.visible) return;
    if (this.finalExposure) { void this.reconcileFinal(); return; }
    if (this.snapshot.listSettled) { this.clearRecovery(); return; }
    if (this.stoppedAttempt !== null) return;
    const view = this.snapshot.view;
    if (!view?.attempt || view.readiness !== 'available') {
      if (this.recovery || homeListLoading(this.snapshot)) this.recoverLater(guard);
      return;
    }
    const attemptId = view.attempt.attemptId;
    if (!homeHasWork(view) && !view.attempt.pending) {
       
      if (this.recovery) this.recoverLater(guard);
      return;
    }
    if (this.recovery && this.admission?.attemptId === attemptId) {
      // (b) The admission-backed scheduler takes over: bounded by the existing admission deadline (never renewed); the 2-minute
      // window expiry no longer applies, and the owner is released only when the list settles.
      this.recovery.until = this.admission.deadline;
      clearTimeout(this.recoveryExpiry ?? undefined);
      this.recoveryExpiry = null;
    }
    let delay = PROGRESS_MS;
    if (!homeHasWork(view)) {
      if (!view.attempt.pending) return;
      if (this.continuation?.attemptId !== attemptId) this.continuation = { attemptId, polls: 0, startedAt: Date.now() };
      const continuation = this.continuation;
      if (continuation.polls >= CONTINUATION_MAX_POLLS
        || Date.now() - continuation.startedAt >= CONTINUATION_MAX_MS) {
        this.stopProgress(attemptId);
        void this.reconcileFinal();
        return;
      }
      delay = continuationDelay(continuation.polls);
    }
    const remaining = this.admission ? this.admission.deadline - Date.now() : INVOCATION_MS;
    if (remaining <= 0) { this.stopProgress(attemptId); void this.reconcileFinal(); return; }
    this.publish({ continuing: true });
    this.progressTimer = setTimeout(() => { this.progressTimer = null; void this.progress(); }, Math.min(delay, remaining));
  }
  private progress(): Promise<void> {
    if (this.flight) return this.flight;
    const attemptId = this.snapshot.view?.attempt?.attemptId;
    if (!attemptId || !this.users || !this.visible || this.stoppedAttempt !== null) return Promise.resolve();
    if (this.admission?.attemptId === attemptId && Date.now() >= this.admission.deadline) {
      this.stopProgress(attemptId);
      return this.reconcileFinal();
    }
    const work = homeHasWork(this.snapshot.view);
    if (!work && this.continuation?.attemptId === attemptId) this.continuation.polls += 1;
    const generation = this.generation;
    const signal = this.readAbort.signal;
    // The same scheduler watches the absolute deadline while a request is in flight.
    if (this.admission?.attemptId === attemptId) this.progressTimer = setTimeout(() => {
      this.resetReads();
      this.stopProgress(attemptId);
      this.publish({ active: this.users > 0 && this.visible });
      void this.reconcileFinal();
    }, Math.max(0, this.admission.deadline - Date.now()));
    const operation = (async () => {
      try {
        const next = await deadlined(signal, s => this.client.prepare({ attemptId }, s));
        if (signal.aborted || generation !== this.generation || this.snapshot.view?.attempt?.attemptId !== attemptId
          || next.attempt?.attemptId !== attemptId) return;
        this.progressErrors = 0;
        this.apply(next, generation);
      } catch (error) {
        if (signal.aborted || generation !== this.generation) return;
        if (error instanceof HomeDeadlineError) { if (this.recovery) this.recovery.spent = true; return; }
        if (error instanceof HomeRequestError && error.status === 404) await this.recoverMissingAttempt(attemptId, generation, signal);
        else {
          this.privateFailure(error);
          this.failed('progress');
          if (generation !== this.generation) { this.publish({ failed: true }); return; }
          this.progressErrors += 1;
          if (!work || this.progressErrors >= 3) this.stopProgress(attemptId);
        }
      }
    })();
    this.flight = operation;
    void operation.finally(() => {
      if (generation !== this.generation) return;
      clearTimeout(this.progressTimer ?? undefined);
      this.progressTimer = null;
      if (this.flight === operation) this.flight = null;
      if (this.reconciliation && !this.stoppedAttempt && !this.snapshot.listSettled) { this.reconciliation = false; void this.progress(); }
      else this.scheduleProgress();
    });
    return operation;
  }
  nativeSucceeded = (activation: number) => {
    if (activation !== this.snapshot.activation || !this.users || !this.visible || !this.snapshot.view?.attempt || this.stoppedAttempt) return;
    if (this.flight) this.reconciliation = true;
    else {
      clearTimeout(this.progressTimer ?? undefined);
      this.progressTimer = null;
      void this.progress();
    }
  };
  retry = (): Promise<void> => {
    if (this.snapshot.busy) return this.flight ?? Promise.resolve();
    const attemptId = this.snapshot.view?.attempt?.attemptId;
    if (!attemptId || !this.users || !this.visible || !this.snapshot.view?.sources.some(source => source.retryable)) return Promise.resolve();
    const previous = this.flight;
    const generation = this.generation;
    const signal = this.readAbort.signal;
    this.failures.delete('read');
    this.publish({ busy: true, failed: false });
    const operation = (async () => {
      try {
        if (previous) await previous;
        if (signal.aborted || generation !== this.generation || !this.users || !this.visible
          || !this.snapshot.view?.sources.some(source => source.retryable)) return;
        if (this.snapshot.view?.attempt?.attemptId !== attemptId) return;
        const next = await this.client.prepare({ attemptId, retry: true }, signal);
        if (signal.aborted || generation !== this.generation) return;
        if (next.attempt?.pending) {
          this.stoppedAttempt = null;
          this.continuation = null;
          this.finalExposure = null;
          this.finalAttempted = false;
          this.progressErrors = 0;
          this.admission = { attemptId: next.attempt.attemptId, deadline: Date.now() + INVOCATION_MS };
          this.publish({ listSettled: false, continuing: true });
        }
        this.apply(next, generation);
        this.failures.delete('read');
      }
      catch (error) {
        if (!signal.aborted && generation === this.generation) {
          this.privateFailure(error);
          this.clearRecovery();
          this.publish({ listSettled: true, continuing: false, failed: true });
          this.failed('read');
        }
      }
      finally { if (generation === this.generation) this.publish({ busy: false }); }
    })();
    this.flight = operation;
    void operation.finally(() => { if (this.flight === operation) this.flight = null; this.scheduleProgress(); });
    return operation;
  };
  dismiss = async (card: HomeCardView): Promise<boolean> => {
    if (!this.users || !this.visible || this.snapshot.dismissing.has(card.cardId)) return false;
    const generation = this.generation;
    const signal = this.readAbort.signal;
    this.publish({ dismissing: new Set(this.snapshot.dismissing).add(card.cardId) });
    try {
      const view = await this.client.dismiss(card.cardId, { action: 'dismiss', kind: card.kind, revision: card.revision });
      this.apply(view, generation);
      return generation === this.generation && this.users > 0;
    } catch (error) {
      if (signal.aborted || generation !== this.generation) return false;
      if (error instanceof HomeRequestError && error.status === 409) {
        try { this.apply(await this.client.read(signal), generation); }
        catch (readError) { this.privateFailure(readError); this.failed('read'); }
      } else this.privateFailure(error);
      if (this.users && this.visible) this.failureListener?.('dismiss');
      return false;
    } finally {
      const dismissing = new Set(this.snapshot.dismissing);
      dismissing.delete(card.cardId);
      this.publish({ dismissing });
    }
  };

  private ref(id: string, seed: string | null): DraftRecord {
    let record = this.refs.get(id);
    if (!record) {
      record = { value: { state: 'unhydrated', actualRevision: null, baseline: null, text: seed ?? '', userTouched: false, editSequence: 0, readFailed: false }, read: null, write: null, timer: null, preserveOriginal: false, readActivation: -1, readSeed: null };
      this.refs.set(id, record);
    }
    return record;
  }
  hydrate = (id: string, seed: string | null, preserveOriginal = false): Promise<void> => {
    if (!this.users || !this.visible) return Promise.resolve();
    const record = this.ref(id, seed);
    record.preserveOriginal = preserveOriginal;
    if (preserveOriginal) {
      record.value = { ...record.value, text: seed ?? record.value.text };
    }
    if (record.read) {
      if (record.readActivation === this.snapshot.activation && record.readSeed === seed) return record.read;
      const generation = this.generation;
      return record.read.then(() => generation === this.generation ? this.hydrate(id, seed, preserveOriginal) : undefined);
    }
    if (record.value.actualRevision !== null && !record.value.readFailed && (record.preserveOriginal
      || record.value.state === 'dirty' || record.value.state === 'saving' || record.value.state === 'conflict'
      || record.readActivation === this.snapshot.activation && record.readSeed === seed)) return Promise.resolve();
    record.readActivation = this.snapshot.activation;
    record.readSeed = seed;
    const preserveMine = record.value.state === 'dirty' || record.value.state === 'saving' || record.value.state === 'conflict';
    record.value = { ...record.value, state: 'unhydrated' };
    this.draftChanged();
    const generation = this.generation;
    const signal = this.readAbort.signal;
     
    // every earlier read has been applied, so ordering, generation checks and the failure episode stay as before.
    const fetched = this.boundedRead(async () => {
      if (signal.aborted || generation !== this.generation || !this.users || !this.visible) return null;
      return this.client.readDraft(id, signal);
    });
    const operation = this.readTail.then(async () => {
      if (signal.aborted || generation !== this.generation || !this.users || !this.visible) return;
      try {
        const result = await fetched;
        if (!result.ok) throw result.error;
        const saved = result.value;
        if (saved === null || signal.aborted || generation !== this.generation || !this.users || !this.visible) return;
        if (saved.draftRefId !== id) throw new Error('Mismatched Home draft reference');
        const keepMine = preserveMine || record.preserveOriginal;
        const userTouched = record.value.userTouched && (keepMine || record.value.text === saved.text);
        record.value = { ...record.value, actualRevision: saved.revision, baseline: saved.text, readFailed: false,
          text: keepMine ? record.value.text : saved.text, userTouched,
          state: keepMine && userTouched && record.value.text !== saved.text ? 'dirty' : 'hydrated' };
        this.failures.delete(`draft:${id}`);
        this.draftChanged();
      } catch (error) {
        if (!signal.aborted && generation === this.generation) {
          record.value = { ...record.value, readFailed: true };
          this.privateFailure(error);
          this.draftChanged();
          this.failed('draft', `draft:${id}`);
        }
      }
    });
    record.read = operation;
    this.readTail = operation.catch(() => {});
    void operation.finally(() => { if (record.read === operation) record.read = null; });
    return operation;
  };
  /** Runs `read` once a concurrency slot is free; settles to a result object so a queued rejection is never unhandled. */
  private async boundedRead<T>(read: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
    if (this.readSlots < HOME_DRAFT_READ_CONCURRENCY) this.readSlots += 1;
    else {
      const slot = Promise.withResolvers<void>();
      this.readWaiters.push(slot.resolve);
      await slot.promise;
    }
    try { return { ok: true, value: await read() }; }
    catch (error) { return { ok: false, error }; }
    finally {
      const next = this.readWaiters.shift();
      if (next) next(); else this.readSlots -= 1;
    }
  }
  retryDrafts = async (): Promise<void> => {
    if (!this.users || !this.visible) return;
    await Promise.all([...this.refs].map(([id, record]) => {
      if (!record.value.readFailed && !this.failures.has(`draft:${id}`)) return undefined;
      this.failures.delete(`draft:${id}`);
      return record.value.readFailed ? this.hydrate(id, record.value.text, record.preserveOriginal) : this.flush(id).catch(() => { /* The save failure re-raises its own toast. */ });
    }));
  };
  edit = (id: string, text: string) => {
    const record = this.refs.get(id);
    if (!record || record.value.actualRevision === null || record.value.state === 'unhydrated' || !this.users || !this.visible) return;
    record.value = { ...record.value, text, userTouched: true, editSequence: record.value.editSequence + 1,
      state: record.value.state === 'conflict' ? 'conflict' : 'dirty' };
    clearTimeout(record.timer ?? undefined);
    if (record.value.state !== 'conflict') record.timer = setTimeout(() => {
      record.timer = null;
      void this.flush(id).catch(() => { /* The original failure episode already owns its toast. */ });
    }, SAVE_MS);
    this.draftChanged();
  };
  flush = (id: string, reportFailure = true): Promise<void> => {
    const record = this.refs.get(id);
    if (!record || record.value.actualRevision === null) return Promise.reject(new Error('Home draft not hydrated'));
    clearTimeout(record.timer ?? undefined);
    record.timer = null;
    if (record.write) return record.write.then(() => this.flush(id, reportFailure));
    if (record.value.state === 'conflict') return Promise.reject(new Error('Home draft conflict'));
    if (!record.value.userTouched || record.value.state === 'hydrated') return Promise.resolve();
    const captured = record.value;
    record.value = { ...captured, state: 'saving' };
    this.draftChanged();
    const operation = (async () => {
      try {
        const saved = await this.client.saveDraft(id, { revision: captured.actualRevision!, text: captured.text });
        if (saved.draftRefId !== id) throw new Error('Mismatched Home draft reference');
        record.value = { ...record.value, actualRevision: saved.revision, baseline: saved.text,
          state: record.value.editSequence === captured.editSequence ? 'hydrated' : 'dirty' };
        this.failures.delete(`draft:${id}`);
      } catch (error) {
        record.value = { ...record.value, state: 'dirty' };
        if (error instanceof HomeRequestError && error.status === 409) {
          record.value = { ...record.value, state: 'conflict' };
          // One readonly reconciliation preserves mine, including an intentional empty string.
          try {
            const latest = await this.client.readDraft(id, new AbortController().signal);
            if (latest.draftRefId === id) record.value = { ...record.value, actualRevision: latest.revision, baseline: latest.text };
          } catch { /* Failed reconciliation cannot authorize an overwrite. */ }
          if (reportFailure) this.failed('conflict', `draft:${id}`);
        } else if (reportFailure) this.failed('draft', `draft:${id}`);
        throw error;
      } finally { this.draftChanged(); }
    })();
    record.write = operation;
    void operation.then(() => { if (record.write === operation) record.write = null; }, () => { if (record.write === operation) record.write = null; });
    return operation;
  };
  private async flushAll() {
    await Promise.allSettled([...this.refs].filter(([, record]) => record.value.userTouched && record.value.actualRevision !== null).map(([id]) => this.flush(id)));
  }
  beforeAction = async (id: string, text: string): Promise<void> => {
    const generation = this.generation;
    const current = this.refs.get(id);
    // A second explicit action may reapply mine against the actual revision read after 409.
    // No timer or visibility transition resolves a conflict.
    if (current?.value.state === 'conflict') {
      current.value = { ...current.value, state: 'dirty' };
      this.draftChanged();
    }
    await this.flush(id, false);
    const record = this.refs.get(id);
    const view = this.snapshot.view;
    const currentRef = view?.readiness === 'available' && view.cards.some(card => card.status === 'active'
      && (card.preparation.kind === 'reply' ? card.preparation.draftRefId === id
        : card.preparation.variants.some(variant => variant.draftRefId === id)));
    if (!this.users || !this.visible || generation !== this.generation || !record || record.value.text !== text
      || !currentRef || record.value.state !== 'hydrated') throw new Error('Home action changed while saving');
  };
}

/** Identity props come from the verified dashboard page, never a Home response or browser assertion. */
export function useHome({ authUserId, activeProjectId, navigationActivation = null, client, onFailure, homeAddress }: {
  authUserId: string; activeProjectId: string; navigationActivation?: HomeNavigationActivation | null; client?: HomeClient; onFailure(kind: HomeFailure): void;
  /** The shell's live address (one stable object per shell): the entry is issued only while it names Home. */
  homeAddress: HomeAddress;
}) {
  const session = useMemo(() => {
    const transport = client ?? createHomeClient();
    if (typeof window === 'undefined') return new HomeSession(authUserId, activeProjectId, transport);
    const key = JSON.stringify([authUserId, activeProjectId]);
    let current = sessions.get(key);
    if (!current) { current = new HomeSession(authUserId, activeProjectId, transport); sessions.set(key, current); }
    return current;
  }, [authUserId, activeProjectId, client]);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  useEffect(() => {
    for (const [key, current] of sessions) {
      if (current.userId === authUserId) continue;
      current.retire();
      sessions.delete(key);
    }
  }, [authUserId]);
  useEffect(() => session.attach(onFailure, navigationActivation, homeAddress), [session, onFailure, navigationActivation, homeAddress]);
  useEffect(() => {
    const changed = () => session.visibilityChanged();
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, [session]);
  const activate = useCallback(() => session.activate(true), [session]);
  const nativeSucceeded = useCallback(() => session.nativeSucceeded(snapshot.activation), [session, snapshot.activation]);
  return { ...snapshot, replyDraftsFor: session.replyDraftsFor, activate, retry: session.retry, retryDrafts: session.retryDrafts,
    dismiss: session.dismiss, hydrate: session.hydrate, edit: session.edit, flush: session.flush, beforeAction: session.beforeAction, nativeSucceeded };
}
export type HomeController = HomeSnapshot & {
  replyDraftsFor(draftRefId: string): ReplyDrafts;
  activate(): Promise<void>;
  retry(): Promise<void>;
  retryDrafts(): Promise<void>;
  dismiss(card: HomeCardView): Promise<boolean>;
  hydrate(id: string, seed: string | null, preserveOriginal?: boolean): Promise<void>;
  edit(id: string, text: string): void;
  flush(id: string): Promise<void>;
  beforeAction(id: string, text: string): Promise<void>;
  nativeSucceeded(): void;
};
