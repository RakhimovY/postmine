'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { MotionItem, MOTION_MS, usePresentItems } from '@/components/ui/use-presence';
import { PostCardHeader } from '../engage/engage-post-card';
import type { ComposerController } from '../composer/use-composer';
import { useInfiniteSentinel } from '../use-infinite-sentinel';
import type { StudioPost } from '@/lib/post-studio/contract';
import { GeneratedGrid } from './generated-grid';
import { useDailyBatch, useDailySettled } from './daily-ensure';
import { notify } from '@/lib/toast';
import { DraftFooter, GeneratedPostCard, PostIcon, PostSettingsMeta, WriterLabel, type GeneratedAuthor } from './generated-post-card';
import { StatusPill } from './status-pill';
import { useReviewPosts } from './studio-lists';
import styles from './post-studio.module.css';
import composerStyles from '../composer/composer.module.css';

 
const REVIEW_PAGE = 12;
const COMPOSER_REVIEW_PAGE = 6;



export function ReviewSection({ author, composer, hideWhenEmpty = false, inComposer = false, onCreateMore }: {
  author: GeneratedAuthor;
  composer: ComposerController | null;
  hideWhenEmpty?: boolean;
  inComposer?: boolean;
  onCreateMore?: () => void;
}) {
  const t = useTranslations('dashboard.postStudio.review');
  const tErrors = useTranslations('dashboard.postStudio.errors');
  const review = useReviewPosts(true, tErrors('loadFailed'));
  const all = review.items;
  const ready = useDailySettled();
  const dailyFailed = useDailyBatch().state === 'failed';
  const tRun = useTranslations('dashboard.postStudio.run');
  // A failed Daily run settles the review as empty; one toast per failure episode (fixed id dedupes across mounts).
  useEffect(() => { if (dailyFailed) notify({ type: 'error', title: tRun('failed'), id: 'post-studio-daily' }); }, [dailyFailed, tRun]);
  const page = inComposer ? COMPOSER_REVIEW_PAGE : REVIEW_PAGE;
  const [limit, setLimit] = useState(page);
  const [pending, setPending] = useState(false);
  const shown = Math.min(limit, all.length);
  // A background Daily batch never blanks a loaded list: loading shows only while an empty list has nothing to show.
  const loading = review.status === 'idle' || (all.length === 0 && (!ready || review.status === 'loading'));
  const posts = all.slice(0, shown);
  const presented = usePresentItems(posts, (post) => post.id);
  const sentinel = useInfiniteSentinel<HTMLDivElement>(ready && shown < all.length && !pending, () => {
    if (inComposer) setLimit((count) => count + page);
    else setPending(true);
  }, shown);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => {
      setLimit((count) => count + page);
      setPending(false);
    }, MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [pending, page]);
  // The composer's block renders only when it has posts: while its list loads it renders nothing, so it never appears and vanishes.
  if (hideWhenEmpty && all.length === 0) return null;
  return (
    <section className={styles.block} data-post-studio-review>
      {inComposer ? <div className={composerStyles.divider} data-review-divider><span className={composerStyles.dividerLine} /><span>{t('divider')}</span><span className={composerStyles.dividerLine} /></div> : null}
      <div className={styles.historyHead}>
        <h2 className={styles.blockTitle}>{t('heading', { count: all.length })}</h2>
        {onCreateMore ? <Button variant="primary" size="S" onClick={onCreateMore}>{t('createMore')}</Button> : null}
      </div>
      {!loading && all.length === 0 ? <p className={styles.muted}>{t('empty')}</p> : (
        <>
        <GeneratedGrid loading={loading || pending}>
          {presented.map(({ key, item, state, order, exited }) => (
            <MotionItem key={key} state={state} order={order} exited={exited} leave="scale">
              <ReviewCard post={item} author={author} composer={composer} />
            </MotionItem>
          ))}
        </GeneratedGrid>
        <div ref={sentinel} />
        </>
      )}
    </section>
  );
}

function ReviewCard({ post, author, composer }: {
  post: StudioPost;
  author: GeneratedAuthor;
  composer: ComposerController | null;
}) {
  const t = useTranslations('dashboard.postStudio');
  const [now] = useState(() => Date.now());
  return (
    <GeneratedPostCard id={post.id} text={post.text} now={now} author={author} imageAssetIds={post.imageAssetIds}
      header={<PostCardHeader icon={<PostIcon post={post} />} trailing={<StatusPill tone={post.status}>{t(`history.status.${post.status}`)}</StatusPill>}>
        <span className={styles.metaLine}><WriterLabel post={post} /><PostSettingsMeta post={post} /></span>
      </PostCardHeader>}
      footer={<DraftFooter post={post} composer={composer} withSource />} />
  );
}
