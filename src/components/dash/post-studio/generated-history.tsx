'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { MotionItem, usePresentItems } from '@/components/ui/use-presence';
import { PostCardHeader } from '../engage/engage-post-card';
import type { ComposerController } from '../composer/use-composer';
import { useInfiniteSentinel } from '../use-infinite-sentinel';
import type { StudioPostStatus } from '@/lib/post-studio/contract';
import { GeneratedGrid } from './generated-grid';
import { DraftFooter, GeneratedPostCard, PostIcon, PostSettingsMeta, WriterLabel, type GeneratedAuthor } from './generated-post-card';
import { StatusPill } from './status-pill';
import { StatusFilter } from './status-filter';
import { useHistoryPosts } from './studio-lists';
import styles from './post-studio.module.css';

/** The status filter's rows, in menu order. Every post has one of these statuses, so a full selection shows all. */
const FILTER_STATUSES: readonly StudioPostStatus[] = ['new', 'used', 'drafted', 'scheduled', 'posted', 'dismissed'];



export function GeneratedHistory({ author, composer }: { author: GeneratedAuthor; composer: ComposerController | null }) {
  const t = useTranslations('dashboard.postStudio');
  const tErrors = useTranslations('dashboard.postStudio.errors');
  const locale = useLocale();
  const [selected, setSelected] = useState<readonly StudioPostStatus[]>(FILTER_STATUSES);
  const { slice, loadMore } = useHistoryPosts(selected, tErrors('loadFailed'));
  const posts = slice.items;
  const loading = selected.length > 0 && (slice.status === 'idle' || (slice.status === 'loading' && posts.length === 0));
  const presented = usePresentItems(posts, (post) => post.id);
  const more = slice.next !== null && !slice.loadingMore && !loading;
  const sentinel = useInfiniteSentinel<HTMLDivElement>(more, loadMore, posts.length);
  const [now] = useState(() => Date.now());
  const dateFormat = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return (
    <section className={styles.block} data-generated-history>
      <div className={styles.historyHead}>
        <div>
          <h2 className={styles.blockTitle}>{t('history.title')}</h2>
          <p className={styles.muted}>{t('history.retention')}</p>
        </div>
        <StatusFilter statuses={FILTER_STATUSES} selected={selected} onChange={setSelected} label={(status) => t(`history.status.${status}`)}
          allLabel={t('history.filter.all')} someLabel={(count) => t('history.filter.some', { count })} />
      </div>
      {!loading && posts.length === 0 ? <p className={styles.muted}>{t('history.filter.empty')}</p> : (
        <GeneratedGrid loading={loading || slice.loadingMore}>
          {presented.map(({ key, item: post, state, order, exited }) => (
            <MotionItem key={key} state={state} order={order} exited={exited} leave="scale">
              <GeneratedPostCard id={post.id} text={post.text} now={now} author={author} imageAssetIds={post.imageAssetIds}
                header={<PostCardHeader icon={<PostIcon post={post} />} trailing={<StatusPill tone={post.status}>{t(`history.status.${post.status}`)}</StatusPill>}>
                  <span><span className={styles.metaLine}><WriterLabel post={post} /><PostSettingsMeta post={post} /></span>{' · '}{dateFormat.format(new Date(`${post.localDay}T00:00:00Z`))}</span>
                </PostCardHeader>}
                footer={<DraftFooter post={post} composer={composer} withDismiss={false} withSource />} />
            </MotionItem>
          ))}
        </GeneratedGrid>
      )}
      {more ? <div ref={sentinel} /> : null}
    </section>
  );
}
