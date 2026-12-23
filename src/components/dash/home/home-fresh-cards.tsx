'use client';

import { useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { MotionItem, usePresentItems } from '@/components/ui/use-presence';
import { useProducts } from '@/components/context/products/product-model';
import { PostCardHeader } from '../engage/engage-post-card';
import { Button } from '@/components/ui/button';
import { useOptionalDashNavigation } from '../dash-navigation';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';
import type { FeedViewer } from '../engage/reply-block';
import type { ComposerController } from '../composer/use-composer';
import { useReviewPosts } from '../post-studio/studio-lists';
import { useDailyBatch, useDailySettled } from '../post-studio/daily-ensure';
import { DraftFooter, GeneratedPostCard, PostSettingsMeta } from '../post-studio/generated-post-card';
import styles from '../post-studio/post-studio.module.css';

/** Home's draft slots: two Daily posts (the main product's and one about the account, or two about the account). */
const DAILY_HOME_SLOTS = 2;



export function useHomeFreshCards({ composer, viewer, connected }: {
  composer: ComposerController;
  viewer: Omit<FeedViewer, 'drafts'> & { name?: string | null; handle?: string | null };
  connected: boolean;
}): { elements: ReactNode[]; count: number } {
  const t = useTranslations('dashboard.postStudio.fresh');
  const tErrors = useTranslations('dashboard.postStudio.errors');
  const review = useReviewPosts(connected, tErrors('loadFailed'));
  const dailySettled = useDailySettled();
  const aboutMissing = useDailyBatch().reason === 'about_missing';
  const navigation = useOptionalDashNavigation();
  const reviewSettled = review.status === 'ready' || review.status === 'error';
  const ready = !connected || (dailySettled && reviewSettled);
  const [now] = useState(() => Date.now());
  const products = useProducts();
  const mainProduct = products.find((product) => product.main);
  const mainName = mainProduct ? (mainProduct.name ?? mainProduct.host) : null;
  const shown = review.items
    .filter((post) => post.writer === null && (post.about === 'profile' || mainName !== null))
    .slice(0, DAILY_HOME_SLOTS);
  const presented = usePresentItems(ready ? shown : [], (post) => post.id);
  const author = {
    name: viewer.name ?? null, handle: viewer.handle?.replace(/^@/, '') ?? null, avatarUrl: viewer.avatarUrl ?? null, verified: viewer.verified === true,
  };

  if (!ready) {
    return { count: DAILY_HOME_SLOTS, elements: [0, 1].map((index) => <EngagePostCardSkeleton key={`daily-${index}`} reply />) };
  }
  const aboutLine = aboutMissing ? (
    <p key="daily-about-missing" className={styles.muted} data-daily-about-missing>
      {t('aboutMissing')} <Button type="button" variant="inline" onClick={() => navigation?.selectNavItem('context')}>{t('aboutLink')}</Button>
    </p>
  ) : null;
  return {
    count: shown.length + (aboutMissing ? 1 : 0),
    elements: [aboutLine, ...presented.map(({ key, item: post, state, order, exited }) => (
      <MotionItem key={key} state={state} order={order} exited={exited} leave="scale">
        <GeneratedPostCard id={post.id} text={post.text} now={now} author={author}
          header={<PostCardHeader icon={<QuillWrite01Icon size={14} />}><span className={styles.metaLine}><b>{t('title')}</b><PostSettingsMeta post={post} /></span></PostCardHeader>}
          footer={<DraftFooter post={post} composer={composer} />} />
      </MotionItem>
    ))],
  };
}
