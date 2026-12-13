'use client';

import { Popover } from '@base-ui/react/popover';
import { ArrowUpRight, ChevronDown, Plus, SquarePen, UsersRound, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import { MenuRow } from '@/components/ui/menu-row';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { EngageToolbar, EngageToolbarCountSkeleton } from '../engage/engage-toolbar';
import type { Feed, FeedPatchBody, FeedsMode } from './feeds-api';
import type { FeedsList, FeedWriteResult } from './use-feeds-list';
import { FeedFiltersSheet } from './feed-filters-sheet';
import { FeedKeywordAdd } from './feed-keyword-add';
import styles from './feeds.module.css';

/** Keyed by feed identity, never by patch/reload: saved edits keep the popover mounted. */
export function FeedToolbar({ list, active, mode, onMode, hideReplied, onHideReplied, count, onEdit, onNew }: {
  list: FeedsList; active: Feed; mode: FeedsMode; onMode: (mode: FeedsMode) => void;
  hideReplied: boolean; onHideReplied: (hide: boolean) => void; count: number | 'loading' | null;
  onEdit: (feed: Feed) => void; onNew: () => void;
}) {
  const t = useTranslations('dashboard.feeds');
  const [open, setOpen] = useState<'switcher' | 'keywords' | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const flight = useRef(false);
  const locked = list.locked.has(active.id);
  const patch = async (body: FeedPatchBody, action: string): Promise<FeedWriteResult> => {
    if (locked || flight.current) return { ok: false, status: 409, code: 'locked' };
    flight.current = true;
    setPending(action);
    const result = await list.patchFeed(active.id, body);
    flight.current = false;
    setPending(null);
    if (!result.ok && result.code !== 'locked') {
      notify({ type: 'error', title: t('saveFailed') });
    }
    return result;
  };
  const edit = (feed: Feed) => { setOpen(null); onEdit(feed); };
  const create = () => { setOpen(null); onNew(); };
  const popup = (kind: NonNullable<typeof open>) => ({ open: open === kind, onOpenChange: (next: boolean) => setOpen(next ? kind : null) });
  const activeCount = active.excludeTopics.length + (hideReplied ? 1 : 0);
  const sheet = <FeedFiltersSheet open={filtersOpen} onClose={() => setFiltersOpen(false)} feed={active} mode={mode} onMode={onMode}
    hideReplied={hideReplied} onHideReplied={onHideReplied} locked={locked} pending={pending} onPatch={patch} />;
  return <>{sheet}<EngageToolbar kind={active.kind}
    labels={{ toolbar: t('toolbar'), filters: t('filters'), filterTitle: t('filters'), badge: t('activeFilters', { count: activeCount }), hideReplied: t('hideReplied'), sort: t('sortLabel'), top: t('sortTop'), latest: t('sortLatest') }}
    activeFilterCount={activeCount} count={count === 'loading' ? <EngageToolbarCountSkeleton /> : count !== null ? t('postsCount', { count }) : null}
    hideReplied={hideReplied} onHideReplied={onHideReplied} sort={active.kind === 'topic' ? mode : undefined} onSort={(next) => onMode(next as FeedsMode)}
    onFilterClick={() => setFiltersOpen(true)} filterContent={null}
    afterToolbar={list.reconcileFailed ? <div className={styles.pageRetry}><Button variant="secondary" size="S" onClick={() => void list.reconcile()}><span>{t('retry')}</span></Button></div> : null}
    beforeFilters={<>
          <Popover.Root {...popup('switcher')}>
            <Popover.Trigger className={styles.feedTrigger} aria-label={t('chooseFeed', { name: active.name })}>
              {active.kind === 'people' ? <UsersRound size={14} aria-hidden="true" /> : null}
              <span className={styles.feedTriggerName}>{active.name}</span><ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
            </Popover.Trigger>
            <Popover.Portal><Popover.Positioner align="start" sideOffset={8} collisionPadding={12} className={styles.headerPositioner}>
              <Popover.Popup className={styles.headerPopover} aria-label={t('feedList')} data-feed-switcher>
                {(['topic', 'people'] as const).map((kind) => <div key={kind} className={styles.menuGroup}>
                  <h2 className={styles.menuLabel}>{t(kind === 'topic' ? 'topicGroup' : 'peopleGroup')}</h2>
                  {list.feeds.filter((feed) => feed.kind === kind).slice().sort((a, b) => a.position - b.position).map((feed) => <MenuRow key={feed.id} selected={feed.id === active.id}
                    onSelect={() => { setOpen(null); list.selectFeed(feed.id); }}
                    trailing={<button type="button" className={styles.headerIcon} aria-label={t('editFeedAria', { name: feed.name })}
                      disabled={list.locked.has(feed.id)} onClick={() => edit(feed)}><SquarePen size={14} aria-hidden="true" /></button>}>
                    {feed.name}
                  </MenuRow>)}
                </div>)}
                <button type="button" className={styles.menuNew} onClick={create}><Plus size={14} aria-hidden="true" /><span>{t('newFeed')}</span></button>
              </Popover.Popup>
            </Popover.Positioner></Popover.Portal>
          </Popover.Root>
        {active.kind === 'topic' ? <Popover.Root {...popup('keywords')}>
          <Popover.Trigger className={styles.keywordTrigger} aria-label={t('keywordsCount', { count: active.keywords.length })}><span className={styles.keywordsFull}>{t('keywordsCount', { count: active.keywords.length })}</span><span className={styles.keywordsShort} aria-hidden="true">{active.keywords.length}</span><ChevronDown size={14} className={styles.chevron} aria-hidden="true" /></Popover.Trigger>
          <Popover.Portal><Popover.Positioner align="start" sideOffset={8} collisionPadding={12} className={styles.headerPositioner}>
            <Popover.Popup className={styles.headerPopover} aria-label={t('keywordsAria')} data-feed-keywords>
              <h2 className={styles.popoverTitle}>{t('keywordsAria')}</h2>
              <div className={styles.keywordRows}>
                {active.keywords.map((keyword) => <div key={keyword} className={styles.keywordRow}>
                  <span>{keyword}</span><Button type="button" variant="tool" aria-label={t('removeKeyword', { keyword })}
                    disabled={locked || !!pending || active.keywords.length <= 1} aria-busy={pending === keyword || undefined}
                    onClick={() => void patch({ keywords: active.keywords.filter((term) => term !== keyword) }, keyword)}><X size={14} aria-hidden="true" /></Button>
                </div>)}
              </div>
              <FeedKeywordAdd keywords={active.keywords} draft={draft} disabled={locked || !!pending} busy={pending === 'add'} onDraftChange={setDraft} onChange={(keywords) => patch({ keywords }, 'add')} />
              <div className={styles.popoverEdit}><MenuRow onSelect={() => edit(active)} disabled={locked} trailingIcon={<ArrowUpRight size={14} aria-hidden="true" />}>{t('editSettings')}</MenuRow></div>
            </Popover.Popup>
          </Popover.Positioner></Popover.Portal>
        </Popover.Root> : null}
    </>} /></>;
}

const noop = () => {};

/** The toolbar's loading shape: the same EngageToolbar with shimmer triggers and count, inert until the list is ready. */
export function FeedToolbarSkeleton({ mode }: { mode: FeedsMode }) {
  const t = useTranslations('dashboard.feeds');
  return <div inert aria-hidden="true" data-feed-toolbar-skeleton>
    <EngageToolbar
      labels={{ toolbar: t('toolbar'), filters: t('filters'), filterTitle: t('excludeTopics'), badge: '', hideReplied: t('hideReplied'), sort: t('sortLabel'), top: t('sortTop'), latest: t('sortLatest') }}
      activeFilterCount={0} count={<EngageToolbarCountSkeleton />} hideReplied onHideReplied={noop} sort={mode} onSort={noop}
      filterContent={null}
      beforeFilters={<>
        <Skeleton className={`${styles.triggerSkeleton} ${styles.triggerSkeletonFeed}`} />
        <Skeleton className={`${styles.triggerSkeleton} ${styles.triggerSkeletonKeyword}`} />
      </>} />
  </div>;
}
