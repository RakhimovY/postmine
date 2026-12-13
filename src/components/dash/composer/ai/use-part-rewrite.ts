'use client';




import { useTranslations } from 'next-intl';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useAiCreditRefusalToast, type AiCreditRefusal, type InsufficientCreditsPayload } from '../../ai-credit-usage';
import { notify } from '@/lib/toast';
import { isTier } from '@/lib/ai-credits/contracts';
import { attentionAcknowledged, type ComposerPart } from '../composer-client';
import type { ComposerController } from '../use-composer';
import { acceptedResult, openOverlay, rewriteRequest, type RewriteCommand, type RewriteOverlay, type RewriteRequestBody } from './rewrite-overlay';

export type RewriteFetch = (input: string, init: RequestInit) => Promise<Response>;
/** A caller's transport for one command (the reply box's improve route); the composer route when absent. */
export type RewriteSend = (body: RewriteRequestBody) => Promise<Response>;

export interface PartRewrite {
  overlay: RewriteOverlay | null;
  running: boolean;
  /** Opens the prompt-first popover over `[start, end)` (a caret alone rewrites the whole part). */
  openPrompt(selection: { start: number; end: number } | null): void;
  run(command: RewriteCommand, send?: RewriteSend): Promise<void>;
  /** A whole-text proposal from another endpoint (Reply generate) shown with the same thinking, diff and Accept/Reject. */
  propose(send: () => Promise<Response>): Promise<void>;
  accept(): void;
  reject(): void;
  /** Closes a prompt that never ran (Escape, outside press). */
  dismiss(): void;
}

function isInsufficientCredits(body: Record<string, unknown>): body is Record<string, unknown> & InsufficientCreditsPayload {
   
  return isTier(body.tier)
    && (body.resetAt === null || typeof body.resetAt === 'string')
    && (body.cta === 'upgrade' || body.cta === 'wait');
}

/** The pending write of a Promise-returning `updatePart` (the extension's insert); null for the synchronous dashboard write. */
function pendingWrite(result: void | Promise<void>): Promise<void> | null {
  return result instanceof Promise ? result : null;
}

export function usePartRewrite(
  composer: { updatePart(partId: string, patch: { text?: string }): void | Promise<void> },
  part: Pick<ComposerPart, 'id' | 'text'>,
  fetchImpl: RewriteFetch = (input, init) => fetch(input, init),
  /** Called after a first generation into an empty part is inserted directly (no diff). */
  onInsert?: () => void,
  

  onFailure?: (response: Response | null, payload: Record<string, unknown>) => boolean,
  

  onWriteError?: (error: unknown) => boolean,
): PartRewrite {
  const t = useTranslations('dashboard.composer.ai');
  const [overlay, setOverlayState] = useState<RewriteOverlay | null>(null);
  const [refusal, setRefusal] = useState<AiCreditRefusal | null>(null);
  const overlayRef = useRef<RewriteOverlay | null>(null);
  const mounted = useRef(true);
  /** An asynchronous Accept write is pending: the diff stays up and a second Accept is ignored. */
  const pendingAccept = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    // Only the flag: React keeps the overlay STATE across StrictMode's mount -> cleanup -> mount, so nulling the ref here
    // would leave a running overlay in state with no ref to settle it (the response is then dropped as stale forever).
    return () => { mounted.current = false; };
  }, []);
  const textRef = useRef(part.text);
  const textRevision = useRef(0);
  const overlayRevision = useRef(0);
  useLayoutEffect(() => {
    if (textRef.current !== part.text) textRevision.current += 1;
    textRef.current = part.text;
  });
  useAiCreditRefusalToast(refusal);

  const setOverlay = useCallback((next: RewriteOverlay | null) => {
    overlayRef.current = next;
    setOverlayState(next);
  }, []);

  /** After a failed run the diff (if any) stays; a first run that failed closes the overlay. */
  const settleFailure = useCallback((failed: RewriteOverlay) => {
    if (overlayRef.current?.generation !== failed.generation) return;
    setOverlay(failed.candidate === null ? null : { ...failed, status: 'diff' });
  }, [setOverlay]);

  /** One AI flight over `previous`: the thinking overlay, then the diff, a refusal or a failure. */
  const perform = useCallback(async (previous: RewriteOverlay, send: () => Promise<Response>) => {
    if (previous.status === 'running') return;
    const current: RewriteOverlay = { ...previous, generation: previous.generation + 1, status: 'running' };
    const revision = textRevision.current;
    overlayRevision.current = revision;
    setOverlay(current);
    const stale = () => !mounted.current || overlayRef.current?.generation !== current.generation || textRevision.current !== revision || textRef.current !== current.liveText;
    /** The generic failure: one `failed` toast, unless the caller's hook consumed it. */
    const fail = (response: Response | null, payload: Record<string, unknown>) => {
       
      const announced = response !== null && response.status === 403 && payload.error === 'onboarding_required' && attentionAcknowledged(response);
      if (!onFailure?.(response, payload) && !announced) notify({ type: 'error', title: t('failed') });
      settleFailure(current);
    };
    let response: Response;
    let payload: Record<string, unknown>;
    try {
      response = await send();
      const parsed: unknown = await response.json().catch(() => null);
      payload = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
      if (stale()) {
        if (mounted.current && overlayRef.current?.generation === current.generation) setOverlay(null);
        return;
      }
      fail(null, {});
      return;
    }
    if (stale()) {
      // The part changed under the rewrite: its answer belongs to text that no longer exists.
      if (overlayRef.current?.generation === current.generation) setOverlay(null);
      return;
    }
    if (response.status === 402 && payload.error === 'insufficient_credits' && isInsufficientCredits(payload)) {
      setRefusal({ tier: payload.tier, resetAt: payload.resetAt, cta: payload.cta, eventId: `${part.id}:${current.generation}:${Date.now()}` });
      settleFailure(current);
      return;
    }
    const candidate = response.ok && typeof payload.text === 'string' ? acceptedResult(current, payload.text) : null;
    if (candidate === null) {
      fail(response, payload);
      return;
    }
    // A first generation into an empty part has nothing to compare against: insert it at once, no diff, no Accept/Reject.
    if (current.liveText.trim() === '') {
      setOverlay(null);
      const written = composer.updatePart(part.id, { text: candidate });
      const pending = pendingWrite(written);
      if (pending) {
        return pending.then(() => onInsert?.(), (error: unknown) => {
          if (!onWriteError?.(error)) notify({ type: 'error', title: t('failed') });
        });
      }
      onInsert?.();
      return;
    }
    setOverlay({ ...current, candidate, status: 'diff' });
  }, [composer, onFailure, onWriteError, onInsert, part.id, setOverlay, settleFailure, t]);

  const run = useCallback((command: RewriteCommand, send?: RewriteSend) => {
    const previous = overlayRef.current ?? openOverlay(part.id, textRef.current, null);
    const body = rewriteRequest(previous, command);
    return perform(previous, () => send ? send(body) : fetchImpl('/api/composer/rewrite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
  }, [fetchImpl, part.id, perform]);

  const propose = useCallback((send: () => Promise<Response>) => {
    const previous = overlayRef.current ?? openOverlay(part.id, textRef.current, null);
    return perform(previous, send);
  }, [part.id, perform]);

  const openPrompt = useCallback((selection: { start: number; end: number } | null) => {
    if (overlayRef.current?.status === 'running' || textRef.current.trim() === '') return;
    setOverlay(openOverlay(part.id, textRef.current, selection));
    overlayRevision.current = textRevision.current;
  }, [part.id, setOverlay]);

  const accept = useCallback(() => {
    const current = overlayRef.current;
    if (!current || current.candidate === null || current.status !== 'diff' || pendingAccept.current) return;
    setOverlay(null);
    if (textRevision.current !== overlayRevision.current || textRef.current !== current.liveText) {
      notify({ type: 'error', title: t('failed') });
      return;
    }
    // One undoable edit: Undo restores exactly the text the rewrite started from.
    const written = composer.updatePart(part.id, { text: current.candidate });
    const pending = pendingWrite(written);
    if (!pending) {
      notify({ type: 'success', title: t('applied') });
      return;
    }
    // An asynchronous write: the diff stays up until it settles; the success toast follows the write, never the request.
    pendingAccept.current = true;
    setOverlay(current);
    pending.then(() => {
      pendingAccept.current = false;
      if (mounted.current) setOverlay(null);
      notify({ type: 'success', title: t('applied') });
    }, (error: unknown) => {
      pendingAccept.current = false;
      if (onWriteError?.(error)) return;
      if (mounted.current) setOverlay(current);
      notify({ type: 'error', title: t('failed') });
    });
  }, [composer, onWriteError, part.id, setOverlay, t]);

  const reject = useCallback(() => {
    if (pendingAccept.current) return;
    setOverlay(null);
    notify({ type: 'error', title: t('cancelled') });
  }, [setOverlay, t]);

  const dismiss = useCallback(() => {
    if (overlayRef.current?.status === 'prompt') setOverlay(null);
  }, [setOverlay]);

  return { overlay, running: overlay?.status === 'running', openPrompt, run, propose, accept, reject, dismiss };
}
