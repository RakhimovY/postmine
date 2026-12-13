'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import type { Creator, Status } from '@/lib/onboarding/types';
import { detectExtension } from '@/lib/extension-presence';
import { zoneOffsetMinutes } from '@/lib/posts/schedule-time';
import { timeZoneHintSchema } from '@/lib/home/contract';
import type { VoiceState } from '@/lib/tone/writer';
import { queueClient } from '@/components/dash/queue/queue-client';
import { track, trackOnce } from '@/lib/analytics';

/** A failed onboarding request. `code` is the server's safe `{error}` code; the generic code when the body has none. */
export class OnboardingRequestError extends Error {
  constructor(public readonly code: string) { super(code); }
}
/** The safe code of a failed onboarding request, for `onboarding_step_failed`. */
export function requestErrorCode(error: unknown): string {
  return error instanceof OnboardingRequestError ? error.code : 'onboarding_request_failed';
}
export async function onboardingRequest<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/onboarding${path}`, body === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) {
    const failed = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new OnboardingRequestError(typeof failed?.error === 'string' ? failed.error : 'onboarding_request_failed');
  }
  return response.json() as Promise<T>;
}

function profileValue(status: Status | null): string {
  if (!status || status.profile.state === 'skipped') return '';
  if (status.profile.state === 'confirmed') return status.profile.aboutMe;
  return status.profile.draft.status === 'ready' ? status.profile.draft.text : '';
}

function homeEntryReady(status: Status | null): boolean {
  return Boolean(status && !status.completedAt && status.votes.length >= 6
    && (status.profile.state === 'confirmed' || status.profile.state === 'skipped')
    && status.interests.final?.length
    && ['complete', 'partial', 'unavailable'].includes(status.corpus.status));
}

/** Preserve an interacting row's position and lifetime until focus leaves the group. */
export function reconcileCandidates(previous: Creator[], next: Creator[], interacting: boolean): Creator[] {
  if (!interacting) return next;
  const byId = new Map(next.map((creator) => [creator.id, creator]));
  const seen = new Set(previous.map((creator) => creator.id));
  return [...previous.map((creator) => byId.get(creator.id) ?? creator), ...next.filter((creator) => !seen.has(creator.id))];
}

type Step = Status['step'] | 'product' | 'extension';
/** Back is local: the product step sits between Profile and Creators on the client only. */
const BACK_STEP: Partial<Record<Step, Step>> = { extension: 'creators', creators: 'product', product: 'profile' };
type Busy = 'vote' | 'profile' | 'creators' | 'complete' | null;
 
const CREATORS_POLL_MS = 5_000;

export function useOnboardingFlow(initial: Status | null, extensionUrl: string | null) {
  const t = useTranslations('onboarding');
  const [status, setStatus] = useState(initial);
  const statusRef = useRef(initial);
  const [step, setStep] = useState<Step>(initial?.step ?? 'writing_dna');
  const [busy, setBusy] = useState<Busy>(null);
  const lock = useRef(false);
  const readEpoch = useRef(0);
  const backgroundSequence = useRef(0);
  const appliedBackgroundSequence = useRef(0);
  const actionSequence = useRef(0);
  const appliedAction = useRef(0);
  const mounted = useRef(false);
  const entryStart = useRef<Promise<void> | null>(null);
  const homePrepareStarted = useRef(false);
  const entryReady = useRef(false);
  const reading = useRef(false);
  const resuming = useRef(false);
  const resume = useRef<() => void>(() => {});
  const retryLock = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const [profile, setProfile] = useState(() => profileValue(initial));
  const dirty = useRef(false);
  const [selected, setSelected] = useState<Creator[]>(initial?.selectedCreators ?? []);
  const selectedRef = useRef(initial?.selectedCreators ?? []);
  const savedSelection = useRef<string | null>(null);
  const [candidates, setCandidates] = useState<Creator[]>([]);
  const latestCandidates = useRef<Creator[]>([]);
  const interacting = useRef(false);
  const [candidatesLoaded, setCandidatesLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const episodes = useRef(new Set<string>());
  const corpus = useRef(initial?.corpus.status);
  const resumeEdge = useRef(0);
  const failure = useCallback((kind: string, explicit = false) => {
    if (explicit || !episodes.current.has(kind)) notify({ type: 'error', title: t('error'), id: `onboarding-${kind}` });
    episodes.current.add(kind);
  }, [t]);

  const accept = useCallback((next: Status, navigate = false) => {
    const previous = corpus.current;
    corpus.current = next.corpus.status;
    if ((previous === 'not_started' || previous === 'collecting')
      && ['complete', 'partial', 'unavailable'].includes(next.corpus.status)
      && [next.interests.status, next.profile.draft.status, next.candidates.status].includes('pending')) {
      resumeEdge.current += 1;
      queueMicrotask(() => resume.current());
    }
    statusRef.current = next;
    setStatus(next);
    setLoadFailed(false);
    if (!dirty.current) setProfile(profileValue(next));
    if (navigate) setStep(next.step);
    if (next.deck.status === 'unavailable') failure('deck');
    else episodes.current.delete('deck');
  }, [failure]);

  const snapshot = useCallback(async (path: string, body?: object) => {
    const epoch = readEpoch.current;
    const sequence = ++backgroundSequence.current;
    const next = await onboardingRequest<Status>(path, body);
    if (!mounted.current || epoch !== readEpoch.current || sequence <= appliedBackgroundSequence.current) return;
    appliedBackgroundSequence.current = sequence;
    accept(next);
    // Back remains an intentional local view; background reads only advance DNA.
    setStep((current) => current === 'writing_dna' ? next.step : current);
  }, [accept]);

   
  const stepRef = useRef(step);
  useEffect(() => { stepRef.current = step; }, [step]);
  const start = useCallback(async (explicit = false) => {
    try {
      await snapshot('/start', explicit ? { retry: true } : {});
      episodes.current.delete('load');
    } catch (error) {
      if (mounted.current) { setLoadFailed(true); failure('load', explicit); }
      if (explicit) track('onboarding_step_failed', { feature: 'onboarding', step_id: stepRef.current, error_code: requestErrorCode(error) });
    }
  }, [failure, snapshot]);

  const loadCandidates = useCallback(async () => {
    const result = await onboardingRequest<{ candidates: Creator[] }>('/creators');
    if (!mounted.current) return;
    latestCandidates.current = result.candidates;
    setCandidates((previous) => reconcileCandidates(previous, result.candidates, interacting.current));
    setCandidatesLoaded(true);
    episodes.current.delete('candidates');
  }, []);

  // Once per entry, never per re-render: a Back re-entry is a new entry. `resumed` marks the load's own step when saved progress put the user there.
  const viewed = useRef<Step | null>(null);
  const entries = useRef(0);
  const mountId = useId();
  const resumedAtLoad = useRef(Boolean(initial && (initial.votes.length > 0 || initial.step !== 'writing_dna')));
  useEffect(() => {
    if (viewed.current === step || step === 'complete') return;
    viewed.current = step;
    entries.current += 1;
    trackOnce(`onboarding-viewed:${mountId}:${step}:${entries.current}`, 'onboarding_step_viewed',
      { feature: 'onboarding', step_id: step, ...(entries.current === 1 && resumedAtLoad.current ? { resumed: true } : {}) });
  }, [step, mountId]);
  const wakePolling = useRef<(delay: number) => void>(() => {});
  useEffect(() => { if (step === 'creators') wakePolling.current(0); }, [step]);
  // POST is the resume trigger. GET observes only; it never restarts an ended branch.
  useEffect(() => {
    mounted.current = true;
    let timer: number | undefined;
    let cancelled = false;
    async function resumeStarts() {
      if (cancelled || !entryReady.current || resuming.current) return;
      resuming.current = true;
      try {
        while (!cancelled && resumeEdge.current > 0) {
          resumeEdge.current -= 1;
          await start();
        }
      } finally { resuming.current = false; }
    }
    resume.current = () => void resumeStarts();
     
    const schedule = (delay: number) => {
      window.clearTimeout(timer);
      timer = undefined;
      if (!cancelled && !document.hidden) timer = window.setTimeout(() => void read(), delay);
    };
    async function read() {
      window.clearTimeout(timer);
      if (cancelled || !entryReady.current || statusRef.current?.completedAt || stepRef.current === 'extension' || stepRef.current === 'complete' || reading.current) return;
      reading.current = true;
      try {
        await snapshot('');
        if (!cancelled) await loadCandidates();
        episodes.current.delete('load');
      } catch {
        if (!cancelled) failure('load');
      } finally {
        reading.current = false;
        schedule(CREATORS_POLL_MS);
      }
    }
    async function enter() {
      if (statusRef.current?.completedAt) return;
      await (entryStart.current ??= start().finally(() => { entryReady.current = true; }));
      if (!cancelled) { void resumeStarts(); void read(); }
    }
    void enter();
    const onFocus = () => { void resumeStarts(); void read(); };
     
    const onVisibility = () => schedule(CREATORS_POLL_MS);
    wakePolling.current = schedule;
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true; mounted.current = false; clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [failure, loadCandidates, snapshot, start]);

   
  const zoneSaved = useRef<Promise<void> | null>(null);
  useEffect(() => {
    zoneSaved.current = queueClient.ensure(Intl.DateTimeFormat().resolvedOptions().timeZone).then(() => {}, () => {});
  }, []);
  const canPrepareHome = homeEntryReady(status);
  useEffect(() => {
    if (!canPrepareHome || homePrepareStarted.current) return;
    const hint = timeZoneHintSchema.safeParse(Intl.DateTimeFormat().resolvedOptions().timeZone);
    if (!hint.success) return;
    const timeZoneHint = hint.data;
    const controller = new AbortController();
    let cancelled = false;
    let timer: number | undefined;
    const mayStart = () => {
      if (cancelled || homePrepareStarted.current || !homeEntryReady(statusRef.current)) return false;
      const now = Date.now();
      const offset = zoneOffsetMinutes(now, timeZoneHint);
      if (offset === null) return false;
      const wall = new Date(now + offset * 60_000);
      return wall.getUTCHours() * 60 + wall.getUTCMinutes() < 24 * 60 - 10;
    };
    async function pollVoice() {
      if (!mayStart()) return;
      try {
        const response = await fetch('/api/onboarding/voice-state', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('voice_read_failed');
        const { voiceState } = await response.json() as { voiceState?: VoiceState };
        if (mayStart() && (voiceState === 'ready' || voiceState === 'insufficient' || voiceState === 'failed')) {
          homePrepareStarted.current = true;
          // Only voice reads are abortable; this ENTRY survives completion/unmount through server after().
          void onboardingRequest<{ admitted: boolean }>('/home-prepare', { timeZoneHint }).catch(() => {});
        }
      } catch { /* A failed voice read remains pending until the next regular poll. */ }
      if (mayStart()) timer = window.setTimeout(() => void pollVoice(), 5_000);
    }
    void pollVoice();
    return () => { cancelled = true; controller.abort(); window.clearTimeout(timer); };
  }, [canPrepareHome]);

  const mutate = async (path: string, body: object, navigate = false) => {
    const id = ++actionSequence.current;
    const next = await onboardingRequest<Status>(path, body);
    // Only this action's identity consumes its acknowledgement. Background responses
    // cannot invalidate it; the epoch changes only after acknowledged foreground progress.
    if (!mounted.current || id <= appliedAction.current) return null;
    appliedAction.current = id;
    accept(next, navigate);
    readEpoch.current += 1;
    return next;
  };

  const action = async (kind: Exclude<Busy, null>, operation: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(kind);
    try { await operation(); } catch (error) {
      failure(kind, true);
      track('onboarding_step_failed', { feature: 'onboarding', step_id: stepRef.current, error_code: requestErrorCode(error) });
    } finally { lock.current = false; setBusy(null); }
  };
  const vote = (postId: string, liked: boolean) => action('vote', async () => {
    const current = statusRef.current;
    const card = current?.deck.cards.find((item) => !current.votes.some((vote) => vote.postId === item.postId));
    if (!card || card.postId !== postId) return;
    const next = await mutate('/swipes', { postId, liked }, true);
    if (next?.votes.length === 6) track('onboarding_step_completed', { feature: 'onboarding', step_id: 'writing_dna', result: 'ok' });
  });
  const saveProfile = () => action('profile', async () => {
    const text = profile.trim();
    if (text.length > 500) return;
    const next = await mutate('/profile', text ? { aboutMe: text } : { skip: true }, true);
    if (!next) return;
    if (text) track('onboarding_step_completed', { feature: 'onboarding', step_id: 'profile', result: 'ok' });
    else track('onboarding_step_skipped', { feature: 'onboarding', step_id: 'profile' });
    setProfile(next.profile.state === 'confirmed' ? next.profile.aboutMe : '');
    setStep('product');
  });
  const finish = async () => {
     
    await zoneSaved.current;
    return Boolean(await mutate('/complete', {}, true));
  };
  const saveCreators = (skip = false) => action('creators', async () => {
    const choices = skip ? [] : selectedRef.current;
    const signature = JSON.stringify(choices.map((creator) => creator.id));
    if (savedSelection.current !== signature) {
      const next = await mutate('/creators', { creatorIds: choices.map((creator) => creator.id) });
      if (!next) return;
      selectedRef.current = next.selectedCreators;
      setSelected(next.selectedCreators);
      savedSelection.current = signature;
    }
    if (choices.length) track('onboarding_step_completed', { feature: 'onboarding', step_id: 'creators', result: 'ok', creator_count: choices.length });
    else track('onboarding_step_skipped', { feature: 'onboarding', step_id: 'creators' });
    // Store URL unset: no step and no detection. Installed (detected): the step is skipped.
    if (!extensionUrl || await detectExtension()) await finish();
    else setStep('extension');
  });

  return {
    status, step, busy, retrying, profile, selected, candidates, candidatesLoaded, loadFailed, vote, saveProfile, saveCreators,
    complete: () => action('complete', async () => {
      if (await finish()) track('onboarding_step_completed', { feature: 'onboarding', step_id: 'extension', result: 'ok' });
    }),
    retry: async () => {
      if (retryLock.current) return;
      retryLock.current = true;
      setRetrying(true);
      try { await start(true); } finally { retryLock.current = false; if (mounted.current) setRetrying(false); }
    },
    back: () => {
      if (lock.current) return;
      const to = BACK_STEP[step] ?? 'profile';
      track('onboarding_step_back', { feature: 'onboarding', step_id: step, to_step_id: to });
      setStep(to);
    },
    goCreators: () => setStep('creators'),
    editProfile: (value: string) => { dirty.current = true; setProfile(value); },
    choose: (creator: Creator) => {
      if (lock.current || selectedRef.current.length >= 3 || selectedRef.current.some((item) => item.id === creator.id)) return;
      selectedRef.current = [...selectedRef.current, creator]; setSelected(selectedRef.current);
    },
    remove: (id: string) => {
      if (lock.current) return;
      selectedRef.current = selectedRef.current.filter((creator) => creator.id !== id); setSelected(selectedRef.current);
    },
    interact: (value: boolean) => {
      interacting.current = value;
      if (!value) setCandidates(latestCandidates.current);
    },
  };
}
