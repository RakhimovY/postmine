'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { Switch } from '@/components/ui/switch';
import type { Feed, FeedPatchBody, FeedsMode } from './feeds-api';
import type { FeedWriteResult } from './use-feeds-list';
import { FeedExclusions } from './feed-filters';
import { FeedKeywordAdd, FeedKeywordChips } from './feed-keyword-add';
import styles from './feeds.module.css';

/**
 * The Feeds filter sheet (phone bottom sheet and desktop modal, one shared Modal): one column of labelled groups.
 * Sort (topic feeds), Keywords (N) with removable chips and an inline add, Hide posts I replied to, Hide topics.
 * Every write goes through `onPatch`, the toolbar's one patch path, so locks and failure toasts stay in one place.
 */
export function FeedFiltersSheet({ open, onClose, feed, mode, onMode, hideReplied, onHideReplied, locked, pending, onPatch }: {
  open: boolean; onClose: () => void; feed: Feed; mode: FeedsMode; onMode: (mode: FeedsMode) => void;
  hideReplied: boolean; onHideReplied: (hide: boolean) => void; locked: boolean; pending: string | null;
  onPatch: (body: FeedPatchBody, action: string) => Promise<FeedWriteResult>;
}) {
  const t = useTranslations('dashboard.feeds');
  const [draft, setDraft] = useState('');
  const topic = feed.kind === 'topic';
  const busy = locked || !!pending;
  return <Modal open={open} onClose={onClose} title={t('filters')} closeLabel={t('closeFilters')} className={styles.sheet}
    footer={<Button type="button" variant="cta" onClick={onClose}><span>{t('done')}</span></Button>}>
    <div className={styles.sheetBody} data-feed-filters-sheet>
      {topic ? <section className={styles.sheetGroup} aria-labelledby="feed-sheet-sort">
        <h3 id="feed-sheet-sort" className={styles.sectionLabel}>{t('sortLabel')}</h3>
        <SegmentedToggle ariaLabel={t('sortLabel')} fill value={mode} onChange={(next) => onMode(next as FeedsMode)}
          options={[{ value: 'top', label: t('sortTop') }, { value: 'latest', label: t('sortLatest') }]} />
      </section> : null}
      {topic ? <section className={styles.sheetGroup} aria-labelledby="feed-sheet-keywords">
        <h3 id="feed-sheet-keywords" className={styles.sectionLabel}>{t('keywordsCount', { count: feed.keywords.length })}</h3>
        <FeedKeywordChips keywords={feed.keywords} disabled={busy} pendingKeyword={pending}
          removeLabel={(keyword) => t('removeKeyword', { keyword })}
          onRemove={(keyword) => void onPatch({ keywords: feed.keywords.filter((term) => term !== keyword) }, keyword)} />
        <FeedKeywordAdd keywords={feed.keywords} draft={draft} disabled={busy} busy={pending === 'add'} onDraftChange={setDraft}
          onChange={(keywords) => onPatch({ keywords }, 'add')} />
      </section> : null}
      <section className={styles.sheetGroup} aria-label={t('hideReplied')}>
        <Switch labelFirst checked={hideReplied} label={t('hideReplied')} onChange={onHideReplied} />
      </section>
      <section className={styles.sheetGroup} aria-labelledby="feed-sheet-topics">
        <h3 id="feed-sheet-topics" className={styles.sectionLabel}>{t('excludeTopics')}</h3>
        <FeedExclusions value={feed.excludeTopics} disabled={busy} pending={pending}
          onChange={(excludeTopics, topicKey) => void onPatch({ excludeTopics }, topicKey)} />
      </section>
    </div>
  </Modal>;
}
