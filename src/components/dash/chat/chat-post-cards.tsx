'use client';

import { useContext, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { authorOf, DraftFooter, GeneratedPostCard, type GeneratedAuthor } from '@/components/dash/post-studio/generated-post-card';
import { useComposerSurface } from '@/components/dash/composer/composer-surface';
import type { ComposerController } from '@/components/dash/composer/use-composer';
import { EngagePostCard, ownPost, type EngagePost } from '@/components/dash/engage/engage-post-card';
import { useComposerIdentity } from '@/components/dash/composer/composer-surface';
import { formatCompactCount } from '@/components/dash/posts/replies/format';
import { ProfileAvatar } from '@/components/dash/account/profile-avatar';
import { useStudioPostPhotos } from '@/components/dash/post-studio/studio-lists';
import { Button } from '@/components/ui/button';
import { safeHttpUrl } from '@/components/dash/feeds/feed-format';
import type { AuthorHeader, ChatPost } from '@/lib/chat/post-cards';
import { ChatNavigationContext } from './chat-navigation';
import styles from './chat.module.css';

export type SavedPost = { id: string; text: string };

/** A dashboard link in a chat answer: the website's Next link, or the extension panel's route (`ChatNavigationContext`). */
function ChatLink({ path, className, children }: { path: string; className: string; children: ReactNode }) {
  const locale = useLocale();
  const navigation = useContext(ChatNavigationContext);
  if (!navigation) return <Link className={className} href={`/${locale}${path}`}>{children}</Link>;
  return <a className={className} href={navigation.href(path)} onClick={(event) => { event.preventDefault(); navigation.open(path); }}>{children}</a>;
}
export type ReadPost = ChatPost;
export type ReadAuthor = AuthorHeader;

/** An X post as the feed post card shows it, with its metrics. A post without an author shows the user's own identity. */
function feedPostOf(post: ReadPost, identity: GeneratedAuthor): EngagePost {
  const author = post.author ? { name: post.author.name, handle: post.author.handle, avatarUrl: post.author.avatarUrl, verified: false } : identity;
  const metrics = post.metrics;
  return { ...ownPost(post.id, post.text, author), created_at: post.createdAt, public_metrics: {
    reply_count: metrics?.replies ?? null, retweet_count: metrics?.reposts ?? null, like_count: metrics?.likes ?? null,
    bookmark_count: metrics?.bookmarks ?? null, impression_count: metrics?.views ?? null,
  } };
}

/** An author's header: the name and handle, and the numbers its posts give. */
function AuthorHeaderView({ author }: { author: ReadAuthor }) {
  const t = useTranslations('chatPanel');
  const median = author.medianViews === null ? null : formatCompactCount(author.medianViews);
  // A name that is only the handle is no name: the header shows the handle once.
  const name = author.name && author.name !== `@${author.handle}` && author.name !== author.handle ? author.name : null;
  const stats = median === null ? t('author.perDay', { count: author.postsPerDay }) : t('author.stats', { count: author.postsPerDay, median });
  return <div className={styles.authorHeader} data-chat-author>
    <ProfileAvatar avatarUrl={safeHttpUrl(author.avatarUrl)} fallback={author.handle.slice(0, 1).toUpperCase()} className={styles.authorAvatar} />
    <div>
      <p className={styles.cardTitle}>{name ?? `@${author.handle}`}</p>
      <p className={styles.caption}>{name ? `@${author.handle} · ${stats}` : stats}</p>
    </div>
  </div>;
}

/**
 * Posts a read tool returned, each as its own card: an X post as the feed post card with its metrics, one of the user's own
 * posts as the composer card. An author's header sits above its posts.
 */
/** `actionable` is the answer's saved state: a Review post's actions (Draft, Edit, Schedule, Post) show only once the answer is saved. */
export function ReadPostCards({ posts, author, source = false, actionable }: { posts: ReadPost[]; author: ReadAuthor | null; source?: boolean; actionable: boolean }) {
  const t = useTranslations('chatPanel');
  const identity = authorOf(useComposerIdentity());
  const composer = useComposerSurface();
  const [now] = useState(() => Date.now());
  return <section className={styles.postCards} data-chat-read-cards>
    {author ? <AuthorHeaderView author={author} /> : null}
    {source ? <p className={styles.caption}>{t('sourcePost')}</p> : null}
    {posts.map((post) => <div key={post.id} data-chat-post={post.id}>
      {post.kind === 'x'
        ? <EngagePostCard post={feedPostOf(post, identity)} now={now} showMenu={false} showReply={false} showMetrics unknownMetricLabel={(metric) => metric} />
        : <GeneratedPostCard id={post.id} text={post.text} now={now} author={identity} timeLabel={post.timeLabel ?? null} fullText imageAssetIds={post.imageAssetIds}
          footer={post.review && actionable ? <DraftFooter post={post} composer={composer} /> : null} />}
    </div>)}
  </section>;
}



function SavedPostCard({ post, author, now, thread, actionable, composer }: {
  post: SavedPost; author: GeneratedAuthor; now: number; thread: boolean; actionable: boolean; composer: ComposerController | null;
}) {
  const photos = useStudioPostPhotos(thread || !actionable ? null : post.id);
  const footer = thread || !actionable || !photos ? null
    : photos.failed ? <PhotosRetry onRetry={photos.retry} />
      : photos.current ? <DraftFooter post={{ ...post, imageAssetIds: photos.imageAssetIds }} composer={composer} /> : null;
  return <div data-chat-post={post.id}>
    <GeneratedPostCard id={post.id} text={post.text} now={now} author={author} fullText imageAssetIds={photos?.imageAssetIds ?? []} footer={footer} />
  </div>;
}

 
function PhotosRetry({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations('chatPanel');
  return <>
    <p className={styles.caption}>{t('photosFailed')}</p>
    <Button variant="secondary" size="S" onClick={onRetry}>{t('retry')}</Button>
  </>;
}

/**
 * The posts one answer saved: one header for the batch, then each post as the feed's own card with its author. A draft thread
 * (`thread`) is the same cards under its own header, and its link opens the Queue, where drafts are.
 */
export function ChatPostCards({ posts, thread = false, actionable }: { posts: SavedPost[]; thread?: boolean; actionable: boolean }) {
  const t = useTranslations('chatPanel');
  const author = authorOf(useComposerIdentity());
  const composer = useComposerSurface();
  const [now] = useState(() => Date.now());
  return <section className={styles.postCards} data-chat-post-cards>
    <div className={styles.postBatch}>
      <p className={styles.caption}>{thread ? t('threadSaved', { count: posts.length }) : t('postsSaved', { count: posts.length })}</p>
      {actionable ? <ChatLink className={styles.reviewLink} path={thread ? '/dashboard?view=queue' : '/dashboard?view=postStudio'}>
        {thread ? t('openQueue') : t('openReview')}
      </ChatLink> : null}
    </div>
    {posts.map((post) => <SavedPostCard key={post.id} post={post} author={author} now={now} thread={thread} actionable={actionable} composer={composer} />)}
  </section>;
}
