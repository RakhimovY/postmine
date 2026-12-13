'use client';




import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Info, Link2Off, TriangleAlert, CircleDashed, Rss } from 'lucide-react';

import { EmptyState } from '@/components/ui/empty-state';
import { Button } from '@/components/ui/button';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';
import { FeedChooserSkeleton, FeedsListSkeleton } from './feeds-page-skeleton';
import type { FeedsShapeMode } from './feeds-shape';
import { notify } from '@/lib/toast';
import { Masonry } from '@/components/ui/masonry';
import { FeedToolbar, FeedToolbarSkeleton } from './feed-toolbar';
import { DashPageSlot, useOptionalDashNavigation } from '../dash-app-shell';
import { xConnectUrl } from '@/components/connections/connect-shared';
import { EndSessionForXReconnect } from '@/components/connections/end-session-for-x-reconnect';
import type { Feed, FeedPostLookupResponse, FeedsDisconnectKind, FeedsMode, NewFeedBody } from './feeds-api';
import { FeedsRequestError } from './feeds-api';
import { FeedDialog, type FeedDialogResult, type FeedDialogTab } from './feed-dialog';
import { FeedEmptyChooser } from './feed-empty-chooser';
import { productFeedOptions } from './feed-format';
import { useProducts } from '@/components/context/products/product-model';
import { FeedPasteBar, PastedPost } from './feed-paste';
import { FeedPostCard } from './feed-post-card';
import { useFeedPosts, useServerRepliedPosts, type FeedPostsState } from './use-feed-posts';
import { fallbackBoundary } from './saved-feed';
import { useRepliedMarks } from '../engage/replied-marks';
import { useFeedsList } from './use-feeds-list';
import styles from './feeds.module.css';
import type { FeedViewer } from '../engage/reply-block';
import { EngageStickyGroup } from '../engage/engage-layout';
import type { ReplyDraft } from '../engage/reply-store';
import { FeedsHowCard, HOW_DISMISSED_STORAGE_KEY, HowCollapse, useHowState } from './feeds-how';
import { EndLine } from '../end-line';


function DisconnectedState({ reason }: { reason: FeedsDisconnectKind }) {
  const t = useTranslations('dashboard.feeds');
  if (reason === 'reconnect_required') return <EndSessionForXReconnect />;
  return (
    <EmptyState
      icon={<Link2Off size={18} />}
      title={t('connectTitle')}
      description={t('connectBody')}
      action={(
        <Button size="S" onClick={() => window.location.assign(xConnectUrl(`${window.location.pathname}${window.location.search}`))}>
          <span>{t('connect')}</span>
        </Button>
      )}
    />
  );
}

/** CSS overflow alone is not a scrollport; document scrolling can bypass the dashboard. */
function readerScrollRoot(node: HTMLElement, target?: EventTarget | null): HTMLElement {
  const documentRoot = document.scrollingElement as HTMLElement ?? document.documentElement;
  if (target === document || target === window || target === documentRoot || target === document.body
    || (!target && documentRoot.scrollTop > 0)) return documentRoot;
  let parent = node.parentElement;
  while (parent && parent !== document.documentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)
      && parent.scrollHeight > parent.clientHeight) return parent;
    parent = parent.parentElement;
  }
  return documentRoot;
}

type Viewer = FeedViewer;
function UnreadContinuation({ disabled, busy, onActivate }: { disabled: boolean; busy: boolean; onActivate: () => void }) {
  const t = useTranslations('dashboard.feeds');
  // Preserve keyboard focus while the focus-only action shows its shared busy spinner.
  return <Button variant="secondary" size="S" className="visually-hidden"
    aria-disabled={disabled || undefined} loading={busy}
    onClick={disabled ? undefined : onActivate}><span>{t('continueUnread')}</span></Button>;
}

function FeedPosts({ state, viewer, now, replied }: { state: FeedPostsState; viewer: Viewer; now: number; replied: ReadonlySet<string> }) {
  const t = useTranslations('dashboard.feeds');
  const listRef = useRef<HTMLDivElement>(null);
  const gapRef = useRef<HTMLDivElement>(null);
  const scrollRoot = useRef<HTMLElement | null>(null);
  const latest = useRef(state);
  const position = useRef<{ id: string; offset: number } | null>(null);
  const compensating = useRef(false);
  const scheduled = useRef<number | null>(null);
  const { phase, posts } = state;
  const readerKey = useRef(state.readerKey);
  useLayoutEffect(() => {
    if (readerKey.current !== state.readerKey) {
      readerKey.current = state.readerKey;
      position.current = null;
      scrollRoot.current = null;
    }
  }, [state.readerKey]);
  useLayoutEffect(() => { latest.current = state; });
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || phase.kind !== 'ready') return;
    const root = readerScrollRoot(list, scrollRoot.current);
    const rootTop = root === document.scrollingElement ? 0 : root.getBoundingClientRect().top;
    const anchor = position.current ?? state.anchor;
    if (anchor) {
      const node = [...list.querySelectorAll<HTMLElement>('[data-feed-post]')].find((item) => item.dataset.feedPost === anchor.id);
      if (node) {
        compensating.current = true;
        root.scrollTop += node.getBoundingClientRect().top - rootTop - anchor.offset;
        requestAnimationFrame(() => { compensating.current = false; });
      }
    }
  }, [posts, phase.kind, state.anchor]);
  useEffect(() => {
    const list = listRef.current;
    if (!list || phase.kind !== 'ready') return;
    let anchorTimer: number | null = null;
    const ownsInput = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || !(list.parentElement?.contains(target) || target.contains(list))) return false;
      // Buttons take keys (Space/Enter) but do not scroll: wheel and touch over a card's button still page the reader.
      const controls = event instanceof KeyboardEvent ? 'input,textarea,select,button,[role="dialog"]' : 'input,textarea,select,[role="dialog"]';
      return !(target instanceof HTMLElement && (target.isContentEditable || target.closest(controls)));
    };
    const recordAnchor = () => {
      anchorTimer = null;
      if (compensating.current) return;
      const root = readerScrollRoot(list, scrollRoot.current);
      const rootTop = root === document.scrollingElement ? 0 : root.getBoundingClientRect().top;
      const node = [...list.querySelectorAll<HTMLElement>('[data-feed-post]')].find((item) => item.getBoundingClientRect().bottom > rootTop);
      if (node) { position.current = { id: node.dataset.feedPost!, offset: node.getBoundingClientRect().top - rootTop }; latest.current.saveAnchor(position.current); }
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target !== document && !(target instanceof HTMLElement && target.contains(list))) return;
      scrollRoot.current = readerScrollRoot(list, target);
      if (anchorTimer === null) anchorTimer = window.setTimeout(recordAnchor, 150);
    };
    const nearGap = () => {
      const gap = gapRef.current;
      if (!gap) return false;
      const rect = gap.getBoundingClientRect();
      const root = readerScrollRoot(list, scrollRoot.current);
      const top = root === document.scrollingElement ? 0 : Math.max(0, root.getBoundingClientRect().top);
      const bottom = root === document.scrollingElement ? window.innerHeight : Math.min(window.innerHeight, root.getBoundingClientRect().bottom);
      return bottom >= top && rect.bottom >= top && rect.top <= bottom + 600;
    };
    let touchY: number | null = null;
    const touchStart = (event: Event) => {
      if (event instanceof TouchEvent && event.isTrusted && ownsInput(event)) touchY = event.touches[0]?.clientY ?? null;
    };
    const touchEnd = () => { touchY = null; };
    const readerInput = (event: Event) => {
      if (!ownsInput(event)) return;
      if (event instanceof TouchEvent) {
        const nextY = event.touches[0]?.clientY ?? null;
        const forward = touchY !== null && nextY !== null && nextY < touchY;
        touchY = nextY;
        if (!forward) return;
      }
      if (!event.isTrusted || compensating.current || latest.current.loadingMore || !latest.current.hasMore
        || latest.current.nextPageStop !== null || scheduled.current !== null) return;
      if (event instanceof WheelEvent && event.deltaY <= 0) return;
      if (event instanceof KeyboardEvent) {
        if (!['ArrowDown', 'PageDown', 'End', ' '].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
        const target = event.target;
        if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input,textarea,select,button'))) return;
      }
      scrollRoot.current = readerScrollRoot(list, event.target);
      // Only this settled input creates one token. Static intersection, response rearm,
      // programmatic scroll/focus and inputs received while busy cannot create/queue one.
      scheduled.current = requestAnimationFrame(() => {
        scheduled.current = null;
        if (!compensating.current && !latest.current.loadingMore && latest.current.nextPageStop === null && nearGap()) latest.current.loadMore();
      });
    };
    const flush = () => { if (anchorTimer !== null) window.clearTimeout(anchorTimer); recordAnchor(); };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('wheel', readerInput, { capture: true, passive: true });
    window.addEventListener('touchstart', touchStart, { capture: true, passive: true });
    window.addEventListener('touchend', touchEnd, { capture: true, passive: true });
    window.addEventListener('touchcancel', touchEnd, { capture: true, passive: true });
    window.addEventListener('touchmove', readerInput, { capture: true, passive: true });
    window.addEventListener('keydown', readerInput, true);
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', flush);
    return () => {
      flush();
      if (scheduled.current !== null) cancelAnimationFrame(scheduled.current);
      scheduled.current = null;
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('wheel', readerInput, true);
      window.removeEventListener('touchstart', touchStart, true);
      window.removeEventListener('touchend', touchEnd, true);
      window.removeEventListener('touchcancel', touchEnd, true);
      window.removeEventListener('touchmove', readerInput, true);
      window.removeEventListener('keydown', readerInput, true);
      document.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', flush);
    };
  }, [phase.kind]);
  const activate = () => {
    if (state.loadingMore || state.nextPageStop !== null || !state.hasMore) return;
    const gap = gapRef.current;
    if (!gap) return;
    compensating.current = true;
    gap.focus({ preventScroll: true });
    gap.scrollIntoView({ block: 'center', behavior: 'instant' });
    const list = listRef.current;
    if (list) scrollRoot.current = readerScrollRoot(list);
    state.loadMore();
    requestAnimationFrame(() => { compensating.current = false; });
  };
  const gap = state.hasMore ? <div ref={gapRef} tabIndex={-1} className={styles.sentinel} data-feeds-sentinel data-feeds-gap>
    <UnreadContinuation disabled={state.loadingMore || state.nextPageStop !== null} busy={state.loadingMore} onActivate={activate} />
  </div> : null;
  return (
    <>
      {phase.kind === 'loading' ? <FeedsListSkeleton /> : null}
      {phase.kind === 'error' ? <EmptyState tone="error" icon={<TriangleAlert size={18} />} title={t('loadFailedTitle')}
        action={<Button variant="secondary" size="S" onClick={state.retry}><span>{t('retry')}</span></Button>} /> : null}
      {phase.kind === 'paused' ? <EmptyState icon={<CircleDashed size={18} />} title={t('paused')} /> : null}
      {phase.kind === 'disconnected' ? <DisconnectedState reason={phase.reason} /> : null}
      {phase.kind === 'ready' ? <div ref={listRef} className={styles.list}>
        {state.coverage === 'partial' ? <p className={styles.mutedLine}>{t('partialCoverage')}</p> : null}
        {posts.length === 0 && !state.hasMore ? <EmptyState icon={<Rss size={18} />} title={t('emptyPosts')} /> : null}
        {state.gapAfterId === null ? gap : null}
        <Masonry>
        {posts.map((post) => <Fragment key={post.id}>
          <FeedPostCard post={post} now={now} viewer={viewer} replied={replied.has(post.id)} />
          {state.gapAfterId === post.id ? gap : null}
        </Fragment>)}
        {state.loadingMore ? <EngagePostCardSkeleton /> : null}
        </Masonry>
        {state.nextPageStop === 'failed' ? <div className={styles.pageRetry}>
          <span>{t('nextPageFailed')}</span>
          <Button variant="secondary" size="S" onClick={state.retry}><span>{t('retry')}</span></Button>
        </div> : null}
        {state.nextPageStop === 'paused' ? <p className={styles.mutedLine}>{t('paused')}</p> : null}
        {!state.hasMore && posts.length > 0 ? <EndLine data-feeds-end>{t('endOfFeed')}</EndLine> : null}
        {state.hasMore && state.gapAfterId !== posts.at(-1)?.id ? <UnreadContinuation
          disabled={state.loadingMore || state.nextPageStop !== null} busy={state.loadingMore} onActivate={activate} /> : null}
      </div> : null}
    </>
  );
}


export interface FeedsScreenProps {
  activeProjectId: string;
  initialPresetSlugs?: readonly string[];
  /** The first-frame shape from the server's stored feed count (chooser | feeds; null = unknown). */
  initialMode?: FeedsShapeMode | null;
}

export function FeedsScreen({ activeProjectId, initialPresetSlugs, initialMode = null }: FeedsScreenProps) {
  const t = useTranslations('dashboard.feeds');
  const list = useFeedsList();
  const productOptions = productFeedOptions(useProducts());
  const [mode, setMode] = useState<FeedsMode>('top');
  const [hideReplied, setHideReplied] = useState(true);
  const [howOpen, setHow] = useHowState(HOW_DISMISSED_STORAGE_KEY);
  const [dialog, setDialog] = useState<{ kind: 'new'; tab: FeedDialogTab; key: number; initialCustomTopic?: { name: string; keywords: string[]; productId?: string } } | { kind: 'edit'; feedId: string; key: number } | null>(null);
  const submitting = useRef(false);
  const [emptySubmitting, setEmptySubmitting] = useState(false);
  const emptyPhase = emptySubmitting || (list.status.kind === 'ready' && list.feeds.length === 0);
  // A loading project shows the chooser shape (no paste, toolbar or info) unless the server's stored feed count says it had feeds.
  const chooserShape = list.status.kind === 'loading' && initialMode !== 'feeds';
  const controlsHidden = emptyPhase || chooserShape;
  const active = list.activeFeed;
  const listStatus = list.status.kind;
  const listReadState = list.status.kind === 'ready' ? list.status.readState : undefined;
  const listFailed = listStatus === 'error' || listReadState === 'failed';
  const listErrorShown = useRef(false);
  const onPostsFailure = useCallback((error: unknown) => {
     
    if (error instanceof FeedsRequestError && error.code === 'daily_refresh_limit') {
      notify({ type: 'error', title: t('refreshLimitTitle'), id: 'feeds-refresh-limit' });
      return;
    }
    notify({ type: 'error', title: t('loadFailedTitle'), id: 'feeds-posts-failed' });
  }, [t]);
  const posts = useFeedPosts({
    feed: listStatus === 'ready' && !list.provenancePending && !emptyPhase ? active : null,
    mode,
    includeReplied: !hideReplied,
    reloadToken: list.reloadToken,
    projectId: activeProjectId,
    authority: list.cacheAuthority,
    recoverAuthority: list.refresh,
    authLost: list.authLost,
    onFailure: onPostsFailure,
  });
   
  // lookup) leaves the list, unless its PNG handoff still holds it; the reader (paging cursor) keeps it, and the
  // continue-unread gap moves to the nearest earlier shown post. With it off, server-known replied posts render dimmed.
  const { marks, held } = useRepliedMarks(activeProjectId);
  const onRepliedProofFailure = useCallback(() => {
    notify({ type: 'error', title: t('repliedProofFailed'), id: 'feeds-replied-proof-failed' });
  }, [t]);
  const { replied: serverReplied, confirm: confirmReplied } = useServerRepliedPosts({ enabled: !hideReplied && posts.phase.kind === 'ready', feedId: active?.id ?? null, mode, projectId: activeProjectId, posts: posts.posts, onFailure: onRepliedProofFailure });
  const shownPosts = useMemo(() => {
    if (!hideReplied) return posts.posts;
    const shown = posts.posts.filter((post) => !(marks.has(post.id) || serverReplied.has(post.id)) || held.has(post.id));
    return shown.length === posts.posts.length ? posts.posts : shown;
  }, [hideReplied, posts.posts, marks, held, serverReplied]);
  const shownState: FeedPostsState = shownPosts === posts.posts ? posts
    : { ...posts, posts: shownPosts, gapAfterId: fallbackBoundary(posts.posts, new Set(shownPosts.map((post) => post.id)), posts.gapAfterId) };
  const postsCount = posts.phase.kind === 'ready' ? shownPosts.length : null;
  const navigation = useOptionalDashNavigation();
  const [replyDrafts] = useState(() => new Map<string, ReplyDraft>());
  useEffect(() => {
    const drafts = replyDrafts;
    return () => {
      for (const draft of drafts.values()) if (draft.media) URL.revokeObjectURL(draft.media.url);
      drafts.clear();
    };
  }, [replyDrafts]);
  const viewer: Viewer = {
    projectId: activeProjectId,
    avatarUrl: navigation?.mobileProfile.avatarUrl ?? null,
    initials: navigation?.mobileProfile.initials ?? '',
    verified: navigation?.mobileProfile.verified ?? false,
    drafts: replyDrafts,
    name: navigation?.profileName ?? null,
    handle: navigation?.profileHandle ?? null,
  };
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const [pasted, setPasted] = useState<FeedPostLookupResponse | null>(null);
  const pastedNode = pasted ? <PastedPost found={pasted} now={now} viewer={viewer} onServerReplied={confirmReplied} onDismiss={() => setPasted(null)} /> : null;

  useEffect(() => {
    if (listFailed && !listErrorShown.current) {
      listErrorShown.current = true;
      notify({ type: 'error', title: t('listFailedTitle'), id: 'feeds-list-failed' });
    } else if (!listFailed) {
      listErrorShown.current = false;
    }
  }, [listFailed, t]);

  const openNew = (tab: FeedDialogTab = 'topics') => {
    if (!submitting.current) setDialog({ kind: 'new', tab, key: Date.now() });
  };



  const create = async (bodies: NewFeedBody[], fromEmpty = false): Promise<FeedDialogResult & { failedBody?: NewFeedBody }> => {
    // Screen-owned fence survives intermediate list updates and any chooser unmount.
    if (submitting.current) return { ok: false };
    submitting.current = true;
    if (fromEmpty) setEmptySubmitting(true);
    const submittedDialog = dialog;
    let first: Feed | undefined;
    let count = 0;
    let failedBody: NewFeedBody | undefined;
    try {
      for (const body of bodies) {
        const result = await list.createFeeds(body);
        if (!result.ok) {
          failedBody = body;
          notify({ type: 'error', title: t('createFailed') });
          // Keep confirmed rows and await the existing authoritative refresh, never repeat a POST.
          if (count > 0) await list.refresh();
          break;
        }
        first ??= result.created?.[0];
        count += result.created?.length ?? 0;
      }
      if (first) list.selectFeed(first.id);
      if (failedBody) {
        if (fromEmpty && first && 'kind' in failedBody && failedBody.kind === 'topic') {
          const initialCustomTopic = { name: failedBody.name, keywords: failedBody.keywords, productId: failedBody.productId };
          setDialog((current) => current === submittedDialog
            ? { kind: 'new', tab: 'topics', key: Date.now(), initialCustomTopic } : current);
        }
        return { ok: false, failedBody };
      }
      setDialog((current) => current === submittedDialog ? null : current);
      notify({ type: 'success', title: t('feedCreated', { count }), id: 'feeds-created' });
      void list.refresh();
      return { ok: true };
    } finally {
      submitting.current = false;
      if (fromEmpty) setEmptySubmitting(false);
    }
  };

  const editing = dialog?.kind === 'edit' ? list.feeds.find((feed) => feed.id === dialog.feedId) ?? null : null;

  let body: ReactNode;
  if (emptyPhase) {
    body = <FeedEmptyChooser presets={list.presets} products={productOptions} initialPresetSlugs={initialPresetSlugs}
      busy={emptySubmitting} onCreate={(bodies) => create(bodies, true)} />;
  } else if (list.status.kind === 'loading') {
    body = chooserShape ? <FeedChooserSkeleton /> : <FeedsListSkeleton />;
  } else if (list.status.kind === 'disconnected') {
    body = <DisconnectedState reason={list.status.reason} />;
  } else if (list.status.kind === 'error') {
    body = (
      <EmptyState
        tone="error"
        icon={<TriangleAlert size={18} />}
        title={t('listFailedTitle')}
        action={<Button variant="secondary" size="S" onClick={() => void list.load()}><span>{t('retry')}</span></Button>}
      />
    );
  } else if (active) {
    body = (
      <>
        <FeedPosts state={shownState} viewer={viewer} now={now} replied={serverReplied} />
      </>
    );
  } else {
    body = null;
  }

  return (
    <div className={styles.page}>
      {!controlsHidden ? <DashPageSlot name="info"><Button variant="icon" size="S" aria-label={t('howTitle')} aria-expanded={howOpen} onClick={() => setHow(!howOpen)}>
        <Info size={15} aria-hidden="true" />
      </Button></DashPageSlot> : null}
      {!controlsHidden ? <EngageStickyGroup
        paste={list.status.kind === 'disconnected' ? null : <FeedPasteBar onFetched={setPasted} />}
        scrollAway={<HowCollapse open={howOpen}><FeedsHowCard onDismiss={() => setHow(false)} /></HowCollapse>}>
        {list.status.kind === 'loading' ? <FeedToolbarSkeleton mode={mode} /> : null}
        {active && list.status.kind === 'ready' ? <FeedToolbar key={active.id} list={list} active={active} mode={mode} onMode={setMode}
          hideReplied={hideReplied} onHideReplied={setHideReplied} count={posts.phase.kind === 'loading' ? 'loading' : postsCount}
          onEdit={(feed) => setDialog({ kind: 'edit', feedId: feed.id, key: Date.now() })} onNew={() => openNew('topics')} /> : null}
      </EngageStickyGroup> : null}
      {listReadState && !list.reconcileFailed ? <div className={styles.pageRetry}>
        <Button variant="secondary" size="S" loading={listReadState === 'retrying'} disabled={listReadState === 'retrying'}
          onClick={() => void list.load()}><span>{t('retry')}</span></Button>
      </div> : null}
      {!controlsHidden ? pastedNode : null}
      {body}
      {dialog?.kind === 'new' ? (
        <FeedDialog key={dialog.key} mode="create" open initialTab={dialog.tab} initialCustomTopic={dialog.initialCustomTopic}
          products={productOptions.filter((option) => !list.feeds.some((feed) => feed.kind === 'topic' && feed.name === option.name))}
          presets={list.presets.filter((preset) => !list.feeds.some((feed) => feed.presetSlug === preset.slug || feed.name === preset.name))}
          onClose={() => setDialog(null)} onCreate={create} />
      ) : null}
      {dialog?.kind === 'edit' && editing ? (
        <FeedDialog
          mode="edit"
          key={dialog.key}
          open
          feed={editing}
          locked={list.locked.has(editing.id)}
          reconcileFailed={list.reconcileFailed}
          onReconcile={list.reconcile}
          onClose={() => setDialog(null)}
          onSave={async (patch) => {
            const result = await list.patchFeed(editing.id, patch);
            if (result.ok) {
              setDialog(null);
              notify({ type: 'success', title: t('feedUpdated'), id: 'feeds-updated' });
              return { ok: true };
            }
            notify({ type: 'error', title: t('saveFailed') });
            return { ok: false };
          }}
          onDelete={async () => {
            const result = await list.deleteFeed(editing.id);
            if (result.ok) {
              setDialog(null);
              notify({ type: 'success', title: t('feedDeleted'), id: 'feeds-deleted' });
              return { ok: true };
            }
            notify({ type: 'error', title: t('deleteFailed') });
            return { ok: false };
          }}
        />
      ) : null}
    </div>
  );
}
