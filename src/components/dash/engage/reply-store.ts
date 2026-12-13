import type { NativeReplyRequest } from './reply-send';

/** A picked native GIF carries its Klipy URL; intent never hands off its blob or URL. */
export type ReplyMedia = { blob: Blob; url: string; gifUrl?: string };
export type NativeReplyAttempt = { request: NativeReplyRequest; media: ReplyMedia | null; state: 'sending' | 'pending'; retry: boolean };
export type ReplyDraft = { text: string; media: ReplyMedia | null; attempt?: NativeReplyAttempt; answered?: boolean; intentFallback?: boolean };
export type ReplyDrafts = Map<string, ReplyDraft>;

const EMPTY_DRAFT: ReplyDraft = { text: '', media: null };
const listeners = new WeakMap<ReplyDrafts, Map<string, Set<() => void>>>();

export function readReplyDraft(drafts: ReplyDrafts, postId: string): ReplyDraft {
  return drafts.get(postId) ?? EMPTY_DRAFT;
}

/** The viewer's existing draft map is the single source of draft, attempt and answer state. */
export function writeReplyDraft(drafts: ReplyDrafts, postId: string, next: ReplyDraft): void {
  drafts.set(postId, next);
  for (const listener of listeners.get(drafts)?.get(postId) ?? []) listener();
}

export function subscribeReplyDraft(drafts: ReplyDrafts, postId: string, listener: () => void): () => void {
  let targets = listeners.get(drafts);
  if (!targets) { targets = new Map(); listeners.set(drafts, targets); }
  let subscribers = targets.get(postId);
  if (!subscribers) { subscribers = new Set(); targets.set(postId, subscribers); }
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0) targets.delete(postId);
    if (targets.size === 0) listeners.delete(drafts);
  };
}
