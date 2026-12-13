'use client';
import type { CalendarAddress } from '@/lib/dashboard/initial-navigation';

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { DashPageScrollerContext } from '../dash-page-scroller';
import { MessageCircle } from 'lucide-react';

import {
  IconBookmark,
  IconCalendar,
} from '@/components/app/icons';
import {
  useOptionalDashNavigation,
  captureDashSourceAddress,
  type DashColdSourceDecision,
  type DashSourceSection,
} from '@/components/dash/dash-app-shell';

import styles from './posts-workspace.module.css';
import { usePostsWorkspace } from './use-posts-workspace';
import { MOBILE_QUERY } from '@/components/ui/modal';
import type {
  PostsWorkspaceLabels,
  PostsWorkspaceSlot,
  PostsWorkspaceStateOptions,
  PostsWorkspaceView,
} from './workspace-contract';

/**
 * The destination a source section maps to. Calendar is a first-class section with its own view,
 * so `?view=calendar` round-trips through the URL contract exactly like Posts.
 */
const SECTION_VIEWS = {
  bookmarks: 'posts',
  replies: 'posts',
  calendar: 'calendar',
} as const satisfies Record<DashSourceSection, PostsWorkspaceView>;
/** Bare Posts is shared by Home and Mentions; only an explicit live section addresses either. */
type ContextView = (typeof SECTION_VIEWS)[DashSourceSection];
const subscribePhone = (notify: () => void) => {
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const readPhone = () => window.matchMedia(MOBILE_QUERY).matches;
const readServerPhone = () => false;

export type PostsWorkspaceProps = PostsWorkspaceStateOptions & {
  labels: PostsWorkspaceLabels;
  globalRail?: ReactNode;
  

  calendarSlot?: PostsWorkspaceSlot;
   
  repliesSlot?: PostsWorkspaceSlot;
   
  repliesPendingShape?: ReactNode;
  calendarPendingShape?: (address: CalendarAddress, isPhone: boolean) => ReactNode;
  sourceLabels?: Record<DashSourceSection, string>;
};

/**
 * Section glyphs. The value type admits any icon component of the shared shape, so a section can
 * use either the canonical app glyphs or a lucide glyph (Replies).
 */
const SOURCE_ICONS: Record<DashSourceSection, ComponentType<{ size?: number; className?: string }>> = {
  bookmarks: IconBookmark,
  replies: MessageCircle,
  calendar: IconCalendar,
};

export function PostsWorkspace({
  labels,
  globalRail,
  calendarSlot,
  repliesSlot,
  repliesPendingShape,
  calendarPendingShape,
  sourceLabels,
  ...stateOptions
}: PostsWorkspaceProps) {
  const phone = useSyncExternalStore(subscribePhone, readPhone, readServerPhone);
  const dashNavigation = useOptionalDashNavigation();
  // Only the shell's Posts destination owns the address; a hidden workspace keeps its state and writes no URL.
  const addressOwner = dashNavigation === null || dashNavigation.tab === 'posts';
  const { location, actions, replaceView, scrollRef, locationRestored } = usePostsWorkspace({ ...stateOptions, active: addressOwner, initialCalendar: dashNavigation?.initialAddress.calendar });
  const [localSourceSection, setLocalSourceSection] = useState<DashSourceSection>('bookmarks');
  const standaloneColdDecision = useRef<DashColdSourceDecision>({ alreadyCaptured: false });
  // Nested child layout effects run before the shell's: only a standalone workspace may strip.
  useLayoutEffect(() => {
    if (dashNavigation !== null) return;
    if (!standaloneColdDecision.current.alreadyCaptured) {
      standaloneColdDecision.current = { alreadyCaptured: true, ...captureDashSourceAddress() };
    }
    const onPopState = () => {
      const { invalid, section } = captureDashSourceAddress();
      if (invalid && section) flushSync(() => setLocalSourceSection(section));
    };
    window.addEventListener('popstate', onPopState, { capture: true });
    return () => window.removeEventListener('popstate', onPopState, { capture: true });
  }, [dashNavigation]);
  const sourceBootstrapped = useRef(false);
  /** The section an entry URL addressed, held until the shell actually reports it as selected; `revision` is the shell revision it landed at. */
  const pendingSourceAdoption = useRef<{ section: DashSourceSection; revision: number | null } | null>(null);
  const sourceSection = dashNavigation?.sourceSection ?? localSourceSection;
  const sourceSelectionRevision = dashNavigation?.sourceSelectionRevision ?? 0;
  const resolvedSourceLabels = sourceLabels ?? {
    bookmarks: labels.destinations.posts,
    replies: labels.destinations.posts,
    calendar: labels.destinations.calendar,
  };
  const contextView: ContextView = SECTION_VIEWS[sourceSection];

  const selectSourceSection = useCallback((section: DashSourceSection) => {
    if (dashNavigation) dashNavigation.selectSourceSection(section);
    else setLocalSourceSection(section);
  }, [dashNavigation]);

  useEffect(() => {
    if (!locationRestored || !addressOwner) return;
    if (!sourceBootstrapped.current) {
      sourceBootstrapped.current = true;
       
      // asynchronous (it moves shell state), and this effect re-runs before it lands, so a
      // one-shot `requestAnimationFrame` used to be cancelled by its own cleanup while the
      // bootstrap flag was already spent - the reconciliation below then read the default
      // `bookmarks` section and rewrote `?view=calendar` to `?view=posts`, dropping a reload or a
      // shared link into Bookmarks.
      const decision = (dashNavigation?.coldSourceDecision ?? standaloneColdDecision).current;
      pendingSourceAdoption.current = decision.alreadyCaptured && decision.section
        ? { section: decision.section, revision: decision.adoptedRevision ?? null }
        : null;
    }
    const pending = pendingSourceAdoption.current;
    if (pending) {
      // The entry view is the user's request, so the section follows the URL and never the other
      // way round. A later navigation away from that view abandons the adoption instead of
      // dragging the section back.
      if (SECTION_VIEWS[pending.section] !== location.view) pendingSourceAdoption.current = null;
      // A section the user chose after the URL one landed is theirs: the URL never drags it back.
      else if (pending.revision !== null && sourceSelectionRevision !== pending.revision) pendingSourceAdoption.current = null;
      else if (sourceSection !== pending.section) {
        selectSourceSection(pending.section);
        return;
      } else pendingSourceAdoption.current = null;
    }
    const destination: ContextView = SECTION_VIEWS[sourceSection];
    if (location.view !== destination) replaceView(destination);
  }, [addressOwner, dashNavigation, location.view, locationRestored, replaceView, selectSourceSection, sourceSection, sourceSelectionRevision]);

  const calendarContent = calendarSlot?.({
    location,
    actions,
    scrollRef: scrollRef('calendar'),
    contextView,
    isPhone: phone,
  }) ?? null;
  const repliesContent = repliesSlot?.({
    location,
    actions,
    scrollRef: scrollRef('replies'),
    contextView,
    isPhone: phone,
    active: locationRestored && sourceSection === 'replies',
  }) ?? null;

   
  // scroll of the active source. Its saved position is kept per source key, as the section scrollers used to keep it.
  const pageScroller = useContext(DashPageScrollerContext);
  // The Posts tab shares the page scroller with other tabs: register only while the tab is on screen.
  const postsTabVisible = dashNavigation === null || dashNavigation.tab === 'posts';
  useLayoutEffect(() => {
    if (!pageScroller || !locationRestored || !postsTabVisible) return;
    const attach = scrollRef(sourceSection);
    attach(pageScroller);
    return () => { attach(null); };
  }, [locationRestored, pageScroller, postsTabVisible, scrollRef, sourceSection]);
  const SourceIcon = SOURCE_ICONS[sourceSection];
  const sourceTitle = resolvedSourceLabels[sourceSection];

  return (
    <>
      <section
        className={styles.desktopShell}
        aria-label={labels.workspace}
        data-rail={globalRail ? undefined : 'external'}
        data-mentions={sourceSection === 'replies' ? '' : undefined}
        data-workspace-flow="page"
      >
        {globalRail ? <aside className={styles.globalRail} data-workspace-region="global-rail">{globalRail}</aside> : null}
        <div
          className={styles.mainArea}
          data-workspace-region="main"
        >
          <main
            className={styles.sourceRegion}
            data-workspace-region="sources"
            data-mentions={sourceSection === 'replies' ? '' : undefined}
          >
            {sourceSection !== 'replies' ? <header className={styles.sourceHeader} data-workspace-source-header>
              <span className={styles.sourceTitle}>
                <SourceIcon size={17} />
                <strong>{sourceTitle}</strong>
              </span>
            </header> : null}

            <div className={styles.sourcePanels}>
              <section
                className={`${styles.sourcePanel} pm-appear`}
                hidden={sourceSection !== 'bookmarks'}
                inert={sourceSection !== 'bookmarks'}
                aria-label={resolvedSourceLabels.bookmarks}
                data-source-section="bookmarks"
              >
              </section>
              { }
              <section
                className={`${styles.sourcePanel} pm-appear`}
                hidden={sourceSection !== 'replies'}
                inert={sourceSection !== 'replies'}
                aria-label={resolvedSourceLabels.replies}
                data-source-section="replies"
              >
                {locationRestored ? repliesContent : repliesPendingShape ?? null}
              </section>
              <section
                className={`${styles.sourcePanel} pm-appear`}
                hidden={sourceSection !== 'calendar'}
                inert={sourceSection !== 'calendar'}
                aria-label={resolvedSourceLabels.calendar}
                data-source-section="calendar"
              >
                {/* Unlike the source feeds, Calendar mounts on first open: its addressable state
                    lives in the URL and its scroll in the workspace's scroll map, so nothing is
                    lost, and a dashboard visit that never opens Calendar issues no range read. */}
                {sourceSection === 'calendar' ? (locationRestored ? calendarContent : calendarPendingShape?.({ status: location.calendarStatus ?? 'scheduled', mode: location.calendarMode ?? 'list', date: location.calendarDate ?? null }, phone) ?? null) : null}
              </section>
            </div>
          </main>

        </div>
      </section>
    </>
  );
}

export type {
  PostsWorkspaceActions,
  PostsWorkspaceDirection,
  PostsWorkspaceLabels,
  PostsWorkspaceLocation,
  PostsWorkspacePost,
  PostsWorkspaceSlot,
  PostsWorkspaceSlotProps,
  PostsWorkspaceView,
} from './workspace-contract';
