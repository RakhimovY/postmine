'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Grid2X2, Search, Table2 } from 'lucide-react';
import type { OwnPost } from '@/lib/x-analytics/types';
import { notify } from '@/lib/toast';
import { reportClientError } from '@/lib/telemetry/client-reporter';
import { RANKED_POST_COUNT, RANKED_POST_SKELETON_LINES } from '@/components/dash/engage/ranked-post-text';
import { Masonry } from '@/components/ui/masonry';
import { TableState } from '@/components/ui/table-state';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { ColumnTabs } from '@/components/ui/column-tabs';
import { Hint } from '@/components/ui/tooltip';
import { Modal } from '@/components/ui/modal';
import { useOptionalDashNavigation } from '../dash-app-shell';
import { EngagePostCard, type EngagePost } from '../engage/engage-post-card';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';
import { useRemixMenuItems } from '../composer/remix-menu';
import { METRIC_MAP } from './metric-map';
import type { OverviewData, PostsResponse, ReadResult } from './contracts';
import { isAbortError, readAnalytics, settledAnalyticsRead, type AnalyticsReadReporter } from './use-analytics-read';
import styles from './x-analytics.module.css';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { RetiredTabRead, TAB_MEMORY_MS, useTabMemory } from '../tab-memory';

const COUNTERS = ['views', 'likes', 'reposts', 'replies', 'bookmarks', 'quotes'] as const;
const POSTS_TABLE_WIDTHS = [72, 200, ...COUNTERS.map(() => 40)];
export const POST_TABS = {
  posts: { kinds: 'original,quote', sort: 'recent' },
  replies: { kinds: 'reply', sort: 'recent' },
  best: { kinds: 'original,quote', sort: 'views' },
  engaged: { kinds: 'original,quote', sort: 'interactions' },
} as const;

/** SQL data stamps are ordered numeric tuples: corpus version, snapshot count, max observation micros. */
function isNewerStamp(live: string, page: string): boolean {
  if (!live || !page) return false;
  const candidate = live.split(':');
  const bound = page.split(':');
  for (let index = 0; index < 3; index += 1) {
    const next = BigInt(candidate[index] === '-' ? '-1' : candidate[index]!);
    const previous = BigInt(bound[index] === '-' ? '-1' : bound[index]!);
    if (next !== previous) return next > previous;
  }
  return false;
}

/** H31: the analytics post uses the ONE shared PostCard (own account identity, no reply area, no menu). */
export function PostCard({ post }: { post: OwnPost; timezone?: string }) {
  const t = useTranslations('xAnalytics');
  const navigation = useOptionalDashNavigation();
  const [now] = useState(() => Date.now());
  const engagePost: EngagePost = {
    id: post.postId, text: post.text, created_at: post.createdAt,
    author: { id: null, username: navigation?.profileHandle?.replace(/^@/, '') || null, name: navigation?.profileName || null,
      profile_image_url: null, description: null, followers_count: null, friends_count: null, is_blue_verified: false },
    public_metrics: { reply_count: post.latest?.replies ?? null, retweet_count: post.latest?.reposts ?? null, like_count: post.latest?.likes ?? null,
      bookmark_count: post.latest?.bookmarks ?? null, impression_count: post.latest?.views ?? null },
    media: [], entities: null, quoted_tweet: null, relevance: null,
  };
   
  const remixItems = useRemixMenuItems({ postId: post.postId, text: post.text });
  return <EngagePostCard post={engagePost} now={now} showReply={false} menuLead={remixItems} avatarUrl={navigation?.mobileProfile.avatarUrl ?? null}
    unknownMetricLabel={(metric) => t(`metrics.${metric}`)} permalink={`https://x.com/i/status/${post.postId}`} />;
}

/** Used unchanged by the period list, top ranking and day drawer. Cursors are never client-filtered. */
export function PinnedPosts({ query: selection, latestAsOf, layout = 'cards', liveStamp, top = false, timezone = 'UTC', ranking, rankingMetric, reporter, memorySettled = true }: {
  query: string | null; latestAsOf?: string; layout?: 'cards' | 'table'; liveStamp?: string | null; top?: boolean; timezone?: string;
  ranking?: OverviewData['summary']['bestPost']; rankingMetric?: string; reporter?: AnalyticsReadReporter; memorySettled?: boolean;
}) {
  const t = useTranslations('xAnalytics');
  const format = useFormatter();
  const memory = useTabMemory();
  const settledRead = memory === null || memorySettled;
  // Each posts selection owns its clock. Overview progress alone never resets its rows or cursor.
  const [bound, setBound] = useState({ selection, asOf: latestAsOf });
  if (bound.selection !== selection || top && bound.asOf !== latestAsOf) setBound({ selection, asOf: latestAsOf });
  const query = selection === null ? null : `${selection}${bound.asOf ? `&asOf=${encodeURIComponent(bound.asOf)}` : ''}`;
  const generation = useSyncExternalStore(
    useCallback((listener) => memory?.subscribe(listener) ?? (() => {}), [memory]),
    useCallback(() => query === null ? 0 : memory?.generation('analytics', [query]) ?? 0, [memory, query]),
    () => 0,
  );
  const cached = query === null ? undefined : memory?.peek<ReadResult<PostsResponse>>('analytics', [query]);
  const known = cached && !('error' in cached.data) ? cached : undefined;
  const knownPage = known && 'posts' in known.data ? known.data : null;
  const [stored, setPosts] = useState<{ query: string | null; selection: string | null; posts: OwnPost[] }>({ query: known ? query : null, selection, posts: knownPage?.posts ?? [] });
  const [settledQuery, setSettledQuery] = useState<string | null>(known ? query : null);
  const [loading, setBusy] = useState(false);
  const [readFailed, setFailed] = useState(false);
  const [manual, setManual] = useState(false);
  const [stamp, setStamp] = useState<string | null>(known?.dataStamp ?? null);
  const [cursor, setCursor] = useState<string | null>(knownPage?.nextCursor ?? null);
  const request = useRef<AbortController | null>(null);
  const restarts = useRef(0);
  const inFlight = useRef(false);
  const episode = useRef(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const [reportKey] = useState(() => Symbol('analytics-posts'));
  const failedCursor = useRef<string | null>(null);
  const retryRead = useRef<() => void>(() => {});
  // A new query has no displayed rows and is loading until its first asynchronous result.
  const loaded = query !== null && (settledQuery === query || known !== undefined || stored.query !== null && stored.selection === selection);
  const busy = query !== null && (!loaded || loading);
  const failed = loaded && readFailed;
  const posts = stored.selection === selection ? stored.posts : knownPage?.posts ?? [];
  const load = useCallback((next: string | null) => {
    if (query === null || inFlight.current) return;
    inFlight.current = true;
    reporter?.start(reportKey, () => retryRead.current());
    const controller = new AbortController();
    failedCursor.current = next;
    request.current = controller;
    const url = query + (next ? `&cursor=${encodeURIComponent(next)}` : '');
    const read = () => readAnalytics<PostsResponse>(url, memory ? undefined : controller.signal);
    void (memory ? memory.read('analytics', [url], TAB_MEMORY_MS, read, {
      settled: (result) => settledRead && !('error' in result.data) && settledAnalyticsRead(result),
    }) : read()).then(async (result) => {
      if (controller.signal.aborted) return;
      if ('error' in result.data) {
        if (restarts.current < 1) {
          restarts.current += 1;
          memory?.invalidate('analytics');
          const restart = () => readAnalytics<PostsResponse>(query, memory ? undefined : controller.signal);
          result = memory ? await memory.read('analytics', [query], TAB_MEMORY_MS, restart, {
            settled: (value) => settledRead && !('error' in value.data) && settledAnalyticsRead(value),
          }) : await restart();
          next = null;
        }
        if ('error' in result.data) { setManual(true); return; }
      }
      if (controller.signal.aborted) return;
      setFailed(false);
      reporter?.recover(reportKey);
      if ('state' in result.data) { setPosts({ query, selection, posts: [] }); setCursor(null); setSettledQuery(query); return; }
      const page = result.data;
      setPosts((previous) => ({ query, selection, posts: next && previous.query === query ? [...previous.posts, ...page.posts] : page.posts }));
      setCursor(page.nextCursor); setSettledQuery(query); setManual(false);
      if (next === null) setStamp(result.dataStamp);
      episode.current = false;
    }).catch((error: unknown) => {
      // An aborted or superseded read never sets the error: the newer read decides the state.
      if (!controller.signal.aborted && request.current === controller && !isAbortError(error) && !(error instanceof RetiredTabRead) && memory?.active !== false) {
        reportClientError(error);
        setSettledQuery(query);
        setFailed(true);
        if (reporter) reporter.fail(reportKey);
        else if (!episode.current) { episode.current = true; notify({ type: 'error', title: t('readFailed') }); }
      }
    }).finally(() => {
      if (!controller.signal.aborted) { inFlight.current = false; setBusy(false); }
    });
  }, [query, selection, t, reporter, reportKey, memory, settledRead]);
  useEffect(() => {
    request.current?.abort(); inFlight.current = false;
    if (query !== null) reporter?.start(reportKey, () => retryRead.current());
    void load(null);
    return () => { request.current?.abort(); inFlight.current = false; reporter?.retire(reportKey); };
  }, [load, query, generation, reporter, reportKey]);
  useEffect(() => {
    const element = sentinel.current;
    if (!element || !cursor || busy || failed || manual || top) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setBusy(true); setFailed(false);
        void load(cursor);
      }
    }, { rootMargin: '300px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [cursor, busy, failed, manual, top, load]);
  const refresh = useCallback(() => {
    if (inFlight.current) return;
    memory?.invalidate('analytics');
    episode.current = false; setBusy(true); setFailed(false); void load(failed ? failedCursor.current : null);
  }, [failed, load, memory]);
  useEffect(() => { retryRead.current = refresh; }, [refresh]);
  const refreshNewData = () => {
    if (inFlight.current) return;
    if (bound.asOf !== latestAsOf) setBound({ selection, asOf: latestAsOf });
    else refresh();
  };
  const newer = manual || (liveStamp != null && stamp != null && isNewerStamp(liveStamp, stamp));
  // Settled height: while a query is loading the list keeps its last settled height (the rows stay hidden; only the height is held).
  const listRef = useRef<HTMLDivElement>(null);
  const settledHeight = useRef(0);
  useLayoutEffect(() => {
    const element = listRef.current;
    if (!element || ranking) return;
    if (!busy) { settledHeight.current = element.offsetHeight; element.style.minHeight = ''; }
    else if (settledHeight.current) element.style.minHeight = `${settledHeight.current}px`;
  });
  // Ranking projects only the native first page. Stored rows and every generic cursor stay intact.
  const displayed = ranking ? posts.filter((post) => post.postId !== ranking.post?.postId).slice(0, RANKED_POST_COUNT - 1) : posts;
  // Ranked cards go through the shared Masonry: each card is only as tall as its own content, never a sibling's height.
  // Only a ranking names its metric; a list without one never builds the metric key.
  const basis = ranking && rankingMetric ? t('supplementBasis', { metric: t(`metrics.${rankingMetric}`) }) : undefined;
  const rankedCards = busy && !loaded
    ? Array.from({ length: RANKED_POST_COUNT }, (_, index) => <div key={`ranking-${index}`} className={`${styles.rankedCard} ${styles.rankedCardSkeleton}`}><EngagePostCardSkeleton reply={false} textLines={RANKED_POST_SKELETON_LINES} /></div>)
    : [
      ranking?.post ? <div key="ranking-post" className={styles.rankedCard}><PostCard post={ranking.post} timezone={timezone} /></div> : null,
      ...displayed.map((post) => <div key={post.postId} role="group" className={styles.rankedCard}
        title={basis} aria-label={basis}>
        <PostCard post={post} timezone={timezone} /></div>),
    ];
  return <div ref={listRef} aria-busy={busy}>
    {newer && !top ? <button className={styles.newData} onClick={refreshNewData} disabled={busy}>{t('newData')}</button> : null}
    {ranking ? <Masonry>{rankedCards}</Masonry> : layout === 'cards' ? <Masonry>{displayed.map((post) => <PostCard key={post.postId} post={post} timezone={timezone} />)}</Masonry>
      : <div className={styles.tableScroll}><table className={styles.table}>
        <thead><tr><th>{t('date')}</th><th>{t('post')}</th>{COUNTERS.map((field) => <th key={field}>{t(`metrics.${field}`)}</th>)}</tr></thead>
        {posts.length > 0 ? <tbody>{posts.map((post) => <tr key={post.postId}>
          <td><time dateTime={post.createdAt}>{format.dateTime(new Date(post.createdAt), { dateStyle: 'short', timeZone: timezone })}</time></td>
          <td><a href={`https://x.com/i/status/${post.postId}`} target="_blank" rel="noreferrer" aria-label={t('viewOnX')}>{post.text}</a></td>
          {COUNTERS.map((field) => <td key={field}>{post.latest?.[field] == null ? '—' : format.number(post.latest[field]!)}</td>)}
        </tr>)}</tbody> : null}
        {busy ? <TableState columns={POSTS_TABLE_WIDTHS.length} state="loading" widths={POSTS_TABLE_WIDTHS} /> : null}
        {!busy && loaded && !failed && posts.length === 0 ? <TableState columns={POSTS_TABLE_WIDTHS.length} state="empty">{query?.includes('&q=') ? t('nothingFound') : t('noPosts')}</TableState> : null}
      </table></div>}
    {busy && !ranking && layout === 'cards' ? <Masonry>{Array.from({ length: top ? 3 : 2 }, (_, index) => <EngagePostCardSkeleton key={index} reply={false} />)}</Masonry> : null}
    {!busy && loaded && posts.length === 0 && !failed && !ranking?.post && layout === 'cards' ? <p className={styles.empty}>{query?.includes('&q=') ? t('nothingFound') : t('noPosts')}</p> : null}
    {failed && !reporter ? <Button variant="secondary" size="S" onClick={refresh}>{t('retry')}</Button> : null}
    <div ref={sentinel} data-testid="posts-sentinel" />
  </div>;
}

export function PostsList({ baseQuery, latestAsOf, liveStamp, timezone, reporter, memorySettled = true }: { baseQuery: string; latestAsOf?: string; liveStamp?: string | null; timezone: string; reporter?: AnalyticsReadReporter; memorySettled?: boolean }) {
  const t = useTranslations('xAnalytics');
  const [tab, setTab] = useState<keyof typeof POST_TABS>('posts');
  const [layout, setLayout] = useState<'cards' | 'table'>('cards');
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => { const timer = setTimeout(() => setQ(input.trim()), 250); return () => clearTimeout(timer); }, [input]);
  const filter = POST_TABS[tab];
  const query = `${baseQuery}&kinds=${filter.kinds}&sort=${filter.sort}${q ? `&q=${encodeURIComponent(q)}` : ''}`;
  return <section>
    <ColumnTabs scroll className={styles.listToolbar} ariaLabel={t('publications')} value={tab}
      onChange={(id) => setTab(id as keyof typeof POST_TABS)}
      tabs={Object.keys(POST_TABS).map((key) => ({ id: key, label: t(`tabs.${key}`) }))}
      trailing={<div className={styles.postFilters}>
        <label className={styles.search}><Input type="search" size="S" leadingIcon={<Search size={16} aria-hidden />}
          aria-label={t('search')} placeholder={t('search')} maxLength={100} value={input} onChange={(event) => setInput(event.target.value)} /></label>
        <div className={styles.actions}>
          <SegmentedToggle
            size="M"
            ariaLabel={`${t('cards')} / ${t('table')}`}
            value={layout}
            onChange={setLayout}
            options={[
              { value: 'cards', label: <Hint label={t('cards')}><span><Grid2X2 size={18} /></span></Hint>, ariaLabel: t('cards') },
              { value: 'table', label: <Hint label={t('table')}><span><Table2 size={18} /></span></Hint>, ariaLabel: t('table') },
            ]}
          />
        </div>
      </div>} />
    <PinnedPosts query={query} latestAsOf={latestAsOf} layout={layout} liveStamp={liveStamp} timezone={timezone} reporter={reporter} memorySettled={memorySettled} />
  </section>;
}

export function TopPosts({ baseQuery, latestAsOf, timezone, spotlight, reporter, memorySettled = true }: { baseQuery: string; latestAsOf?: string; timezone: string; spotlight?: OverviewData['summary']['bestPost']; reporter?: AnalyticsReadReporter; memorySettled?: boolean }) {
  const t = useTranslations('xAnalytics');
  const [sort, setSort] = useState('views');
  return <section className={styles.rankingSection}><div className={styles.sectionHeader}><h2>{t('topPosts')}</h2>
    <select className="select select-s" aria-label={t('ranking')} value={sort} onChange={(event) => setSort(event.target.value)}>
      {METRIC_MAP.filter((entry) => entry.sort !== null).map((entry) => <option key={entry.metric} value={entry.sort!}>{t(`metrics.${entry.metric}`)}</option>)}
    </select></div>
    <PinnedPosts query={`${baseQuery}&tab=best&kinds=original,quote&sort=${sort}&limit=${RANKED_POST_COUNT}`} latestAsOf={latestAsOf} top timezone={timezone} ranking={spotlight} rankingMetric={sort} reporter={reporter} memorySettled={memorySettled} />
  </section>;
}

export function DayDrawer({ day, baseQuery, latestAsOf, timezone, onClose, reporter, failed = false, retrying = false, memorySettled = true }: { day: string | null; baseQuery: string; latestAsOf?: string; timezone: string; onClose: () => void; reporter?: AnalyticsReadReporter; failed?: boolean; retrying?: boolean; memorySettled?: boolean }) {
  const t = useTranslations('xAnalytics');
  const [sort, setSort] = useState('views');
  return <Modal open={day !== null} onClose={onClose} title={t('postsOfDay', { day: day ?? '' })} size="lg" closeLabel={t('dismiss')}>
    <div className={`${styles.view} ${styles.dayDrawer}`}>
      {day !== null && failed && reporter ? <Button variant="secondary" size="S" onClick={reporter.retry} disabled={retrying} aria-busy={retrying}>{t('retry')}</Button> : null}
      <select className="select select-s" aria-label={t('ranking')} value={sort} onChange={(event) => setSort(event.target.value)}>
        {METRIC_MAP.filter((entry) => entry.drawer).map((entry) => <option key={entry.metric} value={entry.sort!}>{t(`metrics.${entry.metric}`)}</option>)}
      </select>
      <PinnedPosts query={day ? `${baseQuery}&day=${day}&sort=${sort}` : null} latestAsOf={latestAsOf} timezone={timezone} reporter={reporter} memorySettled={memorySettled} />
    </div>
  </Modal>;
}

/** The Top posts block while its ranking loads: the real heading and ranking select, three read-only card shapes. */
export function TopPostsSkeleton() {
  const t = useTranslations('xAnalytics');
  return <section className={styles.rankingSection} aria-hidden="true">
    <div className={styles.sectionHeader}><h2>{t('topPosts')}</h2>
      <select className="select select-s" aria-label={t('ranking')} defaultValue="views" disabled tabIndex={-1}><option value="views">{t('metrics.views')}</option></select>
    </div>
    <Masonry>{Array.from({ length: RANKED_POST_COUNT }, (_, index) => <div key={index} className={`${styles.rankedCard} ${styles.rankedCardSkeleton}`}><EngagePostCardSkeleton reply={false} textLines={RANKED_POST_SKELETON_LINES} /></div>)}</Masonry>
  </section>;
}

/** The period list while its first page loads: the real tabs, search and layout controls over two card shapes. */
export function PostsListSkeleton() {
  const t = useTranslations('xAnalytics');
  return <section aria-hidden="true">
    <ColumnTabs scroll className={styles.listToolbar} ariaLabel={t('publications')} value="posts" disabled onChange={() => {}}
      tabs={Object.keys(POST_TABS).map((key) => ({ id: key, label: t(`tabs.${key}`) }))}
      trailing={<div className={styles.postFilters}>
        <label className={styles.search}><Input type="search" size="S" leadingIcon={<Search size={16} aria-hidden />} placeholder={t('search')} disabled tabIndex={-1} /></label>
        <div className={styles.actions}>
          <Button type="button" variant="ghost" size="S" tabIndex={-1} disabled><Grid2X2 size={18} /></Button>
          <Button type="button" variant="ghost" size="S" tabIndex={-1} disabled><Table2 size={18} /></Button>
        </div>
      </div>} />
    <Masonry>{[0, 1].map((index) => <EngagePostCardSkeleton key={index} reply={false} />)}</Masonry>
  </section>;
}
