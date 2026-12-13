'use client';

import Image from 'next/image';
import { CircleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { ChatCardView } from './chat-cards';
import { ChatMarkdown } from './chat-markdown';
import { ChatPostCards, ReadPostCards, type ReadAuthor, type ReadPost, type SavedPost } from './chat-post-cards';
import { ReplyCards } from './chat-reply-cards';
import { ChatDraftCard } from './chat-draft-cards';
import { ChatSteps } from './chat-steps';
import type { ChatCard, ChatMessage, ChatNotice } from './chat-stream';
import styles from './chat.module.css';

/** The title of a failed turn: the same words the inline notice and its toast show. */
export function useNoticeTitle(): (notice: ChatNotice) => string {
  const t = useTranslations('chatPanel');
  return (notice) => {
    if (notice.kind === 'credits') return t('credits.title');
    return t(`errors.${t.has(`errors.${notice.code}`) ? notice.code : 'unavailable'}`);
  };
}

/** A failed turn: its words and, except for an unsaved answer, a retry. The explicit attempt also raised a toast. */
function Notice({ notice, onRetry, onOpenCredits }: { notice: ChatNotice; onRetry: () => void; onOpenCredits: (() => void) | null }) {
  const t = useTranslations('chatPanel');
  const title = useNoticeTitle()(notice);
  if (notice.kind === 'credits') {
    return <div className={styles.failure} role="alert" data-chat-notice="credits">
      <CircleAlert size={16} aria-hidden="true" />
      <span>{title} {t(notice.cta === 'upgrade' ? 'credits.upgrade' : 'credits.wait')}</span>
      {onOpenCredits ? <Button type="button" size="S" variant="secondary" onClick={onOpenCredits}>{t('credits.action')}</Button> : null}
    </div>;
  }
  return <div className={styles.failure} role="alert" data-chat-notice={notice.code}>
    <CircleAlert size={16} aria-hidden="true" />
    <span>{title}</span>
    {notice.code === 'unsaved' ? null : <Button type="button" size="S" variant="secondary" onClick={onRetry}>{t('retry')}</Button>}
  </div>;
}

/**
 * The cards of one answer, with the posts a write saved grouped: consecutive saved-post cards (one per post, from the stream)
 * form one batch with one header.
 */
type CardBlock = { kind: 'posts'; tool: string; posts: SavedPost[] } | { kind: 'card'; card: ChatCard } | { kind: 'read'; card: ChatCard }
  | { kind: 'draft'; card: ChatCard };
function cardBlocksOf(cards: ChatCard[]): CardBlock[] {
  const blocks: CardBlock[] = [];
  for (const card of cards) {
    // A thread is one composer entry: its card is the Drafts card, one block per thread.
    if (card.tool === 'thread_create' && typeof card.result.post_id === 'string') {
      blocks.push({ kind: 'draft', card });
      continue;
    }
    // A read's posts are its own cards, one block each: nothing is saved, so there is no batch header.
    if (card.result.read === true) {
      blocks.push({ kind: 'read', card });
      continue;
    }
    // An action preview is a card with its Confirm, even when it lists posts (its Review cards are inside it).
    if (Array.isArray(card.result.summary)) {
      blocks.push({ kind: 'card', card });
      continue;
    }
    const posts = Array.isArray(card.result.posts) ? card.result.posts as SavedPost[] : null;
    const last = blocks.at(-1);
    // Each thread is its own card; the saved posts of one write form one batch.
    if (posts && last?.kind === 'posts' && last.tool === card.tool && card.tool !== 'thread_create') last.posts.push(...posts);
    else if (posts) blocks.push({ kind: 'posts', tool: card.tool, posts: [...posts] });
    else blocks.push({ kind: 'card', card });
  }
  return blocks;
}

/** The conversation: user messages, assistant answers with their cards, questions, notices and the steps while it works. */
export function ChatConversation({ messages, threadId, sending, onSend, onOpenCredits }: {
  messages: ChatMessage[];
  threadId: string | null;
  sending: boolean;
  onSend: (text: string) => void;
  onOpenCredits: (() => void) | null;
}) {
  const t = useTranslations('chatPanel');
  const lastUser = [...messages].reverse().find((message) => message.role === 'user')?.text ?? '';
  return <div className={styles.conversation} data-chat-conversation>
    {messages.map((message, index) => message.role === 'user' ? (
      <div key={message.id} className={styles.user}>
        {message.images.length > 0 ? <ul className={styles.attachments} aria-label={t('attachments')}>
          {message.images.map((src, imageIndex) => <li key={imageIndex} className={styles.attachment}>
            <Image src={src} alt={t('attachedImage')} width={56} height={56} unoptimized className={styles.attachmentImage} />
          </li>)}
        </ul> : null}
        {message.text ? <p>{message.text}</p> : null}
      </div>
    ) : (
      <div key={message.id} className={styles.reply} data-chat-answer>
        {sending && index === messages.length - 1 ? <ChatSteps steps={message.steps} /> : null}
        {message.text ? <div className={styles.replyText}><ChatMarkdown text={message.text} /></div> : null}
        {cardBlocksOf(message.cards).map((block, blockIndex) => {
          if (block.kind === 'read' && block.card.result.replies === true) return <ReplyCards key={blockIndex} posts={block.card.result.posts as ReadPost[]}
            projectId={String(block.card.result.projectId ?? '')} mentions={block.card.tool !== 'reply_targets_find'} drafts={message.replyDrafts} actionable={message.saved} />;
          if (block.kind === 'read') return <ReadPostCards key={blockIndex} posts={block.card.result.posts as ReadPost[]}
            author={block.card.result.author as ReadAuthor | null} source={block.card.result.source === true} actionable={message.saved} />;
          if (block.kind === 'draft') return <ChatDraftCard key={blockIndex} id={String(block.card.result.post_id)} actionable={message.saved}
            fallback={<ChatPostCards posts={(block.card.result.posts as SavedPost[] | undefined) ?? []} thread actionable={message.saved} />} />;
          if (block.kind === 'posts') return <ChatPostCards key={blockIndex} posts={block.posts} thread={block.tool === 'thread_create'} actionable={message.saved} />;
          return <ChatCardView key={blockIndex} card={block.card} threadId={threadId ?? ''} actionable={message.saved} />;
        })}
        {message.stopped ? <p className={styles.caption}>{t('stopped')}</p> : null}
        {message.notice ? <Notice notice={message.notice} onRetry={() => onSend(lastUser)} onOpenCredits={onOpenCredits} /> : null}
      </div>
    ))}
  </div>;
}
