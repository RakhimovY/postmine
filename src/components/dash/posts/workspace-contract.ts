import type { ReactNode, RefCallback } from 'react';

import type { Direction } from '@/lib/agents/content-contracts';
import {
  POSTS_WORKSPACE_VIEWS,
  type PostsWorkspaceView,
} from '@/lib/connections/oauth-return-contract';
import type { ComposerTab } from '@/lib/composer-drafts/contract';

export { POSTS_WORKSPACE_VIEWS };
export type { PostsWorkspaceView };
export type PostsWorkspaceDirection = Direction;

/** Queue's addressable view; legacy Month/Week deep links retain their meaning. */
export const POSTS_WORKSPACE_CALENDAR_MODES = ['list', 'month', 'week'] as const;
export type PostsWorkspaceCalendarMode = (typeof POSTS_WORKSPACE_CALENDAR_MODES)[number];

export type PostsWorkspaceLocation = {
  view: PostsWorkspaceView;
  direction: PostsWorkspaceDirection;
  postId: string | null;
  conversationId: string | null;
  

  calendarDate?: string | null;
  calendarMode?: PostsWorkspaceCalendarMode;
  /** Queue's tab (scheduled by default): `?status=` addresses it, so a reload keeps the tab. */
  calendarStatus?: ComposerTab;
};

export type PostsWorkspacePost = {
  id: string;
  direction: PostsWorkspaceDirection;
  conversationId: string | null;
};

export type PostsWorkspaceActions = {
  selectView: (view: PostsWorkspaceView) => void;
  selectDirection: (direction: PostsWorkspaceDirection) => void;
  selectPost: (postId: string) => void;
  startConversation: (conversationId?: string | null) => void;
  /**
   * Selecting a day keeps the current view; the Calendar owns what it scrolls to. Optional for the
   * same reason as the location fields above: only the Calendar calls them, and only the workspace
   * hook produces them.
   */
  selectCalendarDay?: (date: string | null) => void;
  selectCalendarMode?: (mode: PostsWorkspaceCalendarMode) => void;
  selectCalendarStatus?: (status: ComposerTab) => void;
};

export type PostsWorkspaceSlotProps = {
  location: PostsWorkspaceLocation;
  actions: PostsWorkspaceActions;
  scrollRef: RefCallback<HTMLElement>;
  /** The shell's current content destination. */
  contextView?: Extract<PostsWorkspaceView, 'posts' | 'calendar'>;
  isPhone?: boolean;
  /** True only while this slot's concrete source section is the visible active view. */
  active?: boolean;
};

export type PostsWorkspaceSlot = (props: PostsWorkspaceSlotProps) => ReactNode;

export type PostsWorkspaceLabels = {
  workspace: string;
  destinations: Record<Exclude<PostsWorkspaceView, 'chat'>, string>;
};

export type PostsWorkspaceStateOptions = {
  /** Identity-capability allowlist; omitted means every registered workspace destination. */
  views?: readonly PostsWorkspaceView[];
  directions: readonly PostsWorkspaceDirection[];
  posts?: readonly PostsWorkspacePost[];
  conversationIds?: readonly string[];
  /** Resolves the server-owned empty Draft, reusing it until a successful send. */
  allocateConversation?: () => string | Promise<string>;
  /**
   * False while the mounting integration is still resolving which posts and conversations exist.
   * A deep link keeps its selection until then, so a reload cannot drop a valid card or thread
   * during the first snapshot fetch. Defaults to true.
   */
  ready?: boolean;
  /**
   * False while the shell shows another destination (Context, Account, Plans). The workspace stays
   * mounted with its state, but it neither restores from nor writes to the address, so the
   * destination's own `?view=` survives a reload. It restores from the address again when active.
   * Defaults to true.
   */
  active?: boolean;
};
