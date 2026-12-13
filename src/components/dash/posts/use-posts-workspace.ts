'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type RefCallback } from 'react';
import { readCalendarAddress, type CalendarAddress } from '@/lib/dashboard/initial-navigation';

import {
  POSTS_WORKSPACE_VIEWS,
  type PostsWorkspaceActions,
  type PostsWorkspaceDirection,
  type PostsWorkspaceLocation,
  type PostsWorkspaceStateOptions,
  type PostsWorkspaceView,
} from './workspace-contract';

const URL_KEYS = ['view', 'direction', 'post', 'conversation', 'date', 'calendar', 'status'] as const;
const FALLBACK_DIRECTION: PostsWorkspaceDirection = 'build_in_public';

function readLocation(options: PostsWorkspaceStateOptions): PostsWorkspaceLocation {
  const params = new URLSearchParams(window.location.search);
  const directions = options.directions.length > 0 ? options.directions : [FALLBACK_DIRECTION];
  const requestedDirection = params.get('direction');
  const direction = directions.includes(requestedDirection as PostsWorkspaceDirection)
    ? requestedDirection as PostsWorkspaceDirection
    : directions[0];
  const requestedView = params.get('view');
  const views = options.views ?? POSTS_WORKSPACE_VIEWS;
  const view = views.includes(requestedView as PostsWorkspaceView)
    ? requestedView as PostsWorkspaceView
    : 'posts';
  const requestedPost = params.get('post');
  const post = requestedPost
    ? options.posts?.find((item) => item.id === requestedPost && item.direction === direction)
    : undefined;
  const requestedConversation = params.get('conversation');
  const conversationAllowed = requestedConversation != null
    && options.conversationIds?.includes(requestedConversation) === true;
  const { status: calendarStatus, mode: calendarMode, date: calendarDate } = readCalendarAddress(params);

  // Until the owner reports its posts and conversations, a deep link stays exactly as written.
  if (options.ready === false) {
    return {
      view,
      direction: (requestedDirection as PostsWorkspaceDirection | null) ?? direction,
      postId: post?.id ?? requestedPost,
      conversationId: post?.conversationId ?? requestedConversation,
      calendarDate,
      calendarStatus,
      calendarMode,
    };
  }

  return {
    view,
    direction,
    postId: post?.id ?? null,
    conversationId: post?.conversationId ?? (conversationAllowed ? requestedConversation : null),
    calendarDate,
    calendarStatus,
    calendarMode,
  };
}

// The keys this projection owns, in the one order the address always takes. `set` keeps a key's place and `delete` then `set` moves
// it to the end, so projecting the same location after a reload or after a restored conversation could reorder them. Every other
// parameter keeps its place in front; the owned keys are rewritten in this fixed order each time.
const PROJECTED_KEYS = ['view', 'direction', 'post', 'conversation', 'calendar', 'mode', 'date', 'status'] as const;

function projectLocation(location: PostsWorkspaceLocation) {
  const current = new URL(window.location.href);
  const url = new URL(current.href);
  const kept = [...current.searchParams.entries()].filter(([key]) => !(PROJECTED_KEYS as readonly string[]).includes(key));
  url.search = '';
  for (const [key, value] of kept) url.searchParams.append(key, value);
  const calendar = location.view === 'calendar';
  // Calendar state is addressable but never pollutes another destination's address bar. The Queue's tab is addressed only on the
  // Calendar view, and the default tab stays out of the address.
  const values: Array<[(typeof PROJECTED_KEYS)[number], string | null]> = [
    ['view', location.view],
    ['direction', location.direction],
    ['post', location.postId],
    ['conversation', location.conversationId],
    ['calendar', calendar ? (location.calendarMode ?? 'list') : null],
    ['mode', calendar ? (location.calendarMode ?? 'list') : null],
    ['date', calendar && location.calendarDate ? location.calendarDate : null],
    ['status', calendar && location.calendarStatus && location.calendarStatus !== 'scheduled' ? location.calendarStatus : null],
  ];
  for (const [key, value] of values) if (value) url.searchParams.append(key, value);
  return url;
}

function sameProjection(url: URL, location: PostsWorkspaceLocation) {
  const projected = projectLocation(location);
  return URL_KEYS.every((key) => url.searchParams.get(key) === projected.searchParams.get(key));
}

export function usePostsWorkspace(options: PostsWorkspaceStateOptions & { initialCalendar?: CalendarAddress }) {
  const { views, directions, posts, conversationIds, allocateConversation, ready = true, active: addressOwner = true } = options;
  // Server output and the first client render must agree. URL restoration (and any allocation it
  // requires) starts in the effect below, after hydration has committed.
  const [location, setLocation] = useState<PostsWorkspaceLocation>(() => ({
    view: 'posts',
    direction: options.directions[0] ?? FALLBACK_DIRECTION,
    postId: null,
    conversationId: null,
    calendarDate: options.initialCalendar?.date ?? null,
    calendarMode: options.initialCalendar?.mode ?? 'list',
    calendarStatus: options.initialCalendar?.status ?? 'scheduled',
  }));
  const [locationRestored, setLocationRestored] = useState(false);
  const scrollPositions = useRef(new Map<string, number>());
  const scrollNodes = useRef(new Map<string, HTMLElement>());
  // The release of a saved position still held while the tab's content loads (see scrollRef).
  const scrollHolds = useRef(new Map<string, () => void>());
  // The removal of each attached scroll tracker (the listener that records the reader's position; see scrollRef).
  const scrollTrackers = useRef(new Map<string, () => void>());
  const allocationRef = useRef<Promise<string> | null>(null);
  // The conversation this owner allocated for the address. readLocation admits only listed ids, so without this the next
  // restore pass would drop the id it just wrote and re-add it: two history writes per pass, on every re-render.
  const allocatedConversationRef = useRef<string | null>(null);
  // The location as of the last commit: the allocation effect reads it after its await, so it never writes a stale location.
  const latestLocation = useRef(location);
  useEffect(() => { latestLocation.current = location; }, [location]);

  const commit = useCallback((next: PostsWorkspaceLocation, mode: 'push' | 'replace' = 'push') => {
    const current = new URL(window.location.href);
    if (sameProjection(current, next)) return;
    const url = projectLocation(next);
    window.history[mode === 'push' ? 'pushState' : 'replaceState'](window.history.state, '', url);
    setLocation(next);
  }, []);

  useEffect(() => {
    // A hidden workspace (the shell shows Context, Account or Plans) must not restore or rewrite the address.
    if (!addressOwner) return;
    let active = true;
    const currentOptions = { views, directions, posts, conversationIds, ready };
    const restoreLocation = async () => {
      /** The address this restore owns; a real navigation past it belongs to the next pass. */
      let expectedUrl = window.location.href;
      const admitted = allocatedConversationRef.current;
      const admittedOptions = admitted && !conversationIds?.includes(admitted)
        ? { ...currentOptions, conversationIds: [...(conversationIds ?? []), admitted] }
        : currentOptions;
      const normalized = readLocation(admittedOptions);
      const settle = (next: PostsWorkspaceLocation) => {
        if (!active || window.location.href !== expectedUrl) return;
        // A not-yet-settled owner never rewrites the address bar; it only mirrors it.
        if (ready && !sameProjection(new URL(window.location.href), next)) {
          window.history.replaceState(window.history.state, '', projectLocation(next));
        }
        expectedUrl = window.location.href;
        setLocation(next);
        setLocationRestored(true);
      };
      

      settle(normalized);
      if (!ready || normalized.conversationId || !allocateConversation) return;
      allocationRef.current ??= Promise.resolve(allocateConversation());
      try {
        const allocated = await allocationRef.current;
        allocatedConversationRef.current = allocated;
        settle({ ...normalized, conversationId: allocated });
      } catch {
        // The allocator owns its own retry; the addressed location is already restored.
        allocationRef.current = null;
      }
    };
    // Calendar is the liveness-sensitive addressed section, and this effect already runs after
    // hydration commits. Deferring its restore again opened a cancellation window: merged mount
    // subscriptions can change an option first, cleanup marks this pass inactive, and Calendar
    // remains on the shell's Bookmarks default. Keep every other inherited restore schedule.
    const requestedView = new URLSearchParams(window.location.search).get('view');
    const calendarAddressed = requestedView === 'calendar'
      && (views ?? POSTS_WORKSPACE_VIEWS).includes('calendar');
    if (calendarAddressed) {
      void restoreLocation();
    } else {
      queueMicrotask(() => {
        if (active) restoreLocation();
      });
    }

    const onPopState = () => restoreLocation();
    window.addEventListener('popstate', onPopState);
    return () => {
      active = false;
      window.removeEventListener('popstate', onPopState);
    };
  }, [addressOwner, allocateConversation, conversationIds, directions, posts, ready, views]);

  // A Posts or Calendar address with no conversation gets one, however it was reached. Navigation (selectView, calendar and
  // startConversation commits) never runs the restore pass above, so the restore alone left those addresses conversation-less.
  // The id is allocated once (allocationRef) and written at most once per navigation.
  useEffect(() => {
    if (!addressOwner || !ready || !allocateConversation) return;
    if (location.conversationId || (location.view !== 'posts' && location.view !== 'calendar')) return;
    let active = true;
    allocationRef.current ??= Promise.resolve(allocateConversation());
    allocationRef.current.then((allocated) => {
      const current = latestLocation.current;
      if (!active || current.conversationId || (current.view !== 'posts' && current.view !== 'calendar')) return;
      allocatedConversationRef.current = allocated;
      const next = { ...current, conversationId: allocated };
      if (!sameProjection(new URL(window.location.href), next)) {
        window.history.replaceState(window.history.state, '', projectLocation(next));
      }
      setLocation(next);
    }, () => {
      allocationRef.current = null;
    });
    return () => { active = false; };
  }, [addressOwner, allocateConversation, location.conversationId, location.view, ready]);

  const actions = useMemo<PostsWorkspaceActions>(() => ({
    selectView(view) {
      if (views && !views.includes(view)) return;
      commit({ ...location, view });
    },
    selectDirection(direction) {
      if (!directions.includes(direction)) return;
      commit({ ...location, direction, postId: null });
    },
    async selectPost(postId) {
      const post = posts?.find((item) => item.id === postId);
      if (!post || !directions.includes(post.direction)) return;
      const conversationId = location.conversationId ?? await allocateConversation?.() ?? post.conversationId;
      commit({ ...location, view: 'chat', direction: post.direction, postId: post.id, conversationId });
    },
    startConversation(conversationId = null) {
      commit({ ...location, view: 'chat', postId: null, conversationId });
    },
    selectCalendarDay(date) {
      if (location.view === 'calendar' && date === location.calendarDate) return;
      commit({ ...location, view: 'calendar', calendarDate: date });
    },
    selectCalendarMode(mode) {
      if (location.view === 'calendar' && mode === location.calendarMode) return;
      commit({ ...location, view: 'calendar', calendarMode: mode });
    },
    selectCalendarStatus(status) {
      if (location.view === 'calendar' && status === (location.calendarStatus ?? 'scheduled')) return;
      commit({ ...location, view: 'calendar', calendarStatus: status });
    },
  }), [allocateConversation, commit, directions, location, posts, views]);

  const replaceView = useCallback((view: PostsWorkspaceView) => {
    commit({ ...location, view }, 'replace');
  }, [commit, location]);

  const scrollRef = useCallback((key: string): RefCallback<HTMLElement> => (node) => {
    scrollHolds.current.get(key)?.();
    scrollHolds.current.delete(key);
    scrollTrackers.current.get(key)?.();
    scrollTrackers.current.delete(key);
    if (!node) {
      scrollNodes.current.delete(key);
      return;
    }
    scrollNodes.current.set(key, node);
    const target = scrollPositions.current.get(key) ?? 0;
    node.scrollTop = target;
    // Track the reader's position while attached. The listener is removed before the tab's content leaves, so the clamp that follows
    // the leave (Home's shorter layout) is never recorded as the position to restore.
    const track = () => { scrollPositions.current.set(key, node.scrollTop); };
    node.addEventListener('scroll', track, { passive: true });
    scrollTrackers.current.set(key, () => node.removeEventListener('scroll', track));
    // The tab returns before its content has loaded, so the first restore clamps to the skeleton's height. Hold the target while the
    // content grows; release once it is reached or the reader scrolls.
    if (target > 0 && node.scrollTop < target && typeof MutationObserver !== 'undefined') {
      const release = () => {
        observer.disconnect();
        for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const) node.removeEventListener(type, release);
        scrollHolds.current.delete(key);
      };
      const observer = new MutationObserver(() => {
        if (node.scrollTop < target) node.scrollTop = target;
        if (node.scrollTop >= target) release();
      });
      observer.observe(node, { childList: true, subtree: true });
      for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const) node.addEventListener(type, release);
      scrollHolds.current.set(key, release);
    }
  }, []);

  return { location, actions, replaceView, scrollRef, locationRestored };
}
