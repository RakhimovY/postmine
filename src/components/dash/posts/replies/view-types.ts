

import type { RepliesMentionFilters } from '@/lib/replies/contract';

export type RepliesSource = 'all' | 'mine' | 'other';
export type RepliesStatusFilter = 'needs' | 'replied' | 'all';
export type RepliesPeriod = 'today' | '7d' | '30d' | 'all';
export type RepliesSort = 'newest' | 'oldest' | 'most_viewed' | 'most_liked';

/** Mirror of the wire send-eligibility; the view never invents a state. */
export type ReplySendEligibility = 'allowed' | 'blocked' | 'unverified' | 'unavailable';

export interface RepliesFilterState {
  source: RepliesSource; // default "mine"
  status: RepliesStatusFilter; // default "needs"
  period: RepliesPeriod; // default "7d"
  sort: RepliesSort; // default "newest"
  query: string;
  /** The Mentions filters; absent means none. The server applies them to the cards and counts the total. */
  mention?: RepliesMentionFilters;
}

export interface ReplyAuthorView {
  id: string;
  name: string | null;
  handle: string | null;
  avatarUrl: string | null;
  identityState: 'loaded' | 'loading' | 'unavailable';
  followersCount: number | null;
  verified: boolean | null;
}

export interface ReplyMetricsView {
  views: number | null;
  likes: number | null;
  replies: number | null;
  saved: number | null;
  reposts: number | null;
  quotes: number | null;
}

export interface ReplyMessageView {
  id: string;
  parentId: string | null;
  author: ReplyAuthorView;
  text: string | null;
  createdAt: string | null;
  availability: 'available' | 'unavailable' | 'deleted' | 'protected';
  isOurs: boolean;
  isTarget: boolean;
  responseLabel: 'unanswered' | 'replied' | null;
  /** Targets only: the wire send eligibility that decides Reply-on-X fallback vs native. */
  eligibility: ReplySendEligibility | null;
  metrics: ReplyMetricsView | null;
  permalink: string | null;
   
  media: Array<{ type: string; url: string | null; previewImageUrl: string | null; altText: string | null }> | null;
  

  urlEntities?: Array<{ url: string; expandedUrl: string; displayUrl: string }> | null;
}

export interface ReplyBranchView {
  targetId: string;
  ancestors: ReplyMessageView[];
  target: ReplyMessageView;
  ourReply: ReplyMessageView | null;
   
  manuallyDismissed: boolean;
  

  contextOnly: boolean;
}

export interface ReplyRootGroupView {
  rootId: string;
  root: ReplyMessageView;
  rootIsTarget: boolean;
  unansweredCount: number;
  countQualified: boolean;
  branches: ReplyBranchView[];
  /** The wire echo of the active source filter (see contract ReplyRootGroup.source). */
  source: RepliesSource;
  

  lane: 'mine' | 'other' | null;
}

export type RepliesViewState =
  | 'initial_sync'
  | 'ready'
  | 'empty'
  | 'no_filter_matches'
  | 'partial_zero'
  | 'stale_cache'
  | 'budget_paused'
  | 'sync_error'
  | 'never_connected'
  | 'reconnect_required';

 


/** The initial inbox state before the first sync lands. */
export const INITIAL_REPLIES_VIEW_STATE: RepliesViewState = 'initial_sync';
