'use client';

import { MOD_LABEL } from '../composer/tool-hotkeys';
import { Popover } from '@base-ui/react/popover';
import { X } from 'lucide-react';
import { AI_ICONS } from '../composer/ai/ai-icons';

import aiStyles from '../composer/ai/ai.module.css';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent } from 'react';
import { useReplyMorph } from './reply-morph';
import { useTranslations } from 'next-intl';
import { Hint } from '@/components/ui/tooltip';
import { isSelfHostOriginPair } from '@/lib/csp';
import { dismissToast, notify } from '@/lib/toast';
import { weightedLength } from '@/lib/platforms/weighted';
import { xReplyIntentUrl } from '@/lib/platforms/x/web-intent';
import type { ComposerGif } from '@/lib/composer-drafts/contract';
import { ProfileAvatar } from '../account/profile-avatar';
import { IdentityLine } from '../account/identity-line';
import { Button } from '@/components/ui/button';
import { FieldTrigger } from '@/components/ui/field-trigger';
import { MOBILE_QUERY } from '@/components/ui/modal';
import { useOptionalAiCreditUsage } from '../ai-credit-usage';
import { CharCounter } from '../composer/char-ring';
import { X_LIMIT_FREE, X_LIMIT_PREMIUM } from '@/lib/platforms/types';
import { GifPicker } from '../composer/gif/gif-picker';
import { EmojiPicker } from '../composer/emoji-picker';
import { DictationButton } from '../composer/dictation/dictation-button';
import { insertAtCaret } from '../composer/dictation/insert-at-caret';
import { REPLY_EMOJI_CATEGORIES, DENSE_REPLY_EMOJI_CATEGORIES } from '../composer/emoji-data';
import { ImproveMenuContent, RewriteDiff, RewritePopover, SelectionTip, useTextareaRewrite } from '../composer/ai/rewrite-ui';
import { useOpenProductsContext } from '../../context/products/open-products-context';
import { useComposerIdentity } from '../composer/composer-surface';
import { usePopoverGutter } from '../composer/popover-gutter';
import { textareaOffsetRect } from '../composer/ai/selection-geometry';
import type { PartRewrite, RewriteFetch } from '../composer/ai/use-part-rewrite';
import type { RewriteRequestBody } from '../composer/ai/rewrite-overlay';
import { ReplySettingsModal } from '../feeds/reply-settings';
import { codePointLength } from '../feeds/feed-format';
import { missionsStore } from '../home/missions/missions-store';
import styles from '../feeds/reply.module.css';
import { ReplyDraftLines } from './reply-draft-lines';
import { useReplyEligibility } from './use-reply-eligibility';
import { ReplySendError, sendNativeReply, uploadReplyImage, type NativeReplyResult } from './reply-send';
import { readReplyDraft, writeReplyDraft, subscribeReplyDraft, type ReplyDraft, type ReplyDrafts, type NativeReplyAttempt } from './reply-store';
import { useEngageConsent } from './engage-consent-provider';
import { holdRemoval, markReplied, readRepliedMarks, releaseRemoval, unmarkReplied, useRepliedMarks } from './replied-marks';
import { EngageConsentModal } from './engage-consent-modal';
import { useTabMemory } from '../tab-memory';

import { ReplyGeneratePanel, type ReplyTone } from '../feeds/reply-generate-panel';
/** Which server reply AI surface admits this target by postId (see `src/lib/feeds/reply-context.ts`). */
export type ReplyAiSurface = 'mentions' | 'home_niche' | 'feeds';
export interface ReplyTarget { surface: ReplyAiSurface; postId: string; authorHandle: string | null; text: string | null; authorName?: string | null; quotedText?: string | null;
  /** The quoted post's author (a Feed post's `quoted_tweet.author.username`); sent to Feeds only alongside its quote. */
  quotedAuthorHandle?: string | null }

/** `verified`: the connected X account's blue check (own cards show it after the name). */
export type FeedViewer = { avatarUrl: string | null; initials: string; projectId: string; drafts: ReplyDrafts; verified?: boolean; name?: string | null; handle?: string | null };

/** The last resolved reply transport per draft store (WeakMap: released with the store). */
const lastTransport = new WeakMap<ReplyDrafts, 'native' | 'intent'>();

/** Home only restricts existing transport and supplies durable-ref lifecycle hooks. */
export type HomeReplyMode = {
  hydrated: boolean;
  draftPending?: boolean;
  settled: boolean;
  readOnly: boolean;
  sendStatus: 'ready' | 'unavailable' | 'already_answered' | 'intent_only' | 'pending' | 'unknown';
  onUserText(text: string): void;
  beforeNativeSend(text: string): Promise<void>;
};

/** The reply action that started a consent check: its control shows the busy state while the server answers. */
type ConsentTrigger = 'generate' | 'improve' | 'selection' | 'send';

/** Each card owns one AI flight across generate, improve and the shared selection rewrite. */
export function ReplyBlock({ target, viewer, onAnswered, home }: { target: ReplyTarget; viewer: FeedViewer; onAnswered?: (result: NativeReplyResult, text: string) => void; home?: HomeReplyMode }) {
  const memory = useTabMemory();
  const post = { id: target.postId, text: target.text ?? '', author: { username: target.authorHandle, name: target.authorName }, quoted_tweet: target.quotedText ? { text: target.quotedText } : null };
  const aiTarget = useMemo(() => ({ surface: target.surface, postId: target.postId, ...(target.surface === 'feeds' ? { target: {
    text: Array.from(target.text ?? '').slice(0, 4000).join(''), authorHandle: target.authorHandle,
    ...(target.authorName ? { authorName: target.authorName } : {}),
    ...(target.quotedText ? { quotedText: target.quotedText } : {}),
    ...(target.quotedText && target.quotedAuthorHandle ? { quotedAuthorHandle: target.quotedAuthorHandle } : {}) } } : {}) }),
  // The server admits this target by postId; only a Feeds post, whose body lives in the browser, sends its text.
  [target.surface, target.postId, target.text, target.authorHandle, target.authorName, target.quotedText, target.quotedAuthorHandle]);
  const serverTransport = useReplyEligibility(target.postId);
  const readDraft = useCallback(() => readReplyDraft(viewer.drafts, post.id), [viewer.drafts, post.id]);
  const subscribeDraft = useCallback((listener: () => void) => subscribeReplyDraft(viewer.drafts, post.id, listener), [viewer.drafts, post.id]);
  const draft = useSyncExternalStore(subscribeDraft, readDraft, readDraft);
  const [restoredAttempt] = useState(() => Boolean(draft.attempt));
  const intentFallback = draft.intentFallback === true;
  const existingTransport = intentFallback ? 'intent' : draft.attempt ? 'native' : serverTransport;
  const resolvedTransport = home && !draft.attempt
    ? home.sendStatus === 'intent_only' ? existingTransport === null ? null : 'intent'
      : home.sendStatus !== 'ready' ? null : existingTransport
    : existingTransport;
  // A Home refetch drops sendStatus to not-ready for a moment: the tool row (GIF = native only) must not flip 6→5→6 meanwhile.
  const drafts = viewer.drafts;
  const transport = resolvedTransport ?? (drafts ? lastTransport.get(drafts) ?? null : null);
  if (resolvedTransport && drafts) lastTransport.set(drafts, resolvedTransport);
  const engageT = useTranslations('dashboard.engage');
  const composerToast = useTranslations('dashboard.composer.toast');
  const sending = draft.attempt?.state === 'sending';
  const retryPending = Boolean(draft.attempt && (draft.attempt.retry || restoredAttempt));
  const answered = draft.answered === true || home?.sendStatus === 'already_answered';
   
  const marked = useRepliedMarks(viewer.projectId).marks.has(target.postId);
  const t = useTranslations('dashboard.feeds.reply');
  const cardT = useTranslations('dashboard.feeds.card');
  const aiT = useTranslations('dashboard.composer.ai');
  const credits = useOptionalAiCreditUsage();
  const consent = useEngageConsent();
  // The action waiting for "I understand": taken once, by the consent recorded here or elsewhere, or dropped on dismiss.
  const pendingConsent = useRef<(() => void) | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
  // The trigger whose consent prerequisite read is in flight: it shows busy, and the reply actions wait (UXR-1).
  const [consentCheck, setConsentCheck] = useState<ConsentTrigger | null>(null);
  const consentCheckRef = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const collapsedReply = useRef<HTMLButtonElement>(null);
  const toolbarReply = useRef<HTMLButtonElement>(null);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [improveSide, setImproveSide] = useState<'top' | 'bottom' | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [thoughts, setThoughts] = useState('');
  const [tone, setTone] = useState<ReplyTone>('engaging');
  const [pitch, setPitch] = useState(false);
  const openContext = useOpenProductsContext();
  const dictationScope = useComposerIdentity()?.userId ?? '';
  const [mediaBusy, setMediaBusy] = useState(false);
  const [hint, setHint] = useState<'paste' | 'permission' | 'unsupported' | 'unavailable' | null>(null);
  // Which tool started the running AI request: its icon spins while that run is in flight.
  const [aiRunKind, setAiRunKind] = useState<'generate' | 'improve' | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  // CHANGE 76: the reply starts as a collapsed row; a draft, media, a sent attempt or a Home draft in progress opens it.
  const hasDraft = Boolean(draft.text || draft.media || draft.attempt || home?.draftPending);
  const [expanded, setExpanded] = useState(hasDraft);
  const focusOnExpand = useRef(false);
  // A draft that arrives later (Home hydrates, a sent attempt) opens the editor without an effect.
  const open = expanded || hasDraft;
  const markReplyToggle = useReplyMorph(open, root, collapsedReply, toolbarReply);
  useEffect(() => {
    if (!expanded || !focusOnExpand.current) return;
    focusOnExpand.current = false;
    textarea.current?.focus({ preventScroll: true });
  }, [expanded]);
  const expand = () => { focusOnExpand.current = true; markReplyToggle(); setExpanded(true); };
  const fileInput = useRef<HTMLInputElement>(null);
  const live = useRef(draft);
  const flight = useRef(false);
  const mounted = useRef(true);
  const mediaGeneration = useRef(0);
   
  const removalHold = useRef<(() => void) | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; mediaGeneration.current += 1; removalHold.current?.(); };
  }, []);
  useEffect(() => { live.current = draft; }, [draft]);
   
  // Reply) waits for "I understand". A negative local state re-reads the server first, so a consent recorded elsewhere runs it
  // at once. The prerequisite read marks the control that started it busy, and every reply action waits for it.
  const withConsent = (trigger: ConsentTrigger, action: () => void) => {
    if (consent.accepted) { action(); return; }
    if (consentCheckRef.current) return;
    consentCheckRef.current = true;
    setConsentCheck(trigger);
    void consent.recheck().then((accepted) => {
      consentCheckRef.current = false;
      if (!mounted.current) return;
      setConsentCheck(null);
      if (accepted) action();
      else { pendingConsent.current = action; setConsentOpen(true); }
    });
  };
  // The one place a waiting action resumes: the account became consented, here or in another composer (the provider never reverts).
  // The modal closes by derivation from the same acceptance (`consentOpen && !accepted`), so the effect only resumes the action.
  useEffect(() => {
    if (!consent.accepted) return;
    const action = pendingConsent.current;
    pendingConsent.current = null;
    action?.();
  }, [consent.accepted]);
  const dismissConsent = () => { pendingConsent.current = null; setConsentOpen(false); };
  const changeDraft = useCallback((next: ReplyDraft) => {
    const current = readReplyDraft(viewer.drafts, post.id);
    if (current.attempt) return;
    const stored = { ...current, ...next };
    live.current = stored;
    writeReplyDraft(viewer.drafts, post.id, stored);
    if (mounted.current) setHint(null);
  }, [post.id, viewer.drafts]);
  const changeText = useCallback((text: string) => {
    if (home && (!home.hydrated || home.readOnly)) return;
    if (readReplyDraft(viewer.drafts, post.id).attempt) return;
    changeDraft({ ...readReplyDraft(viewer.drafts, post.id), text });
    home?.onUserText(text);
  }, [changeDraft, viewer.drafts, post.id, home]);
  // Emoji and dictated text land at the caret; the caret moves to just after them.
  const insertAtReplyCaret = (text: string) => {
    const node = textarea.current;
    const start = node?.selectionStart ?? draft.text.length;
    const end = node?.selectionEnd ?? start;
    const next = insertAtCaret(draft.text, { start, end }, text);
    changeText(next.value);
    requestAnimationFrame(() => { node?.focus(); node?.setSelectionRange(next.caret, next.caret); });
  };
  // Every AI request of this card (generate, improve, rewrite) passes one flight gate; the shared engine owns busy, thinking and the diff.
  const aiFetch = useCallback(async (send: () => Promise<Response>) => {
    if (flight.current || readReplyDraft(viewer.drafts, post.id).attempt) throw new DOMException('A request is already pending', 'AbortError');
    flight.current = true;
    try {
      const response = await send();
      if (response.ok) void credits?.refresh();
      return response;
    } finally {
      flight.current = false;
    }
  }, [credits, viewer.drafts, post.id]);
  const rewriteFetch = useCallback<RewriteFetch>((_url, init) => aiFetch(() => {
    // The shared selection rewrite builds the composer body; the reply box sends its server-collected target instead.
    const { text, selection, ...command } = JSON.parse(String(init.body)) as RewriteRequestBody;
    return fetch('/api/feeds/reply/improve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...aiTarget, draft: text, ...command, ...(selection ? { selection: {
        start: Array.from(text.slice(0, selection.start)).length, end: Array.from(text.slice(0, selection.end)).length } } : {}) }),
    });
  }), [aiFetch, aiTarget]);
  // The requestId of a generated answer: delivered once its text is in the editor (accepted in the diff, or inserted directly into an empty reply).
  const pendingDelivery = useRef<string | null>(null);
  const markDelivered = useCallback(() => {
    const requestId = pendingDelivery.current;
    pendingDelivery.current = null;
    if (requestId === null) return;
    try {
      void fetch('/api/feeds/reply/delivered', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId }) }).catch(() => {});
    } catch {
      // Optional proof transport must not fail an already applied editor result.
    }
  }, []);
  const rewrite = useTextareaRewrite(post.id, draft.text, changeText, rewriteFetch, markDelivered);
  const busy = rewrite.running;
  const gutter = usePopoverGutter();
  const diffRef = useRef<HTMLDivElement | null>(null);
  const review: PartRewrite = {
    ...rewrite,
    accept: () => {
      rewrite.accept();
      markDelivered();
    },
    reject: () => {
      pendingDelivery.current = null;
      rewrite.reject();
    },
  };
  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node) return;
    const grow = () => { node.style.height = 'auto'; node.style.height = `${node.scrollHeight}px`; };
    grow();
    let disposed = false;
    void document.fonts?.ready.then(() => { if (!disposed) grow(); });
    let width = node.clientWidth;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (node.clientWidth !== width) { width = node.clientWidth; grow(); }
    });
    observer?.observe(node);
    return () => { disposed = true; observer?.disconnect(); };
  }, [draft.text]);
  const length = weightedLength('x', draft.text);
  // The account's limit: a paid X account (viewer.verified, the stored tier) gets 25,000 weighted characters, everyone else 280.
  const charLimit = viewer.verified ? X_LIMIT_PREMIUM : X_LIMIT_FREE;
  // Improve's input bound is the schema bound on every account; a free draft past 280 is still answered
   
  const improveLimit = X_LIMIT_PREMIUM;
  const improveTooLong = codePointLength(draft.text) > improveLimit;
  // A native GIF requires its Klipy source; intent never carries GIF media.
  const canReply = draft.text.trim() !== '' && length <= charLimit && !mediaBusy && !rewrite.overlay && transport !== null && !sending && !answered && !marked && (transport !== 'native' || (!busy && (draft.media?.blob.type !== 'image/gif' || Boolean(draft.media.gifUrl))))
    && (!home || (home.hydrated && (!home.readOnly || Boolean(draft.attempt)) && (transport === 'native' || home.settled)));
  const media = transport === 'intent' && (draft.media?.gifUrl || draft.media?.blob.type === 'image/gif') ? null : draft.media;
  const openPrompt = (selection: { start: number; end: number }) => {
    // Gated where the prompt opens: the rewrite that follows runs on a prompt that already holds its selection, never a queued one.
    withConsent('selection', () => {
      if (flight.current || readDraft().attempt || (home && (!home.hydrated || home.readOnly))) return;
      setAiRunKind(null);
      rewrite.openPrompt(selection);
    });
  };
  // The caret's viewport rect now; the shared popover samples it once when an AI session starts (prompt, thinking, diff).
  const caretRect = useCallback(() => {
    const node = textarea.current;
    return node ? textareaOffsetRect(node, node.selectionEnd) : null;
  }, []);
  // Generate sends the server-collected target; the shared engine shows the thinking, then the diff that Accept applies.
  const runGenerate = () => {
    if ((home && (!home.hydrated || home.readOnly)) || rewrite.overlay || readDraft().attempt) return;
    setGenerateOpen(false);
    setAiRunKind('generate');
    pendingDelivery.current = null;
    void rewrite.propose(() => aiFetch(async () => {
      const response = await fetch('/api/feeds/reply/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...aiTarget, thoughts, tone, ...(pitch ? { pitch: true } : {}) }),
      });
      const generated = await response.clone().json().catch(() => ({})) as { requestId?: unknown };
      if (response.ok && typeof generated.requestId === 'string') pendingDelivery.current = generated.requestId;
      return response;
    }));
  };
  const attach = async (source: File | ComposerGif) => {
    if (readDraft().attempt || (home && (!home.hydrated || home.readOnly))) return;
    if (transport !== 'native' && ('provider' in source || source.type === 'image/gif')) {
      notify({ type: 'error', title: t('mediaFailed') });
      return;
    }
    const generation = ++mediaGeneration.current;
    setMediaBusy(true);
    setHint(null);
    try {
      let blob: Blob;
      const gifUrl = 'provider' in source ? source.url : undefined;
      if ('provider' in source) {
        const response = await fetch('/api/feeds/reply/gif', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: source.url }),
        });
        if (!response.ok) throw new Error('GIF download failed');
        blob = await response.blob();
      } else if (source.type === 'image/png' || source.type === 'image/gif') blob = source;
      else {
        const image = await createImageBitmap(source);
        try {
          const canvas = document.createElement('canvas');
          canvas.width = image.width; canvas.height = image.height;
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Image conversion unavailable');
          context.drawImage(image, 0, 0);
          blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Image conversion failed')), 'image/png'));
        } finally { image.close(); }
      }
      if (!mounted.current || generation !== mediaGeneration.current) return;
      if (live.current.media) URL.revokeObjectURL(live.current.media.url);
      // Publish a ready attachment only after its busy fence is released.
      setMediaBusy(false);
      changeDraft({ ...live.current, media: { blob, url: URL.createObjectURL(blob), ...(gifUrl ? { gifUrl } : {}) } });
    } catch {
      if (mounted.current && generation === mediaGeneration.current) notify({ type: 'error', title: t('mediaFailed') });
    } finally { if (mounted.current && generation === mediaGeneration.current) setMediaBusy(false); }
  };
  // A PNG handoff keeps the card in a "Hide replied" list until the user comes back from X: the hold is released on the
  // first tab visibility or focus return after the clipboard write settles (success or failure), or when the card unmounts.
  const holdUntilReturn = (settled: Promise<unknown>) => {
    removalHold.current?.();
    const projectId = viewer.projectId;
    const postId = post.id;
    holdRemoval(projectId, postId);
    let done = false;
    const onReturn = () => { if (document.visibilityState !== 'hidden') release(); };
    const release = () => {
      if (done) return;
      done = true;
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      if (removalHold.current === release) removalHold.current = null;
      releaseRemoval(projectId, postId);
    };
    removalHold.current = release;
    const arm = () => {
      if (done) return;
      document.addEventListener('visibilitychange', onReturn);
      window.addEventListener('focus', onReturn);
    };
    void settled.then(arm, arm);
  };
  // Never await the intent: clipboard initiation and window.open share the user's activation.
  const intentReply = () => {
    const projectId = viewer.projectId;
    const postId = post.id;
    const png = Boolean(media && !media.gifUrl && media.blob.type !== 'image/gif');
    let clipboard: Promise<void> | null = null;
    if (media && png) {
      if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) setHint('unavailable');
      else if (ClipboardItem.supports?.('image/png') === false) setHint('unsupported');
      else {
        try { clipboard = navigator.clipboard.write([new ClipboardItem({ 'image/png': media.blob })]); }
        catch (error) { setHint(error instanceof DOMException && error.name === 'NotAllowedError' ? 'permission' : 'unavailable'); }
      }
    }
    // The hold is registered before the mark is published, so a "Hide replied" list never drops the card mid-handoff.
    if (png) holdUntilReturn(clipboard ?? Promise.resolve());
    window.open(xReplyIntentUrl(post.id, draft.text), '_blank', 'noopener,noreferrer');
     
    markReplied(projectId, postId, 'intent');
    const toastId = `replied-mark:${postId}`;
    notify({ type: 'success', title: t('markedReplied'), id: toastId, action: { label: t('undo'), onClick: () => { unmarkReplied(projectId, postId); dismissToast(toastId); } } });
    if (clipboard) void clipboard.then(() => { if (mounted.current) setHint('paste'); }, (error: unknown) => {
      if (mounted.current) setHint(error instanceof DOMException && error.name === 'NotAllowedError' ? 'permission' : 'unavailable');
    });
  };
  const sendReply = () => {
    const current = readDraft();
    if (!canReply || current.attempt?.state === 'sending' || current.answered || readRepliedMarks(viewer.projectId).marks.has(post.id)) return;
    if (!home && !current.attempt) {
      try {
        void fetch('/api/feeds/reply/prepared', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ postId: post.id, text: current.text, actionId: crypto.randomUUID() }),
        }).catch(() => {});
      } catch {
        // Optional capture must not veto the synchronous intent or native send.
      }
    }
    if (transport !== 'native') { intentReply(); return; }
    if (!viewer.projectId) { notify({ type: 'error', title: engageT('sendFailed') }); return; }
    // Synchronous check-and-set in the viewer store fences both duplicate mounts and activations.
    const attempt: NativeReplyAttempt = current.attempt
      ? { ...current.attempt, state: 'sending', retry: true }
      : { request: { projectId: viewer.projectId, targetPostId: target.postId, text: current.text, idempotencyKey: crypto.randomUUID() }, media: current.media, state: 'sending', retry: false };
    writeReplyDraft(viewer.drafts, post.id, { ...current, attempt });
    void (async () => {
      let sendStarted = false;
      try {
        // The synchronous store guard above owns the immutable request before Home's await.
        if (home) {
          await home.beforeNativeSend(attempt.request.text);
          const guarded = readDraft();
          if (guarded.answered) return;
          if (guarded.attempt?.request.idempotencyKey !== attempt.request.idempotencyKey) return;
        }
        const request = attempt.media?.gifUrl
          ? { ...attempt.request, gifUrl: attempt.media.gifUrl }
          : attempt.media && !attempt.request.imageUploadId
            ? { ...attempt.request, imageUploadId: await uploadReplyImage(attempt.request.projectId, target.postId, attempt.media.blob) }
            : attempt.request;
        writeReplyDraft(viewer.drafts, post.id, { ...readDraft(), attempt: { ...attempt, request } });
        sendStarted = true;
        const result = await sendNativeReply(request);
        memory?.invalidate('my-replies', 'analytics');
        // Store, controller and global toast resolution must survive card unmount.
        writeReplyDraft(viewer.drafts, post.id, { text: '', media: null, answered: true });
        // A native reply on a Feeds card marks the post replied in this browser too (Mentions and Home read the server).
        if (!home && target.surface === 'feeds') markReplied(attempt.request.projectId, target.postId, 'native');
        if (attempt.media) URL.revokeObjectURL(attempt.media.url);
        if (memory?.active === false) return;
        onAnswered?.(result, request.text);
        missionsStore.refreshAfter('prepare_first_reply');
        notify({ type: 'success', title: engageT('replySent') });
      } catch (error) {
        if (error instanceof ReplySendError && (error.status === 401 || error.status === 403)) memory?.retire();
        if (memory?.active === false) return;
        const ambiguous = (home && Boolean(current.attempt) && !sendStarted)
          || (sendStarted && (!(error instanceof ReplySendError) || error.ambiguous));
        const stored = readDraft();
        // A different SDK completion while awaiting flush must never be overwritten.
        if (home && (stored.answered || stored.attempt?.request.idempotencyKey !== attempt.request.idempotencyKey)) return;
        const blocked = !ambiguous && error instanceof ReplySendError && (error.code === 'reply_target_blocked' || error.code === 'reply_target_unavailable');
        writeReplyDraft(viewer.drafts, post.id, {
          ...stored,
          attempt: ambiguous && stored.attempt ? { ...stored.attempt, state: 'pending', retry: true } : undefined,
          intentFallback: blocked || stored.intentFallback,
        });
        const title = !(error instanceof ReplySendError) ? engageT('sendFailed')
          : error.code === 'x_send_disabled' ? composerToast('xSendDisabled') : engageT('refused', { code: error.code });
        notify({ type: 'error', title });
        if (blocked && mounted.current && !home) intentReply();
      }
    })();
  };
  const reply = () => {
    if (!canReply) return;
    if (transport === 'native' && isSelfHostOriginPair()) {
      notify({ type: 'error', title: composerToast('xSendDisabled') });
      return;
    }
    withConsent('send', sendReply);
  };
  // CHANGE 76: the editor collapses on blur only when it is empty and no layer is open. Focus moving into this block or into a
  // dialog or menu (tools, GIF, settings, Improve) keeps it open.
  const collapseIfEmpty = () => {
    if (draft.text || draft.media || draft.attempt || hint || sending || retryPending || busy || home?.draftPending || generateOpen || improveSide !== null || settingsOpen || rewrite.overlay || toolbar.current?.querySelector('[aria-expanded="true"]')) return;
    markReplyToggle();
    setExpanded(false);
  };
  const onEditorBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Element && (event.currentTarget.contains(next) || next.closest('[role="dialog"],[role="menu"]'))) return;
    collapseIfEmpty();
  };
  // An unknown handle (identity not loaded) omits the whole attribution label on every surface: no dangling "Replying to", no bare "@".
  const replyingTo = post.author.username ? <span className={styles.replyingTo}>{cardT('replyingTo')} <span>@{post.author.username}</span></span> : null;
  const replyLabel = post.author.username ? cardT('replyLabel', { handle: post.author.username }) : cardT('reply');
  return (
    <div ref={root} className={styles.reply} data-feed-reply data-home-reply={Boolean(home) || undefined} data-reply-expanded={open || undefined}>
      <div className={styles.collapsedPanel} data-closed={open || undefined} inert={open}>
        <div>
          <div className={styles.collapsedRow} data-reply-collapsed>
            <ProfileAvatar avatarUrl={viewer.avatarUrl} fallback={viewer.initials} className={styles.avatar} />
            <FieldTrigger aria-label={replyLabel} onClick={expand}>{cardT('replyPlaceholder')}</FieldTrigger>
            <Button ref={collapsedReply} type="button" variant="reply" aria-hidden="true" disabled>{cardT('reply')}</Button>
          </div>
        </div>
      </div>
      <div className={styles.editorPanel} data-closed={!open || undefined} inert={!open}>
        <div onBlur={onEditorBlur}>
          <div className={styles.expanded}>
            <div className={styles.editorRow} data-reply-fade>
              <ProfileAvatar avatarUrl={viewer.avatarUrl} fallback={viewer.initials} className={styles.avatar} />
              <div className={styles.editor} data-draft-pending={home?.draftPending || undefined}>
                {viewer.name ? <IdentityLine name={viewer.name} handle={viewer.handle ?? null} verified={viewer.verified} /> : null}
                {replyingTo ? <div className={styles.replyHead} data-reply-head>{replyingTo}</div> : null}
                {rewrite.overlay?.candidate ? <RewriteDiff overlay={rewrite.overlay} nodeRef={diffRef} /> : <>
                  {home?.draftPending ? <ReplyDraftLines /> : null}
                  <textarea ref={textarea} className={styles.textarea} value={draft.text} disabled={sending || (home && !home.hydrated) || consentCheck === 'selection'} aria-busy={consentCheck === 'selection' || undefined} readOnly={Boolean(draft.attempt) || home?.readOnly} placeholder={cardT('replyPlaceholder')} aria-label={replyLabel}
                    onChange={(event) => changeText(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); reply(); }
                      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); const node = event.currentTarget; openPrompt({ start: node.selectionStart, end: node.selectionEnd }); }
                      // The shared popover/dialog primitives own Escape while a layer is open.
                      if (event.key === 'Escape' && !rewrite.overlay && !settingsOpen && !toolbar.current?.querySelector('[aria-expanded="true"]')) { event.preventDefault(); event.currentTarget.blur(); }
                    }} />
                  {!busy && !sending && !retryPending && !home?.readOnly ? <SelectionTip textarea={textarea} onOpen={openPrompt} /> : null}
                </>}
                {media ? <div className={styles.attachment}>
                  <img src={media.url} alt={t('attachment')} />
                  <button type="button" disabled={sending || retryPending} aria-label={t('removeMedia')} onClick={() => { if (readDraft().attempt) return; mediaGeneration.current += 1; URL.revokeObjectURL(media.url); changeDraft({ ...live.current, media: null }); }}><X size={16} aria-hidden="true" /></button>
                </div> : null}
              </div>
            </div>
            <div className={styles.toolbar} ref={toolbar} data-reply-toolbar data-reply-fade>
              <div className={styles.tools} inert={sending || retryPending || home?.readOnly || (home && !home.hydrated)}>
                <Hint label={t('image')}><Button variant="tool" type="button" aria-label={t('image')} disabled={mediaBusy || sending || retryPending} aria-busy={mediaBusy || undefined} onClick={() => fileInput.current?.click()}><AI_ICONS.media /></Button></Hint>
                <input hidden ref={fileInput} type="file" accept="image/*" onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void attach(file); event.currentTarget.value = ''; }} />
                {transport === 'native' ? <GifPicker side="top" align="start" width={380} mobileWidth={350} blockedReason={mediaBusy ? t('image') : null} onPick={(gif) => void attach(gif)} /> : null}
                <EmojiPicker side="top" align="start" alignOffset={-10} collisionAvoidance={{ side: 'flip', align: 'shift', fallbackAxisSide: 'none' }} width={368} mobileWidth={352} catalogue={REPLY_EMOJI_CATEGORIES} mobileCatalogue={DENSE_REPLY_EMOJI_CATEGORIES} initialCategory={null} dense closeOnPick skinToneLabel={t('skinTone')} onPick={insertAtReplyCaret} />
                <Hint label={t('settings')}><Button variant="tool" type="button" aria-label={t('settings')} onClick={() => setSettingsOpen(true)}><AI_ICONS.settings /></Button></Hint>
                <DictationButton onText={insertAtReplyCaret} scope={dictationScope} />
                <Popover.Root open={generateOpen} onOpenChange={setGenerateOpen}>
                  <Hint label={`${t('generateReply')} (${MOD_LABEL}+J)`} disabled={generateOpen}><Popover.Trigger render={<Button variant="tool" />} data-composer-tool="generate" aria-label={t('generateReply')} disabled={busy || !!rewrite.overlay || consentCheck !== null} data-ai-busy={(busy && aiRunKind === 'generate') || consentCheck === 'generate' || undefined}>{(busy && aiRunKind === 'generate') || consentCheck === 'generate' ? <AI_ICONS.busy className={aiStyles.spin} /> : <AI_ICONS.generate />}</Popover.Trigger></Hint>
                  <Popover.Portal><Popover.Positioner side="bottom" align="start" alignOffset={-10} sideOffset={7} collisionPadding={gutter} className={styles.positioner}>
                    <Popover.Popup className={`${aiStyles.aiPopover} ${styles.generate}`} aria-label={t('generateReply')}>
                      <ReplyGeneratePanel thoughts={thoughts} onThoughtsChange={setThoughts} tone={tone} onToneChange={setTone} busy={busy} generateDisabled={consentCheck !== null} generateBusy={consentCheck === 'generate'} onGenerate={() => withConsent('generate', runGenerate)}
                        pitch={pitch} onPitchChange={setPitch} onOpenContext={() => { setGenerateOpen(false); openContext(); }} />
                    </Popover.Popup>
                  </Popover.Positioner></Popover.Portal>
                </Popover.Root>
                <Popover.Root open={improveSide !== null} onOpenChange={(next) => setImproveSide(next ? (window.matchMedia(MOBILE_QUERY).matches ? 'bottom' : 'top') : null)}>
                  <Hint label={improveTooLong ? t('improveLimit', { limit: improveLimit }) : `${t('improve')} (${MOD_LABEL}+K)`} disabled={improveSide !== null}><Popover.Trigger render={<Button variant="tool" />} data-composer-tool="improve" aria-label={t('improve')} disabled={!draft.text.trim() || improveTooLong || busy || !!rewrite.overlay || consentCheck !== null} data-ai-busy={(busy && aiRunKind === 'improve') || consentCheck === 'improve' || undefined}>{(busy && aiRunKind === 'improve') || consentCheck === 'improve' ? <AI_ICONS.busy className={aiStyles.spin} /> : <AI_ICONS.improve />}</Popover.Trigger></Hint>
                  <Popover.Portal><Popover.Positioner anchor={improveSide === 'bottom' ? toolbar : undefined} side={improveSide ?? 'top'} align="start" alignOffset={-10} sideOffset={7} collisionPadding={gutter} className={styles.positioner}><Popover.Popup className={`${aiStyles.aiPopover} ${aiStyles.menu}`} aria-label={t('improve')} role="menu">
                    <ImproveMenuContent busy={busy} onOpenContext={() => { setImproveSide(null); openContext(); }} onRun={(command) => { setImproveSide(null); withConsent('improve', () => { if (codePointLength(live.current.text) > improveLimit) return; setAiRunKind('improve'); pendingDelivery.current = null; void rewrite.run(command); }); }} />
                  </Popover.Popup></Popover.Positioner></Popover.Portal>
                </Popover.Root>
              </div>
              <div className={styles.send} data-reply-send><CharCounter length={length} limit={charLimit} /><Button type="button" variant="reply" ref={toolbarReply} disabled={!canReply || consentCheck !== null} aria-busy={sending || consentCheck === 'send' || undefined} onClick={reply}>{retryPending ? t('retry') : cardT('reply')}</Button></div>
            </div>
            <RewritePopover rewrite={review} toolbar={toolbar} caret={caretRect} diffRef={diffRef} />
            {hint && !media?.gifUrl && media?.blob.type !== 'image/gif' ? <p className={styles.hint} role="status">{t(`${hint}Hint`)}{hint !== 'paste' && media ? <> <a href={media.url} download="reply.png">{t('saveMedia')}</a></> : null}</p> : null}
          </div>
        </div>
      </div>
      {settingsOpen ? <ReplySettingsModal onClose={() => setSettingsOpen(false)} /> : null}
      <EngageConsentModal open={consentOpen && !consent.accepted} onAccept={consent.record} onDismiss={dismissConsent} />
    </div>
  );
}
