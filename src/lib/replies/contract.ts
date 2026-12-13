


export type RepliesSource = 'all' | 'mine' | 'other';
 
export type RepliesGroupLane = 'mine' | 'other';
export type RepliesStatusFilter = 'needs' | 'replied' | 'all';
export type RepliesPeriod = 'today' | '7d' | '30d' | 'all';
export type RepliesSort = 'newest' | 'oldest' | 'most_viewed' | 'most_liked';
export type ResponseObservation = 'answered' | 'no_reply_found' | 'unknown';
export type SendEligibility = 'allowed' | 'blocked' | 'unverified' | 'unavailable';

export interface ReplyAuthor {
  id: string;
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
  identityState: 'loaded' | 'loading' | 'unavailable';
  followersCount: number | null;
  verified: boolean | null;
}

export interface ReplyMetrics {
  views: number | null;
  likes: number | null;
  replies: number | null;
  saved: number | null;
  reposts: number | null;
  quotes: number | null;
  fetchedAt: string | null;
}

export interface ReplyMessage {
  /** X post ID (string, 64-bit safe - never a number). */
  id: string;
  parentId: string | null;
  author: ReplyAuthor;
  text: string | null;
  /** ISO instant of the X post, or null while unknown. */
  createdAt: string | null;
  availability: 'available' | 'unavailable' | 'deleted' | 'protected';
  /** Authored by the connected account. */
  isOurs: boolean;
  /** Actionable incoming item (an inbox target). */
  isTarget: boolean;
  /** Targets only: observed response state, uncertainty-preserving. */
  responseObservation: ResponseObservation | null;
  /** Targets only: API send eligibility. */
  eligibility: SendEligibility | null;
  metrics: ReplyMetrics | null;
  

  media?: Array<{ type: string; url: string | null; previewImageUrl: string | null; altText: string | null }> | null;
  

  urlEntities?: Array<{ url: string; expandedUrl: string; displayUrl: string }> | null;
  

  quotedPostId?: string | null;
}

export interface ReplyBranch {
  targetId: string;
  /** Root excluded, chronological, may be empty. */
  ancestors: ReplyMessage[];
  target: ReplyMessage;
  /** Confirmed direct answer to the target (immediate_parent_id equality), or null. */
  ourReply: ReplyMessage | null;
   
  manuallyDismissed: boolean;
  

  contextOnly?: boolean;
}

export interface ReplyRootGroup {
  rootId: string;
  root: ReplyMessage;
  source: RepliesSource;
  /** Standalone mention: root === target, rendered once. */
  rootIsTarget: boolean;
  

  lane?: RepliesGroupLane | null;
  /** Distinct no-observed-answer targets in the current scope. */
  unansweredCount: number;
  /** True when the count is qualified by incomplete coverage. */
  countQualified: boolean;
  branches: ReplyBranch[];
  hasMoreBranches: boolean;
}

export interface RepliesCoverage {
  lastSuccessfulSyncAt: string | null;
  /** Earliest loaded incoming created_at. */
  loadedFrom: string | null;
  loadedTo: string | null;
  complete: boolean;
  gaps: Array<{ from: string; to: string; reason: 'expired_horizon' | 'budget' | 'error' | 'run_time_slice' }>;
  outgoingCoverageComplete: boolean;
  budgetPaused: boolean;
  pendingSync: boolean;
}

export type RepliesInboxState =
  | 'never_connected'
  | 'reconnect_required'
  | 'initial_sync'
  | 'ready'
  | 'empty'
  | 'no_filter_matches'
  | 'partial_zero'
  | 'stale_cache'
  | 'budget_paused'
  | 'sync_error';

export interface RepliesInboxResponse {
  state: RepliesInboxState;
  roots: ReplyRootGroup[];
  cursor: string | null;
  coverage: RepliesCoverage;
  skippedAuthorCount: number;
  /** Mention cards in scope for the current filters, without the Mentions filters (the M of "N of M match filters"). */
  scopeTotal: number;
  /** Mention cards in scope with the Mentions filters too (all pages, not this page): the Mentions toolbar total. */
  total: number;
}

/** The Mentions filters (client list and server total use the same rule). A zero minimum is no filter. */
export interface RepliesMentionFilters {
  minLikes: number;
  minRetweets: number;
  minViews: number;
  minFollowers: number;
  verifiedOnly: boolean;
}

export interface RepliesSyncStatus {
  jobId: string | null;
  running: boolean;
  startedAt: string | null;
  lastSuccessfulSyncAt: string | null;
   
  coveredTo: string | null;
  cooldownUntil: string | null;
  budgetPaused: boolean;
  error: string | null;
}

 

export interface ReplyContextMedia {
  type: string;
  url: string | null;
  previewImageUrl: string | null;
  altText: string | null;
}

export interface ReplyContextRoot {
  id: string;
   
  authorId: string | null;
  availableText: string | null;
  mediaMetadata: ReplyContextMedia[];
  fetchedAt: string | null;
}

export interface ReplyContextNode {
  id: string;
  parentId: string | null;
   
  authorId: string | null;
  /** Computed from the verified connected X ID, never a display name. */
  speakerRole: 'self' | 'other';
  availableText: string | null;
  fetchedAt: string | null;
}

export interface ReplyContextCoverage {
  complete: boolean;
  missingIds: string[];
  unavailableIds: string[];
  expiredSegments: Array<{ from: string; to: string }>;
  truncatedReason: string | null;
}

export interface ReplyContextRevision {
  manifestHash: string;
  summaryRevision: string | null;
}

/**
 * The server-resolved conversation manifest for one exact incoming target. For a standalone
 * mention, root equals target: the post is serialized once (in `root`) and referenced by both
 * roles; `ancestors` excludes root and target.
 */
export interface ReplyContextManifest {
  root: ReplyContextRoot;
  ancestors: ReplyContextNode[];
  target: ReplyContextNode;
  coverage: ReplyContextCoverage;
  revision: ReplyContextRevision;
}
