'use client';




import { useTranslations } from 'next-intl';
import { Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Masonry } from '@/components/ui/masonry';
import { PresetChip } from '@/components/ui/preset-chip';
import { FEED_PRESETS } from '@/lib/feeds/presets';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';
import { EngageStickyGroup } from '../engage/engage-layout';
import { FeedPasteBar } from './feed-paste';
import { FeedToolbarSkeleton } from './feed-toolbar';
import type { FeedsShapeMode } from './feeds-shape';
import { FeedsHowCard, HOW_DISMISSED_STORAGE_KEY, useHowOpen } from './feeds-how';
import styles from './feeds.module.css';

const SKELETON_CARDS = 3;
const noop = () => {};

/** The posts list while the feed loads: the first page's rows, in the loaded Masonry columns. */
export function FeedsListSkeleton() {
  return <div className={styles.list} aria-busy="true">
    <Masonry>
      {Array.from({ length: SKELETON_CARDS }, (_, index) => <EngagePostCardSkeleton key={index} />)}
    </Masonry>
  </div>;
}

/**
 * The zero-feed chooser while the list loads: the same markup and classes as FeedEmptyChooser, inert. Its controls are
 * disabled (as they are while the screen is not yet interactive) and drawn at full opacity so the loading page matches
 * the loaded one. It is hidden from assistive tech: the copy is static and the controls are inert.
 */
export function FeedChooserSkeleton() {
  const t = useTranslations('dashboard.feeds.chooser');
  return <section className={`${styles.chooser} ${styles.chooserLoading}`} aria-hidden="true" data-feeds-chooser-skeleton>
    <div className={styles.chooserIcon}><Search size={32} aria-hidden="true" /></div>
    <h2 className={styles.chooserTitle}>{t('title')}</h2>
    <p className={styles.chooserDescription}>{t('description')}</p>
    <div className={styles.chooserChips}>
      {FEED_PRESETS.map((preset) => <PresetChip key={preset.slug} label={preset.name} selected={false}
        tooltip={preset.keywords.join(', ')} disabled onClick={noop} />)}
    </div>
    <div className={styles.chooserDivider}>{t('divider')}</div>
    <div className={styles.chooserForm}>
      <input type="text" className={styles.chooserInput} aria-label={t('searchLabel')} placeholder={t('placeholder')} disabled />
      <Button type="button" variant="cta" className={styles.chooserPrimary} disabled>
        <span>{t('start')}</span>
      </Button>
    </div>
  </section>;
}

/**
 * The Feeds gate's loading page. A project that had feeds shows the real control shape (the paste row stays inert until the
 * screen mounts, because nothing can be fetched before the context read settles); any other mode shows the chooser shape.
 */
export function FeedsPageSkeleton({ mode }: { mode: FeedsShapeMode | null }) {
  const howOpen = useHowOpen(HOW_DISMISSED_STORAGE_KEY);
  if (mode !== 'feeds') return <div data-feeds-skeleton><FeedChooserSkeleton /></div>;
  return <div className={styles.page} data-feeds-skeleton>
    <EngageStickyGroup paste={<div inert aria-hidden="true"><FeedPasteBar onFetched={noop} /></div>} scrollAway={howOpen ? <FeedsHowCard /> : null}>
      <FeedToolbarSkeleton mode="top" />
    </EngageStickyGroup>
    <FeedsListSkeleton />
  </div>;
}
