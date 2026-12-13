'use client';

import { useCallback, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { MessagesSquare } from 'lucide-react';
import type { MyReply } from '@/lib/replies/my-replies';
import { notify } from '@/lib/toast';
import { EmptyState } from '@/components/ui/empty-state';
import { Button } from '@/components/ui/button';
import { Masonry } from '@/components/ui/masonry';
import { EngagePostBodySkeleton, EngagePostThreadSkeleton } from '../engage/engage-post-card-skeleton';
import { xConnectUrl } from '@/components/connections/connect-shared';
import { EndSessionForXReconnect } from '@/components/connections/end-session-for-x-reconnect';
import { useDashNavigation } from '../dash-app-shell';
import { EngageToolbar, EngageToolbarCountSkeleton } from '../engage/engage-toolbar';
import { EngageStickyGroup } from '../engage/engage-layout';
import { Switch } from '@/components/ui/switch';
import { EngagePostCard } from '../engage/engage-post-card';
import { OriginalContext } from '../engage/original-context';
import { replyPost } from '../engage/reply-post-mapper';
import { xPostUrl } from '../feeds/feed-format';
import { activeMyRepliesFilters, DEFAULT_MY_REPLIES_FILTERS, filterMyReplies, myReplyPost, ownReplyMetrics, type MyRepliesFilters, type MyRepliesSort } from './my-replies-filter';
import { useMyReplies } from './use-my-replies';
import { useInfiniteSentinel } from '../use-infinite-sentinel';
import styles from './my-replies.module.css';
import threadStyles from '../engage/engage-thread.module.css';



function MissingOriginalContext({ reply }: { reply: MyReply }) {
  const t = useTranslations('dashboard.myReplies');
  const mentionT = useTranslations('dashboard.mentions');
  const parent = reply.parentAuthor;
  const handle = parent?.handle ? `@${parent.handle}` : parent?.name ?? null;
  const href = reply.parentPostId ? xPostUrl(parent?.handle ?? null, reply.parentPostId)
    : parent?.handle ? `https://x.com/${encodeURIComponent(parent.handle)}` : null;
  return <OriginalContext label={handle ? t('replyingToPost', { handle }) : mentionT('replyingToUnknownPost')} text={null} href={href}
    title={t('openOriginal')} avatar={handle ? { url: parent?.avatarUrl ?? null, fallback: handle.replace('@', '').slice(0, 1).toUpperCase() } : null} />;
}

/**
 * One card per pair (CHANGE 72): their post on top, our sent reply in the shared sent block (the Home replied card, no dim).
 * While the original is not cached the SAME card renders with the shared body skeleton in its body slot, so the sent block
 * and the corner Retry stay mounted; the original landing replaces only that slot (UXR-3). Retry is busy and disabled while
 * its addressed request is pending (UXR-1) and retries THIS parent only.
 */
export function MyReplyPair({ reply, author, now, onRetryOriginal, retryPending = false }: {
  reply: MyReply; author: { name: string; handle: string | null; avatarUrl: string | null; verified: boolean }; now: number; onRetryOriginal?: () => void; retryPending?: boolean;
}) {
  const t = useTranslations('dashboard.myReplies');
  const parentPost = reply.parentContextState === 'available' || reply.parentContextState === 'identity_missing' ? reply.parentPost : null;
  const unknownMetricLabel = (metric: string) => t(`unknownMetrics.${metric}`);
  const sent = { text: reply.text, sentAt: reply.createdAt, author: { name: author.name, handle: author.handle, avatarUrl: author.avatarUrl, verified: author.verified }, metrics: ownReplyMetrics(reply.metrics) };
  const state = parentPost ? 'loaded' : reply.parentContextState === 'not_cached' ? 'loading' : 'unavailable';
  return <div className={threadStyles.thread} data-my-reply-pair={reply.postId}>
    <div data-my-reply-original={reply.parentPostId ?? undefined} data-my-reply-original-state={state}>
      {parentPost
        ? <EngagePostCard post={replyPost(parentPost)} now={now} showReply={false} dimSent={false} unknownMetricLabel={unknownMetricLabel} menuOnAuthorRow sent={sent} />
        : state === 'loading'
          ? <EngagePostCard post={myReplyPost(reply, author)} now={now} showReply={false} dimSent={false} showMenu={false} ownReplyId={reply.postId} permalink={reply.permalink}
              unknownMetricLabel={unknownMetricLabel} sent={sent} bodyPlaceholder={<EngagePostBodySkeleton />}
              identityAction={onRetryOriginal === undefined ? undefined : <Button variant="ghost" size="S" type="button" loading={retryPending} disabled={retryPending} onClick={onRetryOriginal}><span>{t('retry')}</span></Button>} />
          : <EngagePostCard post={myReplyPost(reply, author)} now={now} showReply={false} ownReplyId={reply.postId} permalink={reply.permalink} menuOnAuthorRow
              header={<MissingOriginalContext reply={reply} />} unknownMetricLabel={unknownMetricLabel} />}
    </div>
  </div>;
}

/** The reader's first page (parseMyRepliesQuery's default limit): the loading skeleton shows at most this many pairs. */
const FIRST_PAGE = 20;

/** `initialCount` is the server's stored own-reply count for the first frame (null = unknown: a four-pair skeleton). */
export function MyRepliesScreen({ initialCount = null }: { initialCount?: number | null } = {}) {
  const t = useTranslations('dashboard.myReplies');
  const stateT = useTranslations('dashboard.postsV3.replies');
  const locale = useLocale();
  const navigation = useDashNavigation();
  const [filters, setFilters] = useState<MyRepliesFilters>(DEFAULT_MY_REPLIES_FILTERS);
  const [now] = useState(() => Date.now());
  const onFailure = useCallback(() => { notify({ type: 'error', title: t('loadFailed') }); }, [t]);
  const list = useMyReplies(onFailure);
  // Only a page/sort identity change may re-arm the footer; pending is not new reader intent.
  const sentinelRef = useInfiniteSentinel<HTMLDivElement>(Boolean(list.nextCursor) && !list.pending, list.loadMore, `${filters.sort}:${list.replies.length}:${list.nextCursor}`);
  const disconnected = list.accountState === 'never_connected';
  const visible = useMemo(() => filterMyReplies(list.replies, filters), [list.replies, filters]);
  const activeCount = activeMyRepliesFilters(filters);
  const author = { name: navigation.profileName, handle: navigation.profileHandle ?? null, avatarUrl: navigation.mobileProfile.avatarUrl, verified: navigation.mobileProfile.verified };
  const sort = (next: MyRepliesSort) => {
    if (next === filters.sort) return;
    setFilters((current) => ({ ...current, sort: next }));
    list.restart(next);
  };
  const numeric = (name: 'minViews' | 'minLikes') => <label className={styles.minimum}>{t(name)}<input type="number" min={0} step={1} inputMode="numeric" value={filters[name] || ''} placeholder="0" onChange={(event) => {
    const value = Number(event.currentTarget.value);
    setFilters((current) => ({ ...current, [name]: Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0 }));
  }} /></label>;
  const filterContent = <>
    <h3 className={styles.filterTitle}>{t('performance')}</h3>
    <div className={styles.minima}>{numeric('minViews')}{numeric('minLikes')}</div>
    <h3 className={styles.filterTitle}>{t('content')}</h3>
    <div className={styles.switches}>
      <Switch label={t('hasMedia')} checked={filters.hasMedia} onChange={(hasMedia) => setFilters((current) => ({ ...current, hasMedia }))} />
      <Switch label={t('verifiedOnly')} checked={filters.verifiedOnly} onChange={(verifiedOnly) => setFilters((current) => ({ ...current, verifiedOnly }))} />
    </div>
    <div className={styles.filterFooter}><span>{t('matches', { count: visible.length })}</span>{activeCount > 0 ? <Button variant="ghost" size="S" type="button" onClick={() => { setFilters(DEFAULT_MY_REPLIES_FILTERS); list.restart('recent'); }}><span>{t('reset')}</span></Button> : null}</div>
  </>;

  return <section className={styles.section} aria-label={t('title')} data-my-replies-section>
    <EngageStickyGroup>
    <EngageToolbar kind="my-replies" filterContent={filterContent} filterClassName={styles.filterPopover} activeFilterCount={activeCount} count={list.pending && list.replies.length === 0 ? <span className={styles.toolbarCount}><EngageToolbarCountSkeleton /></span> : <span className={styles.toolbarCount}>{t('count', { count: visible.length })}</span>}
      showHideReplied={false} sort={filters.sort} onSort={(next) => sort(next as MyRepliesSort)} sortOptions={(['recent', 'views', 'likes', 'interactions'] as const).map((value) => ({ value, label: t(`sorts.${value}`) }))}
      labels={{ toolbar: t('toolbar'), filters: t('filters'), filterTitle: t('filterTitle'), sort: t('sortBy'), badge: t('activeFilters', { count: activeCount }) }} />
    </EngageStickyGroup>
    <div className={styles.list} aria-busy={list.pending || undefined}>
      <Masonry>
      {visible.map((reply) => <MyReplyPair key={reply.postId} reply={reply} author={author} now={now}
        onRetryOriginal={() => { void list.retryOriginal(reply); }} retryPending={list.originalPending.includes(reply.postId)} />)}
      {list.pending && list.replies.length === 0 && initialCount !== 0 ? Array.from({ length: Math.min(initialCount ?? 4, FIRST_PAGE) }, (_, index) => <div key={index} className={threadStyles.thread} aria-hidden="true" data-my-replies-skeleton>
        <div><EngagePostThreadSkeleton /></div>
      </div>) : null}
        {list.pending && list.replies.length > 0 ? [0, 1].map((index) => <div key={`more-${index}`} data-my-replies-more-skeleton><div className={threadStyles.thread} aria-hidden="true"><div><EngagePostThreadSkeleton /></div></div></div>) : null}
        {list.nextCursor ? <div key="more" ref={sentinelRef} className={styles.moreSentinel} data-my-replies-more aria-hidden="true" /> : null}
      </Masonry>
    </div>
    {list.accountState === 'reconnect_required' ? <EndSessionForXReconnect /> : null}
    {list.accountState && list.accountState !== 'reconnect_required' ? <EmptyState icon={<MessagesSquare size={20} />} title={disconnected ? stateT('neverConnectedTitle') : t('emptyTitle')}
      action={disconnected ? <a className="btn btn-accent btn-sm" href={xConnectUrl(`/${locale}/dashboard?view=myReplies`)}>{stateT('connect')}</a> : undefined} /> : null}
    {(list.pending ? initialCount === 0 && list.replies.length === 0 : list.successful) && visible.length === 0 ? <EmptyState icon={<MessagesSquare size={20} />} title={activeCount > 0 ? t('noMatches') : t('emptyTitle')} description={activeCount > 0 ? undefined : t('emptyBody')} /> : null}
    {list.failed && !list.successful ? <Button variant="secondary" size="S" type="button" className={styles.loadMore} disabled={list.pending} aria-busy={list.pending || undefined} onClick={list.retry}><span>{t('retry')}</span></Button> : null}
  </section>;
}
