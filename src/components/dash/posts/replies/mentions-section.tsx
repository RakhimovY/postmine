'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { EndSessionForXReconnect } from '@/components/connections/end-session-for-x-reconnect';
import { ExternalLink, RefreshCw, Undo2 } from 'lucide-react';
import { EngageToolbar } from '../../engage/engage-toolbar';
import { EngageStickyGroup } from '../../engage/engage-layout';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { EngagePostCard } from '../../engage/engage-post-card';
import { EngagePostCardSkeleton } from '../../engage/engage-post-card-skeleton';
import { ReplyChainBox, chainRootOf } from '../../engage/reply-chain';
import { EngageToolbarCountSkeleton } from '../../engage/engage-toolbar';
import { replyPost } from '../../engage/reply-post-mapper';
import type { FeedViewer } from '../../engage/reply-block';
import { forgetReplied, useRepliedMarks } from '../../engage/replied-marks';
import { useInfiniteSentinel } from '../../use-infinite-sentinel';
import { EndLine } from '../../end-line';
import { notify } from '@/lib/toast';
import { Masonry } from '@/components/ui/masonry';
import { formatRefreshWait, useCooldownClock } from '../workspace-refresh-action';
import { DEFAULT_MENTION_FILTERS, filterMentions, loadedMentions, type MentionFilters } from './mentions-filter';
import type { RepliesController } from './use-replies';
import styles from './mentions.module.css';

export type MentionOwnAuthor = { id: string | null; name: string | null; handle: string | null; avatarUrl: string | null };

/** The Mentions loading list: four engage card shapes in the shared masonry. One component for the loaded section and the first paint. */
export function MentionsLoadingList() {
  return <Masonry aria-busy="true" data-replies-skeleton>{[0, 1, 2, 3].map((index) => <EngagePostCardSkeleton key={index} />)}</Masonry>;
}

export function MentionsSection({ controller, viewer, ownAuthor }: { controller: RepliesController; viewer: FeedViewer; ownAuthor: MentionOwnAuthor }) {
  const t = useTranslations('dashboard.mentions');
  const stateT = useTranslations('dashboard.postsV3.replies');
  const filters = controller.filters.mention ?? DEFAULT_MENTION_FILTERS;
  const setFilters = (update: (current: MentionFilters) => MentionFilters) => controller.setFilters({ ...controller.filters, mention: update(filters) });
  const [hiddenAuthors, setHiddenAuthors] = useState<ReadonlySet<string>>(new Set());
  const skipsInFlight = useRef(new Set<string>());
  const clearInFlight = useRef(false);
  const [clearing, setClearing] = useState(false);
  // Infinite scroll (no Load more): the sentinel after the feed loads the next stored page as it nears the page scroller's viewport.
  const { hasMoreRoots, loadMoreRoots, roots } = controller;
  // Re-armed on every change that can unblock a request: a page landing, a sync settling, a page finishing (a page with no visible rows still re-checks).
  const sentinelRef = useInfiniteSentinel<HTMLDivElement>(hasMoreRoots, loadMoreRoots, `${roots.length}:${controller.syncing}:${controller.loadingMoreRoots}`);
  const now = useCooldownClock(controller.refreshDisabledUntil);
  const deadline = controller.refreshDisabledUntil ? Date.parse(controller.refreshDisabledUntil) : 0;
  const cooling = deadline > now;
  const refreshDisabled = controller.syncing || cooling || controller.state === 'never_connected' || controller.state === 'reconnect_required';
  const sort = controller.filters.sort === 'most_liked' ? 'top' : 'latest';
  const all = useMemo(() => loadedMentions(controller.roots), [controller.roots]);
   
  // unless its PNG handoff still holds it; with it off the card stays, dimmed by the shared card.
  const { marks, held } = useRepliedMarks(viewer.projectId);
  const available = useMemo(() => all.filter(({ target }) => !hiddenAuthors.has(target.author.id) && (controller.filters.status !== 'needs'
    || (target.responseLabel !== 'replied' && (!marks.has(target.id) || held.has(target.id))))), [all, hiddenAuthors, controller.filters.status, marks, held]);
  // The server's answered label makes this browser's mark for the mention redundant.
  const serverAnswered = all.flatMap(({ target }) => target.responseLabel === 'replied' ? [target.id] : []).join(',');
  useEffect(() => { if (serverAnswered) forgetReplied(viewer.projectId, serverAnswered.split(',')); }, [serverAnswered, viewer.projectId]);
  const visible = useMemo(() => filterMentions(available, filters, sort, hiddenAuthors), [available, filters, sort, hiddenAuthors]);
  const activeCount = Object.values(filters).filter((value) => typeof value === 'boolean' ? value : value > 0).length
    + Number(controller.filters.source !== 'all');
  const observedIds = visible.flatMap(({ target, context }) => context ? [target.id, context.id] : [target.id]).join(',');
  useEffect(() => observedIds ? controller.observePosts(observedIds.split(',')) : undefined, [controller.observePosts, observedIds]);

  const hideAuthor = async (authorId: string, handle: string | null) => {
    if (skipsInFlight.current.has(authorId) || clearInFlight.current) return;
    skipsInFlight.current.add(authorId);
    setHiddenAuthors((current) => new Set(current).add(authorId));
    try {
      await controller.updateAuthorSkips(authorId);
      notify({ type: 'success', title: handle ? t('hidden', { handle }) : t('hiddenUnknown') });
    } catch {
      setHiddenAuthors((current) => { const next = new Set(current); next.delete(authorId); return next; });
      notify({ type: 'error', title: t('skipFailed') });
    } finally { skipsInFlight.current.delete(authorId); }
  };
  const clearSkips = async () => {
    if (clearInFlight.current || skipsInFlight.current.size > 0) return;
    clearInFlight.current = true; setClearing(true);
    try {
      await controller.updateAuthorSkips(null);
      setHiddenAuthors(new Set());
      notify({ type: 'success', title: t('skipsCleared') });
    }
    catch { notify({ type: 'error', title: t('clearFailed') }); }
    finally { clearInFlight.current = false; setClearing(false); }
  };
  const numeric = (name: 'minLikes' | 'minRetweets' | 'minViews' | 'minFollowers') => (
    <label className={styles.minimum}>{t(name)}<input type="number" min={0} step={1} inputMode="numeric" value={filters[name]} onChange={(event) => {
      const value = Number(event.currentTarget.value);
      setFilters((current) => ({ ...current, [name]: Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0 }));
    }} /></label>
  );
  const filterContent = <>
    <h3 className={styles.filterTitle}>{t('engagement')}</h3>
    <div className={styles.engagement}>{numeric('minLikes')}{numeric('minRetweets')}{numeric('minViews')}</div>
    <h3 className={styles.filterTitle}>{t('mentionType')}</h3>
    <div className={styles.types} role="group" aria-label={t('mentionType')}>{(['all', 'mine', 'other'] as const).map((source) => <button type="button" className={`btn btn-sm ${controller.filters.source === source ? 'btn-accent' : 'btn-ghost'}`} key={source} aria-pressed={controller.filters.source === source} onClick={() => controller.setFilters({ ...controller.filters, source })}>{t(source)}</button>)}</div>
    <h3 className={styles.filterTitle}>{t('author')}</h3>
    <div className={styles.authorFilters}>{numeric('minFollowers')}<Switch label={t('verifiedOnly')} checked={filters.verifiedOnly} onChange={(verifiedOnly) => setFilters((current) => ({ ...current, verifiedOnly }))} /></div>
    <div className={styles.filterFooter}><span>{t('matches', { count: visible.length, total: controller.scopeTotal })}</span>{activeCount > 0 ? <Button variant="ghost" size="S" onClick={() => {
      controller.setFilters({ ...controller.filters, source: 'all', mention: DEFAULT_MENTION_FILTERS });
    }}>{t('reset')}</Button> : null}</div>
  </>;
  const loading = available.length === 0 && (controller.state === 'initial_sync' || controller.state === 'partial_zero');
  const disconnected = controller.state === 'never_connected';
  const emptyTitle = disconnected ? stateT('neverConnectedTitle')
    : controller.state === 'budget_paused' ? stateT('budgetTitle')
    : activeCount > 0 || controller.state === 'no_filter_matches' ? stateT('noMatchesTitle') : stateT('emptyTitle');

  return <section className={styles.section} aria-label={t('title')} data-mentions-section data-replies-state={controller.state}>
    <div className={styles.content}>
    <EngageStickyGroup>
    <EngageToolbar kind="mentions" filterDataAttribute="data-mentions-filters" filterContent={filterContent} filterClassName={styles.filterPopover}
      activeFilterCount={activeCount} count={loading ? <span className={styles.count}><EngageToolbarCountSkeleton /></span> : <span className={styles.count}>{t('count', { count: visible.length })}</span>}
      hideReplied={controller.filters.status === 'needs'} onHideReplied={(hide) => controller.setFilters({ ...controller.filters, status: hide ? 'needs' : 'all' })}
      sort={sort} onSort={(next) => controller.setFilters({ ...controller.filters, sort: next === 'top' ? 'most_liked' : 'newest' })}
      labels={{ toolbar: t('toolbar'), filters: t('filters'), filterTitle: t('filterTitle'), badge: t('activeFilters', { count: activeCount }), hideReplied: t('hideReplied'), sort: t('sort'), top: t('top'), latest: t('latest'), menu: t('more') }}
      menuItems={[
        { id: 'refresh', label: t('refresh'), icon: <RefreshCw size={16} className={controller.syncing || cooling ? styles.spinning : undefined} />, description: cooling ? formatRefreshWait(deadline - now) : undefined, disabled: refreshDisabled, onSelect: controller.refresh },
        { id: 'open-mentions', label: t('openOnX'), icon: <ExternalLink size={16} />, onSelect: () => { window.open('https://x.com/notifications/mentions', '_blank', 'noopener,noreferrer'); } },
        { id: 'clear-skips', label: t('clearSkips'), icon: <Undo2 size={16} />, disabled: controller.skippedAuthorCount === 0 || clearing, onSelect: () => { void clearSkips(); } },
      ]} />
    </EngageStickyGroup>
    <div className={styles.feed} data-replies-feed>
      <Masonry>
      {visible.map(({ target, chain }) => <EngagePostCard key={target.id} mention menuOnAuthorRow post={replyPost(target)} now={now} viewer={viewer} identityPending={target.author.identityState === 'loading'} badgePending={target.author.verified === null} header={<ReplyChainBox root={chainRootOf(chain)} />}
        permalink={target.permalink ?? `https://x.com/i/status/${target.id}`}
        hide={{ label: t('hideAccount'), disabled: !/^\d{1,20}$/.test(target.author.id), onSelect: () => { void hideAuthor(target.author.id, target.author.handle); } }}
        sent={target.responseLabel === 'replied' ? { text: null, sentAt: null, author: { name: ownAuthor.name, handle: ownAuthor.handle, avatarUrl: ownAuthor.avatarUrl, verified: viewer.verified === true } } : null}
        onAnswered={(result, text) => controller.recordReplyPublished(target.id, { remotePostId: result.replyPostId, text, url: result.permalink, publishedAt: new Date().toISOString(), authorId: ownAuthor.id, authorName: ownAuthor.name, authorHandle: ownAuthor.handle, authorAvatarUrl: ownAuthor.avatarUrl })} />)}
        {controller.loadingMoreRoots ? [0, 1].map((index) => <div key={`more-${index}`} data-replies-more-skeleton><EngagePostCardSkeleton /></div>) : null}
        {hasMoreRoots ? <div key="more-roots" ref={sentinelRef} className={styles.moreSentinel} data-replies-more-roots aria-hidden="true" /> : null}
      </Masonry>
      {!hasMoreRoots && !loading && visible.length > 0 ? <EndLine data-mentions-end>{t('endOfMentions')}</EndLine> : null}
      {controller.state === 'reconnect_required' ? <EndSessionForXReconnect /> : loading ? <MentionsLoadingList /> : visible.length === 0 && controller.state !== 'sync_error' ? <div className={styles.empty} data-replies-state-block><h2>{emptyTitle}</h2>{disconnected ? <Button variant="cta" size="S" type="button" onClick={controller.reconnect}><span>{stateT('connect')}</span></Button> : null}</div> : null}
      {/* The sentinel and the next-page skeleton are masonry items: the shortest column takes them, and the trigger is that column's bottom. */}
    </div>
    </div>
  </section>;
}
