


export type OwnPostKind = 'original' | 'reply' | 'quote';

export interface OwnPostCounters {
  views: number | null;
  likes: number | null;
  replies: number | null;
  reposts: number | null;
  quotes: number | null;
  bookmarks: number | null;
}

export interface OwnPost {
  postId: string;
  kind: OwnPostKind;
  createdAt: string;
  text: string;
  textComplete: boolean | null;
  quotedPostId: string | null;
  quotedAuthorId: string | null;
  inReplyToId: string | null;
  inReplyToUserId: string | null;
  conversationId: string | null;
  mediaCount: number;
  hasMedia: boolean;
  urlEntityCount: number;
  latest: (OwnPostCounters & { observedAt: string }) | null;
  source: 'timeline' | 'advanced_search';
  firstSeenAt: string;
  fetchedAt: string;
  collectorVersion: number;
}

export type CoverageStatus = 'not_started' | 'collecting' | 'partial' | 'complete' | 'unavailable';

export interface OwnPostsCoverage {
  status: CoverageStatus;
  from: string | null;
  to: string | null;
  storedCount: number;
  corpusVersion: number;
  refreshedAt: string | null;
  code: string | null;
}

export interface OwnProfile {
  name: string;
  handle: string;
  bio: string;
  followers: number | null;
  following: number | null;
  statusesCount: number | null;
  observedAt: string;
  source: 'timeline_author' | 'user_info';
}

/** Trusted, server-resolved scope. Never built from client input. */
export interface XAnalyticsScope {
  workspaceId: string;
  xUserId: string;
}

/** Server-proven analytics history of one scope; scopeKey is an opaque equality token only. */
export interface AnalyticsHistory { scopeKey: string; hasData: boolean }

/** Page bootstrap: hasData null = the read failed on a known scope; null snapshot = no live X account. */
export type HomeAnalyticsHistory = { scopeKey: string; hasData: boolean | null } | null;

/** Metrics-only, all-loaded original/quote projection; quote counters belong to the own post. */
export type LoadedOwnMetric = Pick<OwnPost, 'postId' | 'createdAt' | 'latest'> & {
  kind: 'original' | 'quote';
};

export type LoadedOwnMetricsSnapshot = {
  rows: LoadedOwnMetric[];
  coverage: OwnPostsCoverage;
  dataStamp: string;
};

export type LoadedOwnSelection = {
  rankedPostIds: string[];
  medianViews: number | null;
  eligibleLoadedCount: number;
  knownViewsCount: number;
  unknownViewsCount: number;
};

/** Read-only server evidence. Usage is post-wire telemetry, never a dispatch permission. */
export type InitialLoadEvidence = {
  dbNow: string;
  coverage: OwnPostsCoverage;
  connected: boolean;
  initial: null | {
    status: CoverageStatus | 'suspended';
    code: string | null;
    updatedAt: string;
    deadlineAt: string | null;
    leaseLive: boolean;
    epoch: string | null;
    runId: string | null;
    pages: number | null;
    cursor: string | null;
    runStored: number | null;
    lastSuccessAt: string | null;
  };
  usageCount: number;
  /** Latest zero or one row of the same initial run; SQL serializes bigint id as TEXT. */
  usage: readonly {
    id: string;
    runId: string | null;
    outcome: 'ok' | 'failed';
    op: string;
    createdAt: string;
  }[];
};

/** 'window' is the ONE lease row shared by the 7-day and 28-day refreshes of a scope. */
export type CollectionJob = 'initial' | 'window' | 'range';

// ─── CSV (X account_overview_analytics.csv) ───────────────────────────────────────────────

export const CSV_FIELDS = [
  'impressions', 'likes', 'engagements', 'bookmarks', 'shares', 'new_follows', 'unfollows',
  'replies', 'reposts', 'profile_visits', 'create_post', 'video_views', 'media_views',
] as const;
export type CsvField = (typeof CSV_FIELDS)[number];

export interface CsvRow {
  /** The file's date, literally (YYYY-MM-DD). Never re-zoned. */
  date: string;
  values: Partial<Record<CsvField, number>>;
}

export interface CsvValidationError {
  code:
    | 'empty_file' | 'missing_date_column' | 'unknown_column' | 'duplicate_column' | 'no_metric_columns'
    | 'bad_row_shape' | 'bad_date' | 'duplicate_date' | 'bad_number' | 'no_rows';
  /** 1-based line in the file; null for file-level errors. */
  line: number | null;
  /** The header text of the offending column, when one applies. */
  column: string | null;
}

export type CsvParseResult =
  | { ok: true; fields: CsvField[]; rows: CsvRow[] }
  | { ok: false; errors: CsvValidationError[] };

export type CsvCellOutcome = 'new' | 'same' | 'update' | 'kept';
