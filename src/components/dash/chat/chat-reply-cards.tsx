'use client';

import { useEffect, useState } from 'react';
import type { HomeCardView } from '@/lib/home/contract';
import { ReplyBlock, type FeedViewer } from '@/components/dash/engage/reply-block';
import { readReplyDraft, writeReplyDraft } from '@/components/dash/engage/reply-store';
import type { SentReply } from '@/components/dash/engage/engage-post-card';
import { HomePostCard } from '@/components/dash/home/home-reply-card';
import { useComposerIdentity } from '@/components/dash/composer/composer-surface';
import type { ChatPost } from '@/lib/chat/post-cards';
import styles from './chat.module.css';

type ReplyCard = Extract<HomeCardView, { kind: 'reply' }>;

/** A reply target as the Home card model: the same card Home's signals show, with its prepared reply. */
function replyCardOf(post: ChatPost, mentions: boolean): ReplyCard {
  const metrics = { views: post.metrics?.views ?? undefined, likes: post.metrics?.likes ?? undefined, replies: post.metrics?.replies ?? undefined,
    reposts: post.metrics?.reposts ?? undefined, bookmarks: post.metrics?.bookmarks ?? undefined };
  return {
    cardId: post.id, revision: 0, position: 0, firstShownAt: post.createdAt ?? post.id, status: 'active', kind: 'reply',
    source: mentions ? 'mentions' : 'niche',
    post: {
      id: post.id, text: post.text, createdAt: post.createdAt, permalink: post.permalink ?? `https://x.com/i/status/${post.id}`, media: [],
      author: { id: post.author?.handle ?? post.id, name: post.author?.name ?? null, handle: post.author?.handle ?? null,
        avatarUrl: post.author?.avatarUrl ?? undefined },
      metrics,
    },
    reason: mentions ? { type: 'mention' } : { type: 'interest', topic: '' },
    preparation: { kind: 'reply', status: 'ready', state: 'ready', draftRefId: post.id, text: post.draft ?? null },
    send: { status: post.answered ? 'already_answered' : 'ready' },
  };
}

/**
 * The reply targets of a read, each as Home's signal card with its reply block: the block opens with the draft Home prepared
 * for the post. Reply posts to X only when the user presses Reply in the block; Dismiss hides the card in this chat.
 */
/** `actionable` is the answer's saved state: a reply goes to X only once the answer is saved. */
export function ReplyCards({ posts, projectId, mentions, drafts = {}, actionable }: { posts: ChatPost[]; projectId: string; mentions: boolean; drafts?: Record<string, string>; actionable: boolean }) {
  return <section className={styles.postCards} data-chat-reply-cards>
    {posts.map((post) => <ReplyCardView key={post.id} post={post} projectId={projectId} mentions={mentions} chatDraft={drafts[post.id] ?? null} actionable={actionable} />)}
  </section>;
}

function ReplyCardView({ post, projectId, mentions, chatDraft, actionable }: { post: ChatPost; projectId: string; mentions: boolean; chatDraft: string | null; actionable: boolean }) {
  const identity = useComposerIdentity();
  const [dismissed, setDismissed] = useState(false);
  const [sent, setSent] = useState<SentReply | null>(null);
  // Home's own draft wins; the answer's draft fills a post Home has none for. The reply box opens with it.
  const draft = post.draft ?? chatDraft;
  const [viewer] = useState<FeedViewer>(() => {
    const drafts: FeedViewer['drafts'] = new Map();
    if (draft) writeReplyDraft(drafts, post.id, { text: draft, media: null });
    return { avatarUrl: identity?.avatarUrl ?? null, initials: identity?.initials ?? '', projectId, drafts,
      name: identity?.name ?? null, handle: identity?.handle ?? null };
  });
  // A draft the answer writes after the card has shown fills the reply box while it is still empty; the user's own text stays.
  useEffect(() => {
    if (draft && readReplyDraft(viewer.drafts, post.id).text === '') writeReplyDraft(viewer.drafts, post.id, { text: draft, media: null });
  }, [draft, post.id, viewer.drafts]);
  if (dismissed) return null;
  const author = { name: identity?.name ?? null, handle: identity?.handle ?? null, avatarUrl: identity?.avatarUrl ?? null, verified: identity?.verified === true };
  // An answered target shows the reply sent (Home's own view): the draft text, with no editor.
  const shownSent = sent ?? (post.answered && post.draft ? { text: post.draft, sentAt: null, author } : null);
  return <div data-chat-post={post.id}>
    <HomePostCard card={replyCardOf(post, mentions)} busy={false} onDismiss={() => setDismissed(true)} sent={shownSent} markProjectId={projectId}
      reply={shownSent ? undefined : <ReplyBlock target={{ surface: mentions ? 'mentions' : 'home_niche', postId: post.id, text: post.text,
        authorHandle: post.author?.handle ?? null, authorName: post.author?.name ?? null }} viewer={viewer}
        home={{ hydrated: true, settled: true, readOnly: false, sendStatus: actionable ? 'ready' : 'pending', onUserText: () => {}, beforeNativeSend: async () => {} }}
        onAnswered={(_, text) => setSent({ text, sentAt: null, author })} />} />
  </div>;
}
