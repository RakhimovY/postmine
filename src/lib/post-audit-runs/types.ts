


import type {
  PublicAuditFailureCode,
  PublicAuditPost,
  PublicAuditProfile,
} from '@/lib/post-audit/public-audit-reader';

/** Closed run lifecycle. `partial` = stopped early with some honest results. */
export type PostAuditRunStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled';

/** Runner stage inside a non-terminal status. */
export type PostAuditRunStage = 'collecting' | 'evaluating' | 'done';

/**
 * Closed stop-cause set. Reader-level causes are forwarded verbatim from the reader's
 * own snapshot; runner-level causes are the five listed here.
 */


/** Terminal statuses: no further claim may advance the run. */
export const TERMINAL_RUN_STATUSES: readonly PostAuditRunStatus[] = [
  'completed',
  'partial',
  'failed',
  'cancelled',
];

/**
 * Run ids are uuids; validating the SHAPE before any DB call makes a malformed `:id`
 * collapse into the same 404 as unknown/unowned instead of a PostgREST 22P02 error.
 */
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidRunId(id: string): boolean {
  return RUN_ID_PATTERN.test(id);
}

export function isTerminalRunStatus(status: string): boolean {
  return TERMINAL_RUN_STATUSES.includes(status as PostAuditRunStatus);
}

/** Event schema version (bumped only on a breaking payload change). */


/** Closed event type set streamed over SSE (`event:` field, seq is the SSE `id:`). */
export type PostAuditEventType =
  | 'run.created'
  | 'reader.started'
  | 'reader.completed'
  | 'reader.uncertain'
  | 'post.completed'
  | 'post.failed'
  

  | 'post.deferred'
  | 'run.completed'
  | 'run.cancelled';

/**
 * The provider composition a run executes under, as PERSISTED on the row. 'off' never
 * reaches storage: the routes 404 before a run exists.
 */
export type PostAuditRunProviderMode = 'demo' | 'live';

export interface PostAuditRunRow {
  id: string;
  guest_owner: string;
  idempotency_key: string;
  handle: string;
   
  handle_key: string;
   
  is_cache_copy: boolean;
  status: PostAuditRunStatus;
  stage: PostAuditRunStage;
  stop_cause: string | null;
  deadline_at: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  fence_token: number | string;
  rubric_version: string;
  model_version: string;
  policy_version: string;
  posts_planned: number;
  posts_done: number;
  reserved_credits: number;
  spent_credits: number;
  reserved_input_tokens: number | string;
  spent_input_tokens: number | string;
  /** Which provider composition this run executes under; only 'live' is capped. */
  provider_mode: PostAuditRunProviderMode;
  

  admission_credits: number;
  admission_input_tokens: number | string;
  result: PostAuditRunResult;
  created_at: string;
  updated_at: string;
}

/** jsonb `result` on the run row: reader snapshot summary + final outcome stamp. */
export interface PostAuditRunResult {
  reader?: {
    ok: boolean;
    status: string;
    stopCause: string;
    estimatedCredits: number;
    counters: { fetched: number; eligible: number; pages: number; calls: number };
    failure: unknown;
    profile: PublicAuditProfile | null;
    fetchedAt: string;
  };
  final?: {
    completedAt: string;
    postsDone: number;
    postsPlanned: number;
  };
}

export interface PostAuditPostRow {
  run_id: string;
  post_id: string;
  result_version: string;
  status: 'pending' | 'done' | 'failed';
  payload: PublicAuditPost;
  

  outcome: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export interface PostAuditEventRow {
  run_id: string;
  seq: number | string;
  schema_version: number;
  type: PostAuditEventType;
  payload: Record<string, unknown>;
  created_at: string;
}



export interface PostAuditSnapshotProfile {
  /** The provider username, verbatim (the audited identity). */
  handle: string;
  displayName: string | null;
  avatarUrl: string | null;
  /** The provider cover image (reader `coverUrl`); null when the account has none. */
  bannerUrl: string | null;
  

  profileUrl: string | null;
  bio: string | null;
  

  bioUrlEntities: Array<{ url: string; expandedUrl: string; displayUrl: string }> | null;
  verified: boolean | null;
  location: string | null;
  joinedAt: string | null;
  followers: number | null;
  following: number | null;
  postsCount: number | null;
}

/** Public engagement counts as normalized; an absent provider value stays null, never 0. */
export interface PostAuditSnapshotMetrics {
  replies: number | null;
  reposts: number | null;
  likes: number | null;
  views: number | null;
}



export interface PostAuditReaderFailureDto {
  code: PublicAuditFailureCode | 'protected';
}

/** Guest-facing run snapshot (GET /api/post-audits/:id). Owner-scoped, honest. */
export interface PostAuditSnapshotDto {
  /** The resolved provider mode this run executes in ('off' 404s before any snapshot). */
  providerMode: 'demo' | 'live';
  runId: string;
  handle: string;
  status: PostAuditRunStatus;
  stage: PostAuditRunStage;
  stopCause: string | null;
  createdAt: string;
  deadlineAt: string;
  versions: { rubric: string; model: string; policy: string };
  counters: {
    postsPlanned: number;
    postsDone: number;
    creditsSpent: number;
    creditsReserved: number;
    inputTokensSpent: number;
    inputTokensReserved: number;
  };
  caps: { readerCredits: number; evaluatorInputTokens: number };
  profile: PostAuditSnapshotProfile | null;
  

  failure: PostAuditReaderFailureDto | null;
  posts: Array<{
    postId: string;
    status: 'pending' | 'done' | 'failed';
    verdict?: string;
    abstention?: string;
    /** The post body the reader presented, verbatim - the audited content itself. */
    text: string;
    /** The provider's permalink for this post; null when the row carried none. */
    permalink: string | null;
    createdAt: string | null;
    metrics: PostAuditSnapshotMetrics;
    

    media: PublicAuditPost['media'];
    

    urlEntities: Array<{ url: string; expandedUrl: string; displayUrl: string }> | null;
    

    quotedPost: {
      id: string;
      text: string;
      authorHandle: string | null;
      authorName: string | null;
      url: string | null;
    } | null;
  }>;
}

/** Fence-token helper: Postgres bigint may arrive as a string through PostgREST. */
export function fenceTokenOf(run: Pick<PostAuditRunRow, 'fence_token'>): number {
  return Number(run.fence_token);
}

/** bigint token counters may arrive as strings; coerce before arithmetic. */
export function bigintOf(value: number | string): number {
  return Number(value);
}



export function postDeferralsOf(post: Pick<PostAuditPostRow, 'outcome'>): number {
  const value = post.outcome?.deferrals;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

 
export interface PostBatchFallback {
  error: string;
  call?: unknown;
}

/**
 * The pending row's batch-fallback marker, or null: a post whose batch call failed as a whole
 * is evaluated by a single call from then on, across invocations, deadlines and crashes.
 */
export function postBatchFallbackOf(post: Pick<PostAuditPostRow, 'outcome'>): PostBatchFallback | null {
  const value = post.outcome?.batchFallback;
  if (value === null || typeof value !== 'object' || !('error' in value) || typeof value.error !== 'string') {
    return null;
  }
  return { error: value.error, call: 'call' in value ? value.call : undefined };
}

// Re-exported for consumer convenience - the runner composes exactly these two stages.
export type { DecisionProvider, DecisionCallResult } from '@/lib/jev/provider';
export type { JevEnvelope } from '@/lib/jev/types';
export type { PublicAuditPost, PublicAuditSnapshot } from '@/lib/post-audit/public-audit-reader';
