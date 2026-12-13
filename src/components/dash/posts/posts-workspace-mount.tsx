'use client';




import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

import { useConnections } from '@/components/connections/use-connections';
import { QueueListFirstPaint } from '@/components/dash/queue/queue-loading';
import { QueueSection } from '@/components/dash/queue/queue-section';
import { createScheduleClient } from '@/components/dash/posts-workspace/calendar/schedule-client';
import { useDisplayTimeZone } from '@/components/dash/posts-workspace/calendar/use-display-timezone';
import { composerConversationIdentitySchema } from '@/lib/composer/conversation-identity';
import { useComposerSurface } from '@/components/dash/composer/composer-surface';
import { DashPageSlotsOwner, useOptionalDashNavigation } from '../dash-app-shell';
import { DIRECTIONS } from '@/lib/agents/content-contracts';

import { PostsWorkspace } from './posts-workspace';
import { dispatchRepliesSync, rememberRepliesSync, useReplies, type RepliesController } from './replies/use-replies';
import { MentionsLoadingList, MentionsSection, type MentionOwnAuthor } from './replies/mentions-section';
import type { FeedViewer } from '../engage/reply-block';
import type { ReplyDraft } from '../engage/reply-store';
import styles from './posts-workspace-mount.module.css';
import { useWorkspaceContext } from './use-workspace-context';
import type { ShellQueueCounts, ShellQueueLayout } from '@/lib/dashboard/shell-list-shape';
import type {
  PostsWorkspaceDirection,
  PostsWorkspaceLabels,
  PostsWorkspaceSlotProps,
  PostsWorkspaceSlot,
} from './workspace-contract';
import { TabMemoryScopeError, useTabMemory } from '../tab-memory';
import type { RepliesSyncStatus } from '@/lib/replies/contract';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A stable empty list: the address restore keys on option identity, and a fresh [] per render re-runs it every render.
const NO_POSTS: readonly never[] = [];

export type PostsWorkspaceMountProps = {
  activeProjectId: string;
  active?: boolean;
  profileRevision?: number;
  /** The server's Queue tab counts for the first frame (null = unknown). */
  initialQueueCounts?: ShellQueueCounts | null;
  /** The server's saved Queue schedule and Scheduled instants for the first frame (null = unknown). */
  initialQueueLayout?: ShellQueueLayout | null;
  /** The server's instant for this request. The pending Queue shape is a pure function of it; the client's clock is never read for it. */
  initialQueueNow: number;
};

/** A project switch resets every piece of integration state, including granted ids. */
export function PostsWorkspaceMount({ activeProjectId, profileRevision = 0, initialQueueCounts = null, initialQueueLayout = null, initialQueueNow, active = true }: PostsWorkspaceMountProps) {
  const [initialProjectId] = useState(activeProjectId);
  const restoreConversationFromUrl = initialProjectId === activeProjectId;
  return <PostsWorkspaceProject
    key={activeProjectId}
    activeProjectId={activeProjectId}
    active={active}
    profileRevision={profileRevision}
    initialQueueCounts={initialQueueCounts}
    initialQueueLayout={initialQueueLayout}
    initialQueueNow={initialQueueNow}
    restoreConversationFromUrl={restoreConversationFromUrl}
  />;
}

function PostsWorkspaceProject({ activeProjectId, profileRevision, initialQueueCounts, initialQueueLayout, initialQueueNow, restoreConversationFromUrl, active }: Required<PostsWorkspaceMountProps> & { restoreConversationFromUrl: boolean }) {
  const [conversationPool, setConversationPool] = useState<string[]>([]);
  const [locationBootstrapReady, setLocationBootstrapReady] = useState(false);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const restored = restoreConversationFromUrl
        ? new URLSearchParams(window.location.search).get('conversation')
        : null;
      if (restored && UUID.test(restored)) setConversationPool([restored]);
      setLocationBootstrapReady(true);
    });
    return () => { active = false; };
  }, [restoreConversationFromUrl]);

  return (
    <WorkspaceSurface
      activeProjectId={activeProjectId}
      active={active}
      profileRevision={profileRevision}
      initialQueueCounts={initialQueueCounts}
      initialQueueLayout={initialQueueLayout}
      initialQueueNow={initialQueueNow}
      conversationPool={conversationPool}
      locationBootstrapReady={locationBootstrapReady}
    />
  );
}

/** Bridges the shell's active state to the DB controller and mounts inline Mentions (the page scroller owns its scroll). */
function RepliesSlotBody({ controller, slotProps, viewer, ownAuthor, panelActive }: { controller: RepliesController; slotProps: PostsWorkspaceSlotProps; viewer: FeedViewer; ownAuthor: MentionOwnAuthor; panelActive: boolean }) {
  useLayoutEffect(() => { controller.setActive(panelActive && slotProps.active === true, !panelActive); }, [controller.setActive, slotProps.active, panelActive]);
  // Mentions stays mounted behind other pages (Home, Queue): only the page it owns fills the shared header's toolbar.
  const navigation = useOptionalDashNavigation();
  const owns = panelActive && slotProps.active === true && (navigation === null || navigation.activeNavItem === 'mentions');
  return <div className={styles.repliesScopeRoot}><DashPageSlotsOwner owns={owns}><MentionsSection controller={controller} viewer={viewer} ownAuthor={ownAuthor} /></DashPageSlotsOwner></div>;
}

/** The legacy first-run owner is independent of retained page activity and never gains a Feeds/Analytics/My replies opportunity. */
export function RepliesBootstrap({ eligible }: { eligible: boolean }) {
  const connections = useConnections(undefined, eligible);
  const memory = useTabMemory();
  const fulfilled = useRef(new Set<string>());
  const permitted = useRef(eligible);
  useLayoutEffect(() => { permitted.current = eligible; }, [eligible]);
  const account = connections.connections.x;
  const accountKey = account?.xConnection?.externalUserId ?? null;
  const canRead = Boolean(connections.settled && !connections.error && account && account.status !== 'expired'
    && accountKey && account.xConnection?.capabilities.read && account.xConnection.capabilities.identity);
  const identity = `${account?.id}:${accountKey}`;
  useEffect(() => {
    if (!eligible || !canRead || fulfilled.current.has(identity)) return;
    const completed = memory?.peek<RepliesSyncStatus>('mentions-sync', [accountKey]);
    if (completed?.lastSuccessfulSyncAt) { fulfilled.current.add(identity); return; }
    let mounted = true;
    let attempted = false;
    const check = async () => {
      if (!mounted || !permitted.current || document.hidden || attempted) return;
      attempted = true;
      let proof = memory?.generation('mentions-sync', [accountKey]);
      try {
        const response = await fetch('/api/replies/sync', { cache: 'no-store' });
        if (memory?.active === false || proof !== memory?.generation('mentions-sync', [accountKey])) return;
        if (response.status === 401 || response.status === 403) throw new TabMemoryScopeError(response.status);
        if (!response.ok) return;
        const status = await response.json() as RepliesSyncStatus & { transport?: string; checkpoint?: unknown; status?: string };
        if (proof !== memory?.generation('mentions-sync', [accountKey])) return;
        rememberRepliesSync(memory, accountKey, status, proof);
        if (typeof status.lastSuccessfulSyncAt === 'string' && Number.isFinite(Date.parse(status.lastSuccessfulSyncAt)) && status.error === null) { fulfilled.current.add(identity); return; }
        if (!mounted || !permitted.current || document.hidden || status.transport !== 'provider'
          || status.running !== false || status.lastSuccessfulSyncAt !== null || status.cooldownUntil !== null || status.checkpoint
          || status.budgetPaused !== false || status.status || status.error !== null) return;
        // One native admission only. Live/continuation ownership remains in the Mentions controller.
        const pending = dispatchRepliesSync('auto', {}, memory);
        proof = memory?.generation('mentions-sync', [accountKey]);
        const result = await pending;
        if (result.ok) rememberRepliesSync(memory, accountKey, result.status, proof, true);
        if (result.ok && !result.status.error && !result.status.budgetPaused) fulfilled.current.add(identity);
      } catch (error) {
        if (error instanceof TabMemoryScopeError && proof === memory?.generation('mentions-sync', [accountKey])) memory?.retire();
        // The next eligibility transition may retry the same gated bootstrap; no background error surface.
      }
    };
    void check();
    const onVisibility = () => { if (!document.hidden) void check(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => { mounted = false; document.removeEventListener('visibilitychange', onVisibility); };
  }, [eligible, canRead, identity, accountKey, memory]);
  return null;
}

function WorkspaceSurface({
  activeProjectId,
  active,
  profileRevision,
  initialQueueCounts,
  initialQueueLayout,
  initialQueueNow,
  conversationPool,
  locationBootstrapReady,
}: {
  activeProjectId: string;
  active: boolean;
  profileRevision: number;
  initialQueueCounts: ShellQueueCounts | null;
  initialQueueLayout: ShellQueueLayout | null;
  initialQueueNow: number;
  conversationPool: readonly string[];
  locationBootstrapReady: boolean;
}) {
  const t = useTranslations('dashboard.postsV3');
  const workspaceContext = useWorkspaceContext(activeProjectId, profileRevision);
  const composer = useComposerSurface();
  // One connected X account supplies the Mentions author identity and sync eligibility.
  const connections = useConnections();
  const xRepliesAccount = connections.connections.x;
  const ownXUserId = xRepliesAccount?.xConnection?.externalUserId ?? null;

  /**
   * A conversation for a Posts address opened without one. Reply conversations
   * are never allocated here: their binding is created by the conversations route's reply seam.
   */
  const allocateConversation = useCallback(async () => {
    const response = await fetch('/api/composer/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: activeProjectId }),
    });
    if (!response.ok) throw new Error('conversation_unavailable');
    return composerConversationIdentitySchema.parse(await response.json()).conversationId;
  }, [activeProjectId]);

  const directions = useMemo<readonly PostsWorkspaceDirection[]>(() => DIRECTIONS, []);

  const labels = useMemo<PostsWorkspaceLabels>(() => ({
    workspace: t('workspace'),
    destinations: {
      posts: t('destinations.posts'),
      calendar: t('destinations.calendar'),
    },
  }), [t]);
  /** The unchanged DB-only inbox and coalesced provider sync feed inline Mentions. */
  const repliesMessages = useMemo(() => ({
    loadError: t('replies.loadErrorToast'),
    syncError: t('replies.syncErrorTitle'),
    syncLimit: t('replies.syncLimitTitle'),
  }), [t]);
  // Mentions has no period window: it opens on every stored mention, newest first. Other callers keep the controller's 7d default.
  const replies = useReplies({
    messages: repliesMessages,
    accountKey: ownXUserId,
    defaultPeriod: 'all',
  });
  const ownReplyAuthor = workspaceContext.data?.xConnection.author;
  const replyDrafts = useMemo(() => new Map<string, ReplyDraft>(), []);
  const replyPaid = useOptionalDashNavigation()?.mobileProfile.verified ?? false;
  const replyViewer = useMemo<FeedViewer>(() => ({
    projectId: activeProjectId,
    avatarUrl: ownReplyAuthor?.xAvatarUrl ?? null,
    initials: (ownReplyAuthor?.name ?? ownReplyAuthor?.handle ?? '').slice(0, 2).toUpperCase(),
    verified: replyPaid,
    drafts: replyDrafts,
    name: ownReplyAuthor?.name ?? null,
    handle: ownReplyAuthor?.handle ?? null,
  }), [activeProjectId, ownReplyAuthor, replyDrafts, replyPaid]);
  const repliesSlot = useCallback<PostsWorkspaceSlot>((props) => (
    <RepliesSlotBody
      controller={replies}
      slotProps={props}
      panelActive={active}
      viewer={replyViewer}
      ownAuthor={{
        id: ownXUserId,
        name: ownReplyAuthor?.name ?? null,
        handle: ownReplyAuthor?.handle ?? null,
        avatarUrl: ownReplyAuthor?.xAvatarUrl ?? null,
      }}
    />
  ), [active, replies, ownReplyAuthor, ownXUserId, replyViewer]);

  

  const scheduleClient = useMemo(() => createScheduleClient(), []);
  const displayTimeZone = useDisplayTimeZone();
  const calendarSlot = useCallback<PostsWorkspaceSlot>(
    (props) => (
      <DashPageSlotsOwner owns={active && props.contextView === 'calendar'}>
      <QueueSection
        client={scheduleClient}
        active={active && props.contextView === 'calendar'}
        initialCounts={initialQueueCounts}
        initialLayout={initialQueueLayout}
        projectId={activeProjectId}
        timeZone={displayTimeZone}
        composer={composer}
        author={{
          name: workspaceContext.data?.xConnection.author.name ?? null,
          handle: workspaceContext.data?.xConnection.author.handle ?? null,
          avatarUrl: workspaceContext.data?.xConnection.author.xAvatarUrl ?? null,
        }}
        selectedDay={props.location.calendarDate ?? null}
        mode={props.location.calendarMode ?? 'list'}
        status={props.location.calendarStatus ?? 'scheduled'}
        isPhone={props.isPhone}
        onSelectDay={(dayKey) => props.actions.selectCalendarDay?.(dayKey)}
        onSelectMode={(mode) => props.actions.selectCalendarMode?.(mode)}
        onSelectStatus={(status) => props.actions.selectCalendarStatus?.(status)}
      />
      </DashPageSlotsOwner>
    ),
    [active, activeProjectId, composer, displayTimeZone, initialQueueCounts, initialQueueLayout, scheduleClient, workspaceContext.data],
  );

  return (
    <PostsWorkspace
      allocateConversation={allocateConversation}
      conversationIds={conversationPool}
      directions={directions}
      labels={labels}
      posts={NO_POSTS}
      ready={locationBootstrapReady}
      calendarSlot={calendarSlot}
      sourceLabels={{
        bookmarks: t('destinations.posts'),
        replies: t('sources.replies'),
        calendar: t('sources.calendar'),
      }}
      repliesSlot={repliesSlot}
      repliesPendingShape={<MentionsLoadingList />}
      calendarPendingShape={(address, isPhone) => <QueueListFirstPaint address={address} layout={initialQueueLayout} counts={initialQueueCounts} isPhone={isPhone} serverNow={initialQueueNow} />}
    />
  );
}
