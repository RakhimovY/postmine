


import 'server-only';

import { logWarn } from '@/lib/log';

import type { SupabaseClient } from '@supabase/supabase-js';

import { classifySendEligibility } from './eligibility';
import { mergeAuthorFields, type NormalizedAuthor, type NormalizedXPost } from './normalize';
import type { GatewayPauseReason } from '@/lib/x-gateway/ledger';
import { X_PROFILE_CACHE_TTL_SECONDS } from '@/lib/x-gateway/types';

export type RepliesLane = 'incoming' | 'outgoing';
export type RepliesInboxLane = 'mine' | 'other' | 'unresolved';

export interface RepliesScope {
  workspaceId: string;
  userId: string;
  xAccountId: string;
}

export interface InboxTargetRow {
  id: string;
  x_post_id: string;
  lane: RepliesInboxLane;
  root_id: string | null;
  response_observation: 'answered' | 'no_reply_found' | 'unknown';
  answered_by_post_id: string | null;
  observation_qualified: boolean;
  delivery: 'idle' | 'sending' | 'sent' | 'failed' | 'unknown';
  eligibility: 'allowed' | 'blocked' | 'unverified' | 'unavailable';
  first_seen_at: string;
  last_seen_at: string;
   
  manually_dismissed_at: string | null;
}

export interface PostRow {
  x_post_id: string;
   
  author_id: string | null;
  text: string | null;
  note_text: string | null;
  created_at_x: string | null;
  conversation_id: string | null;
  immediate_parent_id: string | null;
  in_reply_to_user_id: string | null;
  mention_user_ids: string[] | null;
  metrics: Record<string, unknown> | null;
  media: Array<Record<string, unknown>> | null;
  

  referenced_posts: Array<{ type: string; id: string }> | null;
  

  url_entities: Array<{ url: string; expandedUrl: string; displayUrl: string }> | null;
  /** Provider reply-permission signal as fetched (X data dictionary: everyone/mentioned_users/followers); null while unknown. */
  reply_settings: string | null;
  availability: 'available' | 'unavailable' | 'deleted' | 'protected';
  fetched_at: string;
}

 
export function hasKnownAuthor(row: PostRow): row is PostRow & { author_id: string } {
  return row.author_id !== null;
}

export interface AuthorRow {
  author_id: string;
  username: string | null;
  name: string | null;
  avatar_url: string | null;
  identity_state: 'loaded' | 'loading' | 'unavailable';
  fetched_at: string | null;
  followers_count: number | null;
  verified: boolean | null;
}

export interface EvidenceRow {
  target_post_id: string;
  our_post_id: string;
  state: 'confirmed' | 'deleted';
  observed_at: string;
}

export interface CheckpointRow {
  lane: RepliesLane;
  query_hash: string;
  window_start: string;
  window_end: string;
  root_id: string;
  pending_token: string | null;
  pending_max_id: string | null;
  committed_since_id: string | null;
  committed_until: string | null;
  status: 'active' | 'paused' | 'exhausted' | 'expired' | 'failed';
  

  pause_reason: string | null;
}

 
const PROVIDER_BUDGET_PAUSE_REASONS: Readonly<Record<GatewayPauseReason, true>> = {
  run_credit_cap: true, daily_credit_cap: true, ledger_unavailable: true,
};



export function isBudgetPause(row: Pick<CheckpointRow, 'status' | 'pause_reason' | 'query_hash'> | null): boolean {
  if (row?.status !== 'paused') return false;
  if (row.pause_reason !== null) return Object.hasOwn(PROVIDER_BUDGET_PAUSE_REASONS, row.pause_reason);
  return !row.query_hash.startsWith('provider:');
}

export interface CoverageRow {
  lane: RepliesLane;
  covered_from: string | null;
  covered_to: string | null;
  complete: boolean;
  last_successful_sync_at: string | null;
}

export interface CoverageGapRow {
  gap_from: string;
  gap_to: string;
  reason: 'expired_horizon' | 'budget' | 'error' | 'run_time_slice';
}



export interface CoverageGapInsert extends CoverageGapRow {
  run_id: string | null;
  

  run_trigger: string | null;
}

export interface SyncJobRow {
  id: string;
  lane: RepliesLane;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'stopped';
  step: string | null;
  pending_token: string | null;
  /** Lease stamp the live-runner check reads (claimSyncJob join/takeover decision). */
  lease_until: string;
  started_at: string;
  finished_at: string | null;
  pages_done: number;
  posts_stored: number;
  last_error: string | null;
}

export type AdminClient = Pick<SupabaseClient, 'from' | 'rpc'>;

/** The tenant triple shared by every table's unique key. */
const SCOPE_CONFLICT = 'workspace_id,user_id,x_account_id';
/** Per-table conflict targets - each must match that table's declared unique constraint. */
const POST_CONFLICT = `${SCOPE_CONFLICT},x_post_id`;
const INBOX_CONFLICT = `${SCOPE_CONFLICT},x_post_id`;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) chunks.push(items.slice(offset, offset + size));
  return chunks;
}

function throwIf(error: { message: string | null } | null, what: string): void {
  if (error) throw new Error(`replies store ${what} failed: ${error.message}`);
}

 
export type TargetDismissalOutcome = 'written' | 'unavailable';

const POST_COLUMNS = 'x_post_id,author_id,text,note_text,created_at_x,conversation_id,immediate_parent_id,in_reply_to_user_id,mention_user_ids,metrics,media,reply_settings,availability,fetched_at';


const POST_COLUMNS_ENTITIES = `${POST_COLUMNS},referenced_posts,url_entities`;


const POST_COLUMNS_LEGACY = `${POST_COLUMNS},referenced_posts`;
function isMissingUrlEntitiesColumn(error: { code?: string | null; message: string | null }): boolean {
   
  // SQLSTATE does not name the column, so the stable column name inside the message carries
  // the identity; a 42703 for any other column propagates as the real error it is.
  return error?.code === '42703' && (error?.message ?? '').includes('url_entities');
}
/** Normalize a read row: the degraded legacy select leaves url_entities undefined -> null. */
function postRowFrom(data: unknown): PostRow {
  const row = data as PostRow;
  return { ...row, url_entities: row.url_entities ?? null };
}
const TARGET_COLUMNS = 'id,x_post_id,lane,root_id,response_observation,answered_by_post_id,observation_qualified,delivery,eligibility,first_seen_at,last_seen_at,manually_dismissed_at';
const TARGET_COLUMNS_LEGACY = TARGET_COLUMNS.replace(',manually_dismissed_at', '');


function isMissingDismissalColumn(error: { code?: string | null; message: string | null }): boolean {
   
  // wording - hosted Postgres words 42703 differently than the local schema-cache text. The
  // tolerance stays scoped to THIS column: the SQLSTATE does not name the column, so the
  // stable column name inside the message carries the identity, and a 42703 for any other
  // column propagates as the real error it is.
  return error?.code === '42703' && (error?.message ?? '').includes('manually_dismissed_at');
}
const JOB_COLUMNS = 'id,lane,status,step,pending_token,lease_until,started_at,finished_at,pages_done,posts_stored,last_error';
/** Unpaginated reads stop under PostgREST max_rows (default 1000) - stay below it. */
const SELECT_PAGE_SIZE = 500;

// ─── posts + authors ─────────────────────────────────────────────────────────────

function postRowsFor(scope: RepliesScope, posts: readonly NormalizedXPost[], now: string) {
  return posts.map((post) => ({
    workspace_id: scope.workspaceId,
    user_id: scope.userId,
    x_account_id: scope.xAccountId,
    x_post_id: post.xPostId,
    author_id: post.authorId,
    text: post.text,
    note_text: post.noteText,
    created_at_x: post.createdAt,
    conversation_id: post.conversationId,
    immediate_parent_id: post.immediateParentId,
    referenced_posts: post.referencedPosts,
    mention_user_ids: post.mentionUserIds,
    in_reply_to_user_id: post.inReplyToUserId,
    edit_history_tweet_ids: post.editHistoryTweetIds,
    metrics: post.metrics,
    media: post.media,
    url_entities: post.urlEntities ?? [],
    reply_settings: post.replySettings,
    availability: post.availability,
    fetched_at: now,
    updated_at: now,
  }));
}



export async function upsertRepliesPosts(
  admin: AdminClient,
  scope: RepliesScope,
  posts: readonly NormalizedXPost[],
): Promise<number> {
  if (posts.length === 0) return 0;
  const rows = postRowsFor(scope, posts, new Date().toISOString());
  const { error } = await admin
    .from('replies_posts')
    .upsert(rows, { onConflict: POST_CONFLICT });
  throwIf(error, 'post upsert');
  return rows.length;
}

 

const OWN_PROBE_COLUMN = 'own_parent_probe_completed_at';

/** The completion-metadata column is absent (code deployed before its migration). */
export class OwnParentProbeColumnMissing extends Error {}

export interface OwnParentProbeState {
  availability: PostRow['availability'];
  authorId: string | null;
  /** Non-null exactly when a confirmed completed official own probe was recorded. */
  completedAt: string | null;
}

/**
 * Own acquisition metadata ONLY - ordinary cached-parent readers never select this column.
 * A 42703 naming exactly this column throws OwnParentProbeColumnMissing; every other error
 * throws as-is. Callers fail CLOSED (no own wire) on either.
 */
export async function selectOwnParentProbeStates(
  admin: AdminClient,
  scope: RepliesScope,
  xPostIds: readonly string[],
  signal: AbortSignal,
): Promise<Map<string, OwnParentProbeState>> {
  const byId = new Map<string, OwnParentProbeState>();
  for (const batch of chunk([...new Set(xPostIds)], 200)) {
    const { data, error } = await admin.from('replies_posts').select(`x_post_id,author_id,availability,${OWN_PROBE_COLUMN}`)
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('x_post_id', batch)
      .abortSignal(signal);
    if (error?.code === '42703' && (error.message ?? '').includes(OWN_PROBE_COLUMN)) {
      throw new OwnParentProbeColumnMissing('own parent probe column missing');
    }
    throwIf(error, 'own parent probe select');
    for (const row of (data ?? []) as unknown as Array<{ x_post_id: string; author_id: string | null; availability: PostRow['availability']; own_parent_probe_completed_at: string | null }>) {
      byId.set(row.x_post_id, { availability: row.availability, authorId: row.author_id, completedAt: row.own_parent_probe_completed_at });
    }
  }
  return byId;
}

/**
 * Own positive writes: the normalized posts of a confirmed official probe, EVERY row carrying
 * the same required completion marker (a homogeneous payload, never mixed with ordinary rows).
 */
export async function upsertOwnParentPosts(
  admin: AdminClient,
  scope: RepliesScope,
  posts: readonly NormalizedXPost[],
  completedAt: string,
  signal: AbortSignal,
): Promise<void> {
  if (posts.length === 0) return;
  const rows = postRowsFor(scope, posts, completedAt).map((row) => ({ ...row, [OWN_PROBE_COLUMN]: completedAt }));
  const { error } = await admin.from('replies_posts').upsert(rows, { onConflict: POST_CONFLICT }).abortSignal(signal);
  throwIf(error, 'own parent post upsert');
}

export type OwnParentProbeOutcome = 'deleted' | 'protected' | 'unavailable';

/**
 * Own negative/unresolved outcomes of a confirmed official probe. Absent rows are inserted
 * (insert-if-absent) with their facts AND the completion marker; an existing row is updated
 * ONLY while it is still an ambiguous `unavailable` row without a marker, so a concurrently
 * committed available or classified-negative row always wins. `unavailable` = the probe
 * completed but X classified nothing for that id: terminal for own acquisition, never a
 * fabricated negative.
 */
export async function persistOwnParentProbeOutcomes(
  admin: AdminClient,
  scope: RepliesScope,
  outcomes: ReadonlyArray<{ xPostId: string; availability: OwnParentProbeOutcome }>,
  completedAt: string,
  signal: AbortSignal,
): Promise<void> {
  if (outcomes.length === 0) return;
  const rows = outcomes.map((outcome) => ({
    workspace_id: scope.workspaceId,
    user_id: scope.userId,
    x_account_id: scope.xAccountId,
    x_post_id: outcome.xPostId,
    author_id: null,
    text: null,
    conversation_id: null,
    immediate_parent_id: null,
    availability: outcome.availability,
    fetched_at: completedAt,
    updated_at: completedAt,
    [OWN_PROBE_COLUMN]: completedAt,
  }));
  const inserted = await admin.from('replies_posts')
    .upsert(rows, { onConflict: POST_CONFLICT, ignoreDuplicates: true }).abortSignal(signal);
  throwIf(inserted.error, 'own parent outcome insert');
  for (const availability of ['deleted', 'protected', 'unavailable'] as const) {
    const ids = outcomes.filter((outcome) => outcome.availability === availability).map((outcome) => outcome.xPostId);
    if (ids.length === 0) continue;
    const { error } = await admin.from('replies_posts')
      .update({ availability, updated_at: completedAt, [OWN_PROBE_COLUMN]: completedAt })
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('x_post_id', ids)
      .eq('availability', 'unavailable').is(OWN_PROBE_COLUMN, null)
      .abortSignal(signal);
    throwIf(error, 'own parent outcome update');
  }
}

/**
 * Trusted own-reply parent references already stored by the outgoing lanes: rows authored by
 * the connected account that reply to another post. Scoped by the full tenant triple, paged.
 */
export async function selectOwnReplyParentRefs(
  admin: AdminClient,
  scope: RepliesScope,
  signal: AbortSignal,
): Promise<Array<{ parentId: string; parentAuthorId: string | null }>> {
  const refs: Array<{ parentId: string; parentAuthorId: string | null }> = [];
  for (let offset = 0; ; offset += SELECT_PAGE_SIZE) {
    const { data, error } = await admin.from('replies_posts').select('immediate_parent_id,in_reply_to_user_id')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
      .eq('author_id', scope.xAccountId)
      .not('immediate_parent_id', 'is', null)
      .order('x_post_id', { ascending: false })
      .range(offset, offset + SELECT_PAGE_SIZE - 1)
      .abortSignal(signal);
    throwIf(error, 'own reply refs select');
    const rows = (data ?? []) as unknown as Array<{ immediate_parent_id: string; in_reply_to_user_id: string | null }>;
    for (const row of rows) refs.push({ parentId: row.immediate_parent_id, parentAuthorId: row.in_reply_to_user_id });
    if (rows.length < SELECT_PAGE_SIZE) return refs;
  }
}



export interface UnavailablePlaceholder {
  xPostId: string;
  authorId: string | null;
  conversationId: string | null;
}

export async function insertUnavailablePlaceholders(
  admin: AdminClient,
  scope: RepliesScope,
  placeholders: readonly UnavailablePlaceholder[],
): Promise<void> {
  if (placeholders.length === 0) return;
  const now = new Date().toISOString();
  const rows = placeholders.map((placeholder) => ({
    workspace_id: scope.workspaceId,
    user_id: scope.userId,
    x_account_id: scope.xAccountId,
    x_post_id: placeholder.xPostId,
    author_id: placeholder.authorId,
    text: null,
    conversation_id: placeholder.conversationId,
    immediate_parent_id: null,
    availability: 'unavailable',
    fetched_at: now,
    updated_at: now,
  }));
  const { error } = await admin
    .from('replies_posts')
    .upsert(rows, { onConflict: POST_CONFLICT, ignoreDuplicates: true });
  throwIf(error, 'unavailable placeholder insert');
}

export async function selectPostRows(
  admin: AdminClient,
  scope: RepliesScope,
  xPostIds: readonly string[],
): Promise<Map<string, PostRow>> {
  const byId = new Map<string, PostRow>();
  let columns = POST_COLUMNS_ENTITIES;
  for (const batch of chunk([...new Set(xPostIds)], 200)) {
    let { data, error } = await admin.from('replies_posts').select(columns)
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('x_post_id', batch);
    if (error && columns !== POST_COLUMNS_LEGACY && isMissingUrlEntitiesColumn(error)) {
      // Review F8 precedent: code deployed before the hosted migration - degrade once and
      // keep the window scoped to THIS read.
      columns = POST_COLUMNS_LEGACY;
      ({ data, error } = await admin.from('replies_posts').select(columns)
        .eq('workspace_id', scope.workspaceId)
        .eq('user_id', scope.userId)
        .eq('x_account_id', scope.xAccountId).in('x_post_id', batch));
    }
    throwIf(error, 'post select');
    for (const row of (data ?? []) as unknown as PostRow[]) byId.set(row.x_post_id, postRowFrom(row));
  }
  return byId;
}



export async function selectAllPostRows(admin: AdminClient, scope: RepliesScope): Promise<PostRow[]> {
  const rows: PostRow[] = [];
  let columns = POST_COLUMNS_ENTITIES;
  for (let offset = 0; ; offset += SELECT_PAGE_SIZE) {
    let { data, error } = await admin.from('replies_posts').select(columns)
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
      .order('x_post_id', { ascending: true })
      .range(offset, offset + SELECT_PAGE_SIZE - 1);
    if (error && columns !== POST_COLUMNS_LEGACY && isMissingUrlEntitiesColumn(error)) {
      columns = POST_COLUMNS_LEGACY;
      ({ data, error } = await admin.from('replies_posts').select(columns)
        .eq('workspace_id', scope.workspaceId)
        .eq('user_id', scope.userId)
        .eq('x_account_id', scope.xAccountId)
        .order('x_post_id', { ascending: true })
        .range(offset, offset + SELECT_PAGE_SIZE - 1));
    }
    throwIf(error, 'post select all');
    const page = ((data ?? []) as unknown as PostRow[]).map(postRowFrom);
    rows.push(...page);
    if (page.length < SELECT_PAGE_SIZE) break;
  }
  return rows;
}

/** Children grouped by their immediate_parent_id (evidence discovery input). */
export async function selectPostRowsByParentIds(
  admin: AdminClient,
  scope: RepliesScope,
  parentIds: readonly string[],
): Promise<Map<string, PostRow[]>> {
  const byParent = new Map<string, PostRow[]>();
  let columns = POST_COLUMNS_ENTITIES;
  for (const batch of chunk([...new Set(parentIds)], 200)) {
    let { data, error } = await admin.from('replies_posts').select(columns)
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('immediate_parent_id', batch);
    if (error && columns !== POST_COLUMNS_LEGACY && isMissingUrlEntitiesColumn(error)) {
      columns = POST_COLUMNS_LEGACY;
      ({ data, error } = await admin.from('replies_posts').select(columns)
        .eq('workspace_id', scope.workspaceId)
        .eq('user_id', scope.userId)
        .eq('x_account_id', scope.xAccountId).in('immediate_parent_id', batch));
    }
    throwIf(error, 'post select by parent');
    for (const row of (data ?? []) as unknown as PostRow[]) {
      const normalized = postRowFrom(row);
      if (!normalized.immediate_parent_id) continue;
      const group = byParent.get(normalized.immediate_parent_id);
      if (group) group.push(normalized);
      else byParent.set(normalized.immediate_parent_id, [normalized]);
    }
  }
  return byParent;
}

/** Mark lookup-missed ids (deleted/unavailable) so branches render honest placeholders. */
export async function markPostsAvailability(
  admin: AdminClient,
  scope: RepliesScope,
  xPostIds: readonly string[],
  availability: 'unavailable' | 'deleted' | 'protected',
): Promise<void> {
  const ids = [...new Set(xPostIds)];
  if (ids.length === 0) return;
  const now = new Date().toISOString();
  for (const batch of chunk(ids, 200)) {
    const { error } = await admin.from('replies_posts').update({ availability, updated_at: now })
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('x_post_id', batch);
    throwIf(error, 'availability update');
  }
}

export async function upsertRepliesAuthors(
  admin: AdminClient,
  scope: RepliesScope,
  authors: readonly NormalizedAuthor[],
  attemptedAt: Date = new Date(),
): Promise<void> {
  if (authors.length === 0) return;
  const now = attemptedAt.toISOString();
  const merged = new Map<string, NormalizedAuthor>();
  for (const author of authors) merged.set(author.authorId, mergeAuthorFields(merged.get(author.authorId), author));
  const rows = [...merged.values()].map((author) => ({
    workspace_id: scope.workspaceId,
    user_id: scope.userId,
    x_account_id: scope.xAccountId,
    author_id: author.authorId,
    username: author.username,
    name: author.name,
    avatar_url: author.avatarUrl,
    followers_count: author.followersCount,
    verified: author.verified,
    identity_state: 'loaded' as const,
    fetched_at: now,
    updated_at: now,
  }));
  const { error } = await admin
    .from('replies_authors')
    .upsert(rows, { onConflict: `${SCOPE_CONFLICT},author_id` });
  throwIf(error, 'author upsert');
}

/** One atomic refresh admission per author/window, including concurrent render requests. */
export async function claimRepliesIdentityLookup(admin: AdminClient, scope: RepliesScope,
  authorIds: readonly string[], attemptedAt: Date,
): Promise<string[]> {
  if (authorIds.length === 0) return [];
  const { data, error } = await admin.rpc('replies_claim_identity_lookup', {
    p_workspace_id: scope.workspaceId, p_user_id: scope.userId, p_x_account_id: scope.xAccountId,
    p_author_ids: [...new Set(authorIds)], p_now: attemptedAt.toISOString(), p_retry_seconds: X_PROFILE_CACHE_TTL_SECONDS,
  });
  throwIf(error, 'author identity admission');
  return (data ?? []) as string[];
}

/** Called only after the gateway proves no attempt row exists for this request scope. */
export async function releaseUnsentIdentityLookup(admin: AdminClient, scope: RepliesScope,
  authorIds: readonly string[], attemptedAt: Date,
): Promise<void> {
  if (authorIds.length === 0) return;
  const { error } = await admin.from('replies_authors').update({ fetched_at: null })
    .eq('workspace_id', scope.workspaceId).eq('user_id', scope.userId).eq('x_account_id', scope.xAccountId)
    .eq('fetched_at', attemptedAt.toISOString()).eq('identity_state', 'loading').in('author_id', [...authorIds]);
  throwIf(error, 'unsent author identity admission release');
}

export async function selectAuthorRows(
  admin: AdminClient,
  scope: RepliesScope,
  authorIds: readonly string[],
): Promise<Map<string, AuthorRow>> {
  const byId = new Map<string, AuthorRow>();
  const ids = [...new Set(authorIds)];
  if (ids.length === 0) return byId;
  for (const batch of chunk(ids, 200)) {
    const { data, error } = await admin.from('replies_authors').select('author_id,username,name,avatar_url,identity_state,fetched_at,followers_count,verified')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('author_id', batch);
    throwIf(error, 'author select');
    for (const row of (data ?? []) as unknown as AuthorRow[]) byId.set(row.author_id, row);
  }
  return byId;
}

export async function selectSkippedAuthors(admin: AdminClient, scope: RepliesScope): Promise<Set<string>> {
  const authors = new Set<string>();
  for (let offset = 0; ; offset += SELECT_PAGE_SIZE) {
    const { data, error } = await admin.from('replies_author_skips').select('author_id')
      .eq('workspace_id', scope.workspaceId).eq('user_id', scope.userId).eq('x_account_id', scope.xAccountId)
      .order('author_id').range(offset, offset + SELECT_PAGE_SIZE - 1);
    throwIf(error, 'author skips read');
    for (const row of data ?? []) authors.add(row.author_id);
    if ((data ?? []).length < SELECT_PAGE_SIZE) return authors;
  }
}

export async function skipRepliesAuthor(admin: AdminClient, scope: RepliesScope, authorId: string): Promise<number> {
  const { error } = await admin.from('replies_author_skips').upsert({
    workspace_id: scope.workspaceId, user_id: scope.userId, x_account_id: scope.xAccountId, author_id: authorId,
  }, { onConflict: `${SCOPE_CONFLICT},author_id`, ignoreDuplicates: true });
  throwIf(error, 'author skip');
  return (await selectSkippedAuthors(admin, scope)).size;
}

export async function clearRepliesAuthorSkips(admin: AdminClient, scope: RepliesScope): Promise<void> {
  const { error } = await admin.from('replies_author_skips').delete()
    .eq('workspace_id', scope.workspaceId).eq('user_id', scope.userId).eq('x_account_id', scope.xAccountId);
  throwIf(error, 'author skips clear');
}

/** Exclusions use the social-account UUID; the replies cache uses its X identity. */
export async function selectReplyExclusions(admin: AdminClient, scope: RepliesScope, postIds: readonly string[]): Promise<Set<string>> {
  const { data: accounts, error: accountError } = await admin.from('social_accounts').select('id')
    .eq('workspace_id', scope.workspaceId).eq('platform', 'x').is('disconnected_at', null)
    .eq('meta->>xUserId', scope.xAccountId);
  throwIf(accountError, 'exclusion account read');
  if (!accounts?.length || postIds.length === 0) return new Set();
  const { data, error } = await admin.from('reply_dispatch_exclusions').select('target_post_id')
    .eq('workspace_id', scope.workspaceId).in('account_id', accounts.map((row) => row.id))
    .in('target_post_id', [...postIds]);
  throwIf(error, 'exclusions read');
  return new Set((data ?? []).map((row) => row.target_post_id as string));
}

/** Mark identity states (unavailable = X-declared gone) so the UI renders placeholders. */
export async function markAuthorsIdentityState(
  admin: AdminClient,
  scope: RepliesScope,
  authorIds: readonly string[],
  identityState: 'loaded' | 'loading' | 'unavailable',
): Promise<void> {
  const ids = [...new Set(authorIds)];
  if (ids.length === 0) return;
  const now = new Date().toISOString();
  for (const batch of chunk(ids, 200)) {
    const { error } = await admin.from('replies_authors').update({ identity_state: identityState, updated_at: now })
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('author_id', batch);
    throwIf(error, 'author identity state update');
  }
}

// ─── inbox targets ───────────────────────────────────────────────────────────────

export interface InboxTargetUpsert {
  xPostId: string;
  lane: RepliesInboxLane;
  /** null while the root post is not yet resolved; refined later, never regressed. */
  rootId: string | null;
}

export async function upsertInboxTargets(
  admin: AdminClient,
  scope: RepliesScope,
  items: readonly InboxTargetUpsert[],
): Promise<void> {
  if (items.length === 0) return;
  const now = new Date().toISOString();
  const existing = new Map<string, InboxTargetRow>();
  for (const batch of chunk(items.map((item) => item.xPostId), 200)) {
    const { data, error } = await admin.from('replies_inbox_items').select(TARGET_COLUMNS)
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('x_post_id', batch);
    throwIf(error, 'inbox target select');
    for (const row of (data ?? []) as unknown as InboxTargetRow[]) existing.set(row.x_post_id, row);
  }

  const inserts: Array<Record<string, unknown>> = [];
  const updates: Array<{ id: string; lane: RepliesInboxLane; rootId: string | null; changed: boolean }> = [];
  for (const item of items) {
    const prior = existing.get(item.xPostId);
    if (!prior) {
      inserts.push({
        workspace_id: scope.workspaceId,
        user_id: scope.userId,
        x_account_id: scope.xAccountId,
        x_post_id: item.xPostId,
        lane: item.lane,
        root_id: item.rootId,
        last_seen_at: now,
      });
      continue;
    }
    // Refine only: an unresolved root may become resolved; a resolved root never regresses.
    const rootId = prior.root_id ?? item.rootId;
    const lane = item.lane !== 'unresolved' ? item.lane : prior.lane;
    updates.push({
      id: prior.id,
      lane,
      rootId,
      changed: rootId !== prior.root_id || lane !== prior.lane,
    });
  }
  if (inserts.length > 0) {
    const { error } = await admin.from('replies_inbox_items').upsert(inserts, {
      onConflict: INBOX_CONFLICT,
      ignoreDuplicates: true,
    });
    throwIf(error, 'inbox target insert');
  }
   
  // never one per row. Deliberately not an upsert: `lane` is NOT NULL without a default, so an
  // upsert row would have to carry the lane read above and could regress a lane another
  // instance refined meanwhile (or resurrect a deleted row). Touch-only rows keep lane/root.
  const patches = groupByPatch();
  for (const update of updates) {
    patches.add(update.id, update.changed
      ? { lane: update.lane, root_id: update.rootId, last_seen_at: now, updated_at: now }
      : { last_seen_at: now, updated_at: now });
  }
  for (const group of patches.groups()) {
    await updateInboxTargetsById(admin, scope, group.ids, group.patch, 'inbox target update');
  }
}



async function updateInboxTargetsById(
  admin: AdminClient,
  scope: RepliesScope,
  ids: readonly string[],
  patch: Record<string, unknown>,
  label: string,
): Promise<void> {
  for (const batch of chunk(ids, 200)) {
    const { error } = await admin.from('replies_inbox_items').update(patch)
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).in('id', batch);
    throwIf(error, label);
  }
}

/** Rows grouped by an IDENTICAL patch value (key = the patch's JSON), for set-based writes. */
function groupByPatch(): {
  add: (id: string, patch: Record<string, unknown>) => void;
  groups: () => Array<{ patch: Record<string, unknown>; ids: string[] }>;
} {
  const byKey = new Map<string, { patch: Record<string, unknown>; ids: string[] }>();
  return {
    add: (id, patch) => {
      const key = JSON.stringify(patch);
      const group = byKey.get(key) ?? { patch, ids: [] };
      group.ids.push(id);
      byKey.set(key, group);
    },
    groups: () => [...byKey.values()],
  };
}



export async function selectInboxTargets(
  admin: AdminClient,
  scope: RepliesScope,
  lanes: readonly RepliesInboxLane[],
  xPostIds?: readonly string[],
): Promise<InboxTargetRow[]> {
   
  // truncates - ranged pages under a stable order read past it.
  const rows: InboxTargetRow[] = [];
  let columns = TARGET_COLUMNS;
  const idBatches: Array<readonly string[] | null> = xPostIds === undefined ? [null] : chunk([...new Set(xPostIds)], 200);
  for (const ids of idBatches) {
    const query = (selected: string) => {
      const base = admin.from('replies_inbox_items').select(selected)
        .eq('workspace_id', scope.workspaceId)
        .eq('user_id', scope.userId)
        .eq('x_account_id', scope.xAccountId).in('lane', [...lanes]);
      return ids === null ? base : base.in('x_post_id', [...ids]);
    };
    for (let offset = 0; ; offset += SELECT_PAGE_SIZE) {
      let { data, error } = await query(columns)
        .order('x_post_id', { ascending: true })
        .range(offset, offset + SELECT_PAGE_SIZE - 1);
      if (error && columns !== TARGET_COLUMNS_LEGACY && isMissingDismissalColumn(error)) {
        // Review F8: degrade once to the legacy column list - dismissal reads as absent.
        columns = TARGET_COLUMNS_LEGACY;
        ({ data, error } = await query(columns)
          .order('x_post_id', { ascending: true })
          .range(offset, offset + SELECT_PAGE_SIZE - 1));
      }
      throwIf(error, 'inbox target list');
      const page = ((data ?? []) as unknown as Array<InboxTargetRow & { manually_dismissed_at?: string | null }>)
        .map((row) => ({ ...row, manually_dismissed_at: row.manually_dismissed_at ?? null }));
      rows.push(...page);
      if (page.length < SELECT_PAGE_SIZE) break;
    }
  }
  return rows.sort((a, b) => a.x_post_id.localeCompare(b.x_post_id));
}



export async function setTargetDismissal(
  admin: AdminClient,
  scope: RepliesScope,
  xPostId: string,
  dismissed: boolean,
): Promise<TargetDismissalOutcome> {
  const now = new Date().toISOString();
  const { error } = await admin.from('replies_inbox_items').update({
    manually_dismissed_at: dismissed ? now : null,
    updated_at: now,
  })
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .eq('x_post_id', xPostId);
  // Review F8/F15: a read may degrade to absent, but a WRITE must never report a success that
  // did not happen - surface the degraded window to the caller as 'unavailable'.
  if (error && isMissingDismissalColumn(error)) return 'unavailable';
  throwIf(error, 'inbox target dismissal');
  return 'written';
}

// ─── outgoing response evidence ──────────────────────────────────────────────────

export async function recordResponseEvidence(
  admin: AdminClient,
  scope: RepliesScope,
  pairs: ReadonlyArray<{ targetPostId: string; ourPostId: string }>,
  observedAt: string,
): Promise<void> {
  if (pairs.length === 0) return;
  const rows = pairs.map((pair) => ({
    workspace_id: scope.workspaceId,
    user_id: scope.userId,
    x_account_id: scope.xAccountId,
    target_post_id: pair.targetPostId,
    our_post_id: pair.ourPostId,
    state: 'confirmed' as const,
    observed_at: observedAt,
    updated_at: observedAt,
  }));
  const { error } = await admin
    .from('replies_response_evidence')
    .upsert(rows, { onConflict: `${SCOPE_CONFLICT},target_post_id,our_post_id` });
  throwIf(error, 'evidence upsert');
}

export async function selectResponseEvidence(
  admin: AdminClient,
  scope: RepliesScope,
): Promise<EvidenceRow[]> {
   
  const rows: EvidenceRow[] = [];
  for (let offset = 0; ; offset += SELECT_PAGE_SIZE) {
    const { data, error } = await admin.from('replies_response_evidence').select('target_post_id,our_post_id,state,observed_at')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
      .order('target_post_id', { ascending: true })
      .order('our_post_id', { ascending: true })
      .range(offset, offset + SELECT_PAGE_SIZE - 1);
    throwIf(error, 'evidence select');
    const page = (data ?? []) as unknown as EvidenceRow[];
    rows.push(...page);
    if (page.length < SELECT_PAGE_SIZE) break;
  }
   
  // publish itself is the answer; an evidence row for the same pair wins and is not duplicated.
  const seen = new Set(rows.map((row) => `${row.target_post_id}\u0000${row.our_post_id}`));
  for (const row of await selectPublishedReplyAnswers(admin, scope)) {
    if (!seen.has(`${row.target_post_id}\u0000${row.our_post_id}`)) rows.push(row);
  }
  return rows;
}

/** Published native replies to a target, as confirmed answers (our id = the provider id of our reply). */
async function selectPublishedReplyAnswers(admin: AdminClient, scope: RepliesScope): Promise<EvidenceRow[]> {
  const { data: accounts, error: accountError } = await admin.from('social_accounts').select('id')
    .eq('workspace_id', scope.workspaceId).eq('platform', 'x').is('disconnected_at', null)
    .eq('meta->>xUserId', scope.xAccountId);
  throwIf(accountError, 'published reply account read');
  if (!accounts?.length) return [];
  const accountIds = accounts.map((row) => row.id as string);
  type PublishedRow = { remote_post_id: string; updated_at: string; payload: { publicationIntent?: { targetKind?: unknown; targetPostId?: unknown } } | null };
  const rows: EvidenceRow[] = [];
  for (let offset = 0; ; offset += SELECT_PAGE_SIZE) {
    const { data, error } = await admin.from('post_targets').select('id,remote_post_id,updated_at,payload')
      .in('account_id', accountIds)
      .eq('status', 'published')
      .eq('payload->publicationIntent->>kind', 'reply')
      .not('remote_post_id', 'is', null)
      .order('id', { ascending: true })
      .range(offset, offset + SELECT_PAGE_SIZE - 1);
    throwIf(error, 'published reply select');
    const page = (data ?? []) as unknown as PublishedRow[];
    for (const row of page) {
      const intent = row.payload?.publicationIntent;
      // An own-post reply answers no inbox target; its targetPostId names our own post.
      if (intent?.targetKind === 'own_post' || typeof intent?.targetPostId !== 'string') continue;
      rows.push({ target_post_id: intent.targetPostId, our_post_id: row.remote_post_id, state: 'confirmed', observed_at: row.updated_at });
    }
    if (page.length < SELECT_PAGE_SIZE) break;
  }
  return rows;
}



export async function reconcileInboxObservations(
  admin: AdminClient,
  scope: RepliesScope,
): Promise<void> {
  const targets = await selectInboxTargets(admin, scope, ['mine', 'other', 'unresolved']);
  if (targets.length === 0) return;
  const evidence = await selectResponseEvidence(admin, scope);
  const confirmedByTarget = new Map<string, EvidenceRow>();
  const deletedTargets = new Set<string>();
  for (const row of evidence) {
    if (row.state === 'confirmed') confirmedByTarget.set(row.target_post_id, row);
    else deletedTargets.add(row.target_post_id);
  }
  const outgoing = await readLaneCertification(admin, scope, 'outgoing');
  const postRows = await selectPostRows(admin, scope, targets.map((target) => target.x_post_id));
  const now = new Date().toISOString();
  const patches = groupByPatch();

  for (const target of targets) {
    const confirmed = confirmedByTarget.get(target.x_post_id) ?? null;
    let observation: 'answered' | 'no_reply_found' | 'unknown';
    let answeredBy: string | null = null;
    let qualified: boolean;
    if (confirmed) {
      observation = 'answered';
      answeredBy = confirmed.our_post_id;
      qualified = false;
    } else {
      const createdAt = postRows.get(target.x_post_id)?.created_at_x ?? null;
      const hole = createdAt === null ? null : holeAt(outgoing.holes, createdAt);
      const covered = hole === null
        && outgoing.coverage !== null
        && (outgoing.complete
          || (createdAt !== null && withinCoveredRange(outgoing.coverage, createdAt)));
      observation = covered ? 'no_reply_found' : 'unknown';
      qualified = !covered;
      // A previously confirmed answer that was deleted stays uncertainty, never silent answered.
      if (deletedTargets.has(target.x_post_id) && observation === 'no_reply_found') {
        observation = 'unknown';
        qualified = true;
      }
    }
    if (
      target.response_observation !== observation
      || target.answered_by_post_id !== answeredBy
      || target.observation_qualified !== qualified
    ) {
      patches.add(target.id, {
        response_observation: observation,
        answered_by_post_id: answeredBy,
        observation_qualified: qualified,
        updated_at: now,
      });
    }
  }
   
  for (const group of patches.groups()) {
    await updateInboxTargetsById(admin, scope, group.ids, group.patch, 'observation update');
  }
}



export async function reconcileInboxEligibility(
  admin: AdminClient,
  scope: RepliesScope,
  scopeTo?: { postIds: readonly string[] },
): Promise<void> {
  if (scopeTo !== undefined && scopeTo.postIds.length === 0) return;
  const targets = await selectInboxTargets(admin, scope, ['mine', 'other', 'unresolved'], scopeTo?.postIds);
  if (targets.length === 0) return;
  const evidence = await selectResponseEvidence(admin, scope);
  const confirmedTargets = new Set(
    evidence.filter((row) => row.state === 'confirmed').map((row) => row.target_post_id),
  );
  const postRows = await selectPostRows(admin, scope, targets.map((target) => target.x_post_id));
   
  // 'quoted') against stored rows in ONE extra batched select - the quoted post is ours only
  // when THIS account's scope stores it authored by the connected account. A quoted post not
  // stored here is unknown evidence, never a guess (under-claiming stays correct).
  const quotedIds = new Set<string>();
  for (const post of postRows.values()) {
    for (const reference of post.referenced_posts ?? []) {
      if (reference?.type === 'quoted' && typeof reference.id === 'string' && reference.id.length > 0) {
        quotedIds.add(reference.id);
      }
    }
  }
  const quotedRows = quotedIds.size > 0
    ? await selectPostRows(admin, scope, [...quotedIds])
    : new Map<string, PostRow>();
  const now = new Date().toISOString();
  const patches = groupByPatch();
  for (const target of targets) {
    const post = postRows.get(target.x_post_id);
    if (!post) continue;
    const quotedReference = (post.referenced_posts ?? []).find(
      (reference) => reference?.type === 'quoted' && typeof reference.id === 'string',
    );
    const quotedPostAuthorId = quotedReference
      ? quotedRows.get(quotedReference.id)?.author_id ?? null
      : null;
    const eligibility = classifySendEligibility(
      {
        availability: post.availability,
        replySettings: post.reply_settings,
        mentionUserIds: post.mention_user_ids ?? [],
        quotedPostAuthorId,
      },
      { connectedXUserId: scope.xAccountId },
      confirmedTargets.has(target.x_post_id),
    );
    if (eligibility !== target.eligibility) patches.add(target.id, { eligibility, updated_at: now });
  }
   
  for (const group of patches.groups()) {
    await updateInboxTargetsById(admin, scope, group.ids, group.patch, 'inbox target eligibility update');
  }
}

// ─── checkpoints ─────────────────────────────────────────────────────────────────

export interface CheckpointKey {
  lane: RepliesLane;
  queryHash: string;
}

export async function readCheckpoint(
  admin: AdminClient,
  scope: RepliesScope,
  key: CheckpointKey,
): Promise<CheckpointRow | null> {
  const { data, error } = await admin.from('replies_sync_checkpoints').select('lane,query_hash,window_start,window_end,root_id,pending_token,pending_max_id,committed_since_id,committed_until,status,pause_reason')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
    .eq('lane', key.lane)
    .eq('query_hash', key.queryHash)
    .maybeSingle();
  throwIf(error, 'checkpoint read');
  return (data as unknown as CheckpointRow) ?? null;
}

export async function saveCheckpoint(
  admin: AdminClient,
  scope: RepliesScope,
  key: CheckpointKey,
  window: { start: string; end: string },
  patch: Partial<Pick<CheckpointRow, 'root_id' | 'pending_token' | 'pending_max_id' | 'committed_since_id' | 'committed_until' | 'status' | 'pause_reason'>>,
): Promise<void> {
  // Postgres validates NOT NULL on the proposed INSERT tuple BEFORE the arbiter check, so a
  // status-only upsert would fail even when it conflicts: the frozen window bounds ride in
  // EVERY checkpoint write.
  const { error } = await admin
    .from('replies_sync_checkpoints')
    .upsert({
      workspace_id: scope.workspaceId,
      user_id: scope.userId,
      x_account_id: scope.xAccountId,
      lane: key.lane,
      query_hash: key.queryHash,
      window_start: window.start,
      window_end: window.end,
      ...patch,
      updated_at: new Date().toISOString(),
    }, { onConflict: `${SCOPE_CONFLICT},lane,query_hash` });
  throwIf(error, 'checkpoint save');
}



export async function selectResumableCheckpoints(
  admin: AdminClient,
  scope: RepliesScope,
): Promise<CheckpointRow[]> {
  const { data, error } = await admin.from('replies_sync_checkpoints').select('lane,query_hash,window_start,window_end,root_id,pending_token,pending_max_id,committed_since_id,committed_until,status,pause_reason')
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .in('status', ['active', 'paused'])
    .order('updated_at', { ascending: true });
  throwIf(error, 'resumable checkpoints read');
  return (data ?? []) as unknown as CheckpointRow[];
}



export async function selectLatestProviderCheckpoint(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
): Promise<CheckpointRow | null> {
  const { data, error } = await admin.from('replies_sync_checkpoints').select('lane,query_hash,window_start,window_end,root_id,pending_token,pending_max_id,committed_since_id,committed_until,status,pause_reason')
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .eq('lane', lane)
    .eq('root_id', '')
    .eq('status', 'exhausted')
    .like('query_hash', 'provider:%')
    .order('updated_at', { ascending: false })
    .limit(1);
  throwIf(error, 'latest provider checkpoint read');
  return ((data ?? []) as unknown as CheckpointRow[])[0] ?? null;
}



export async function selectLatestProviderWalkCheckpoint(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
): Promise<CheckpointRow | null> {
  const { data, error } = await admin.from('replies_sync_checkpoints').select('lane,query_hash,window_start,window_end,root_id,pending_token,pending_max_id,committed_since_id,committed_until,status,pause_reason')
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .eq('lane', lane)
    .eq('root_id', '')
    .like('query_hash', 'provider:%')
    .order('updated_at', { ascending: false })
    .limit(1);
  throwIf(error, 'latest provider walk checkpoint read');
  return ((data ?? []) as unknown as CheckpointRow[])[0] ?? null;
}



export async function selectLiveProviderPauseCheckpoint(
  admin: AdminClient,
  scope: RepliesScope,
): Promise<CheckpointRow | null> {
  const { data, error } = await admin.from('replies_sync_checkpoints').select('lane,query_hash,window_start,window_end,root_id,pending_token,pending_max_id,committed_since_id,committed_until,status,pause_reason')
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .like('query_hash', 'provider:%')
    .or('status.eq.paused,pause_reason.not.is.null')
    .order('updated_at', { ascending: false })
    .limit(1);
  throwIf(error, 'live provider pause checkpoint read');
  return ((data ?? []) as unknown as CheckpointRow[])[0] ?? null;
}



export async function selectExhaustedProviderCheckpoints(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
): Promise<CheckpointRow[]> {
  const { data, error } = await admin.from('replies_sync_checkpoints').select('lane,query_hash,window_start,window_end,root_id,pending_token,pending_max_id,committed_since_id,committed_until,status,pause_reason')
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .eq('lane', lane)
    .eq('root_id', '')
    .eq('status', 'exhausted')
    .like('query_hash', 'provider:%')
    .order('updated_at', { ascending: false });
  throwIf(error, 'exhausted provider checkpoints read');
  return (data ?? []) as unknown as CheckpointRow[];
}

/** The most recent account-wide checkpoint for a lane (root_id='' rows only). */
export async function selectLatestCheckpoint(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
): Promise<CheckpointRow | null> {
  const { data, error } = await admin.from('replies_sync_checkpoints').select('lane,query_hash,window_start,window_end,root_id,pending_token,pending_max_id,committed_since_id,committed_until,status,pause_reason')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
    .eq('lane', lane)
    .eq('root_id', '')
    .order('updated_at', { ascending: false })
    .limit(1);
  throwIf(error, 'latest checkpoint read');
  return ((data ?? []) as unknown as CheckpointRow[])[0] ?? null;
}

// ─── coverage ────────────────────────────────────────────────────────────────────

export async function readCoverage(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
): Promise<CoverageRow | null> {
  const { data, error } = await admin.from('replies_coverage').select('lane,covered_from,covered_to,complete,last_successful_sync_at')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
    .eq('lane', lane)
    .maybeSingle();
  throwIf(error, 'coverage read');
  return (data as unknown as CoverageRow) ?? null;
}

export async function saveCoverage(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
  patch: Partial<Pick<CoverageRow, 'covered_from' | 'covered_to' | 'complete' | 'last_successful_sync_at'>>,
): Promise<void> {
  const { error } = await admin
    .from('replies_coverage')
    .upsert({
      workspace_id: scope.workspaceId,
      user_id: scope.userId,
      x_account_id: scope.xAccountId,
      lane,
      ...patch,
      updated_at: new Date().toISOString(),
    }, { onConflict: `${SCOPE_CONFLICT},lane` });
  throwIf(error, 'coverage save');
}



export async function addCoverageGaps(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
  gaps: ReadonlyArray<CoverageGapInsert>,
): Promise<void> {
  if (gaps.length === 0) return;
  const rows = gaps.map((gap) => ({
    workspace_id: scope.workspaceId,
    user_id: scope.userId,
    x_account_id: scope.xAccountId,
    lane,
    gap_from: gap.gap_from,
    gap_to: gap.gap_to,
    reason: gap.reason,
    run_id: gap.run_id,
    run_trigger: gap.run_trigger,
  }));
  const { error } = await admin
    .from('replies_coverage_gaps')
    .upsert(rows, {
      onConflict: `${SCOPE_CONFLICT},lane,gap_from,gap_to,reason`,
      ignoreDuplicates: true,
    });
  throwIf(error, 'coverage gap insert');
}



export async function subtractCoverageInterval(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
  from: string,
  to: string,
): Promise<void> {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) return;
  const { data, error } = await admin.from('replies_coverage_gaps').select('id,gap_from,gap_to,reason,run_id,run_trigger')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
      // LANE SCOPED: an incoming exhaust-commit must never delete or relabel another
       
      .eq('lane', lane)
    .lt('gap_from', to)
    .gt('gap_to', from);
  throwIf(error, 'gap select');
  for (const gap of (data ?? []) as unknown as Array<{
    id: string;
    gap_from: string;
    gap_to: string;
    reason: CoverageGapRow['reason'];
    run_id: string | null;
    run_trigger: string | null;
  }>) {
    const gapFromMs = Date.parse(gap.gap_from);
    const gapToMs = Date.parse(gap.gap_to);
    const remaining: Array<{ from: string; to: string }> = [];
    // Strictly positive segments only - a degenerate one is not a hole, and the CHECK
    // would reject the row and take the whole run down with it.
    if (gapFromMs < fromMs) remaining.push({ from: gap.gap_from, to: from });
    if (toMs < gapToMs) remaining.push({ from: to, to: gap.gap_to });
    if (remaining.length > 0) {
       
      // narrowed - it keeps the discovering run's id AND its trigger. A legacy row predating
      // the columns carries neither; re-stamping it with the subtracting run would invent a
      // provenance that never existed.
      await addCoverageGaps(admin, scope, lane, remaining.map((segment) => ({
        gap_from: segment.from,
        gap_to: segment.to,
        reason: gap.reason,
        run_id: gap.run_id,
        run_trigger: gap.run_trigger,
      })));
    }
    const remove = await admin.from('replies_coverage_gaps').delete()
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).eq('id', gap.id);
    throwIf(remove.error, 'gap delete');
  }
}

export async function selectCoverageGaps(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
): Promise<CoverageGapRow[]> {
  const { data, error } = await admin.from('replies_coverage_gaps').select('gap_from,gap_to,reason')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
      // LANE SCOPED: coverage reports THIS lane's holes only.
      .eq('lane', lane)
      .order('gap_from', { ascending: true });
  throwIf(error, 'gap list');
  return (data ?? []) as unknown as CoverageGapRow[];
}



export interface LaneCertification {
  coverage: CoverageRow | null;
  /** Every retained gap of the lane, ascending - the "not loaded" segments a UI reports. */
  gaps: CoverageGapRow[];
  /** The subset a walk could still close (reason !== 'expired_horizon'). */
  holes: CoverageGapRow[];
   
  complete: boolean;
}

export async function readLaneCertification(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
): Promise<LaneCertification> {
  const [coverage, gaps] = await Promise.all([
    readCoverage(admin, scope, lane),
    selectCoverageGaps(admin, scope, lane),
  ]);
  const holes = gaps.filter((gap) => gap.reason !== 'expired_horizon');
  const complete = coverage?.complete === true
    && !holes.some((hole) => intersectsCoveredRange(coverage, hole));
  return { coverage, gaps, holes, complete };
}

/**
 * The hole containing `instant`, or null. HALF-OPEN `[gap_from, gap_to)`, the convention
 * `subtractCoverageInterval` already enforces with its strict overlap test: subtracting a
 * proven interval `[from, to]` leaves the remainders `[gap_from, from)` and `[to, gap_to)`,
 * so half-open membership makes hole and covered interval partition the timeline exactly -
 * an inclusive upper bound would double-count `gap_to` as both read and unread.
 * Compared as INSTANTS, never lexically - stored rows round-trip PostgREST tz notation
 * (`+00:00`) while freshly rendered bounds are `Z`.
 */
export function holeAt(holes: readonly CoverageGapRow[], instant: string): CoverageGapRow | null {
  const at = Date.parse(instant);
  if (!Number.isFinite(at)) return null;
  return holes.find((hole) => Date.parse(hole.gap_from) <= at && at < Date.parse(hole.gap_to)) ?? null;
}

/**
 * Is `instant` inside the lane's certified range? CLOSED `[covered_from, covered_to]` - the
 * shipped certification contract, deliberately NOT half-open like `holeAt`: a covered range
 * claims the instant it read up to, while a hole yields its upper edge to whatever covered
 * it. Nothing depends on the asymmetry (a hole always outranks the range), so narrowing the
 * shipped range here would be an unrequested behavior change.
 */
export function withinCoveredRange(coverage: CoverageRow, instant: string): boolean {
  const from = coverage.covered_from === null ? null : Date.parse(coverage.covered_from);
  const to = coverage.covered_to === null ? null : Date.parse(coverage.covered_to);
  const at = Date.parse(instant);
  if (from === null || to === null || !Number.isFinite(at)) return false;
  return from <= at && at <= to;
}

/** Does the hole overlap the claimed range? Touching endpoints do not overlap. */
function intersectsCoveredRange(coverage: CoverageRow, hole: CoverageGapRow): boolean {
  const from = coverage.covered_from === null ? null : Date.parse(coverage.covered_from);
  const to = coverage.covered_to === null ? null : Date.parse(coverage.covered_to);
  if (from === null || to === null) return false;
  return Date.parse(hole.gap_from) < to && Date.parse(hole.gap_to) > from;
}

// ─── sync jobs + state ───────────────────────────────────────────────────────────

export type JobClaim =
  | { kind: 'claimed'; job: SyncJobRow }
  | { kind: 'running'; job: SyncJobRow };

export interface ClaimJobOptions {
  leaseMs: number;
  /** A running job whose lease lapsed longer than this is takeable (crashed runner). */
  staleMs: number;
  now: Date;
}



export async function claimSyncJob(
  admin: AdminClient,
  scope: RepliesScope,
  lane: RepliesLane,
  options: ClaimJobOptions,
): Promise<JobClaim> {
  const nowMs = options.now.getTime();
  const nowIso = options.now.toISOString();
  const leaseUntil = new Date(nowMs + options.leaseMs).toISOString();

  const readRunning = () => admin.from('replies_sync_jobs').select(JOB_COLUMNS)
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
      .eq('status', 'running')
      .eq('lane', lane)
      .order('started_at', { ascending: false })
      .limit(1);

  const existing = await readRunning();
  throwIf(existing.error, 'job read');
  const current = ((existing.data ?? []) as unknown as SyncJobRow[])[0];
  if (current) {
    const lapsedMs = nowMs - Date.parse(current.lease_until);
    if (lapsedMs < options.staleMs) {
      // Lease held (or within the post-lapse grace): join the live runner.
      return { kind: 'running', job: current };
    }
     
    // row - re-stamping kept started_at frozen forever, so the API replayed a fifteen-hour
    // old "running" job and the inbox never left the skeleton. The conditional update is
    // the atomic reclaim: whoever flips the stale row to failed owns the lane; the winner
    // falls through to the fresh insert below (new row, NEW started_at).
    const reclaimed = await admin.from('replies_sync_jobs').update({
        status: 'failed',
        finished_at: nowIso,
        updated_at: nowIso,
        last_error: `lease_expired: ${Math.round(lapsedMs / 1000)}s past lease, runner gone`,
      })
        .eq('workspace_id', scope.workspaceId)
        .eq('user_id', scope.userId)
        .eq('x_account_id', scope.xAccountId)
      .eq('id', current.id)
      .eq('status', 'running')
      .eq('lane', lane)
      .select('id');
    if (reclaimed.error) throwIf(reclaimed.error, 'job reclaim');
    if ((reclaimed.data?.length ?? 0) > 0) {
      logWarn('replies', 'lease_reclaimed', { lane, lapsedS: Math.round(lapsedMs / 1000) });
    } else {
      // Lost the reclaim: the old owner renewed (or a peer finished the row) between our
      // read and write. A still-running row has a live lease again -> join it; a freed
      // lane falls through to the fresh insert.
      const reread = await readRunning();
      throwIf(reread.error, 'job reclaim read');
      const still = ((reread.data ?? []) as unknown as SyncJobRow[])[0];
      if (still) return { kind: 'running', job: still };
    }
  }

  // No running row: insert ours. The PARTIAL unique index (status='running') cannot be an
  // ON CONFLICT arbiter (Postgres requires the full index predicate), so a concurrent
  // claimant surfaces as 23505 -> read back the winner and join it.
  const inserted = await admin
    .from('replies_sync_jobs')
    .insert({
      workspace_id: scope.workspaceId,
      user_id: scope.userId,
      x_account_id: scope.xAccountId,
      lane,
      status: 'running',
      lease_until: leaseUntil,
      started_at: nowIso,
    })
    .select(JOB_COLUMNS);
  if (!inserted.error && (inserted.data?.length ?? 0) > 0) {
    return { kind: 'claimed', job: (inserted.data as unknown as SyncJobRow[])[0]! };
  }
  if (inserted.error && inserted.error.code !== '23505'
    && !inserted.error.message.includes('duplicate key')) {
    throwIf(inserted.error, 'job insert');
  }
  // Lost the insert race: read back the winner. Its lease is necessarily live -> join.
  const winner = await readRunning();
  throwIf(winner.error, 'job adopt read');
  const job = ((winner.data ?? []) as unknown as SyncJobRow[])[0];
  if (!job) throw new Error('replies store job claim failed: no running job row');
  return { kind: 'running', job };
}



export async function selectActiveJob(
  admin: AdminClient,
  scope: RepliesScope,
): Promise<SyncJobRow | null> {
  const { data, error } = await admin.from('replies_sync_jobs').select(JOB_COLUMNS)
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId)
    .eq('status', 'running')
    .order('started_at', { ascending: false })
    .limit(1);
  throwIf(error, 'active job read');
  return ((data ?? []) as unknown as SyncJobRow[])[0] ?? null;
}

export async function selectLatestJob(
  admin: AdminClient,
  scope: RepliesScope,
  lane?: RepliesLane,
): Promise<SyncJobRow | null> {
  const query = admin.from('replies_sync_jobs').select(JOB_COLUMNS)
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId);
  const scoped = lane ? query.eq('lane', lane) : query;
  const { data, error } = await scoped.order('started_at', { ascending: false }).limit(1);
  throwIf(error, 'latest job read');
  return ((data ?? []) as unknown as SyncJobRow[])[0] ?? null;
}

export interface SyncStateRow {
  last_sync_started_at: string | null;
  cooldown_until: string | null;
  last_error: string | null;
}

export async function readSyncState(
  admin: AdminClient,
  scope: RepliesScope,
): Promise<SyncStateRow | null> {
  const { data, error } = await admin.from('replies_sync_state').select('last_sync_started_at,cooldown_until,last_error')
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xAccountId).maybeSingle();
  throwIf(error, 'sync state read');
  return (data as unknown as SyncStateRow) ?? null;
}



export async function markSyncError(
  admin: AdminClient,
  scope: RepliesScope,
  lastError: string,
): Promise<void> {
  const { error } = await admin
    .from('replies_sync_state')
    .upsert({
      workspace_id: scope.workspaceId,
      user_id: scope.userId,
      x_account_id: scope.xAccountId,
      last_error: lastError.slice(0, 200),
      updated_at: new Date().toISOString(),
    }, { onConflict: SCOPE_CONFLICT });
  throwIf(error, 'sync error write');
}





 



export interface ProviderRunGateRow {
  last_manual_at: string | null;
  last_run_status: 'completed' | 'paused' | 'failed' | null;
  last_run_error: string | null;
   
  auto_run_claimed_until: string | null;
}

export async function selectProviderRunGate(
  admin: AdminClient,
  scope: RepliesScope,
): Promise<ProviderRunGateRow | null> {
  const { data, error } = await admin.from('replies_provider_run_gate')
    .select('last_manual_at,last_run_status,last_run_error,auto_run_claimed_until')
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .maybeSingle();
  throwIf(error, 'provider run gate read');
  return (data as unknown as ProviderRunGateRow) ?? null;
}

export type ProviderRunGatePatch = Partial<{
  last_manual_at: string | null;
  last_run_status: 'completed' | 'paused' | 'failed';
  last_run_error: string | null;
}>;

/**
 * Partial write by design: PostgREST upsert updates ONLY the listed columns, so a
 * single-field write (e.g. the manual anchor at claim time) never clobbers the last-run state
 * written by a concurrent settle.
 */
export async function saveProviderRunGate(
  admin: AdminClient,
  scope: RepliesScope,
  patch: ProviderRunGatePatch,
): Promise<void> {
  const { error } = await admin
    .from('replies_provider_run_gate')
    .upsert({
      workspace_id: scope.workspaceId,
      user_id: scope.userId,
      x_account_id: scope.xAccountId,
      updated_at: new Date().toISOString(),
      ...(patch.last_manual_at !== undefined ? { last_manual_at: patch.last_manual_at } : {}),
      ...(patch.last_run_status !== undefined ? { last_run_status: patch.last_run_status } : {}),
      // Same truncation contract as markSyncError: the gate repeats this text to the UI.
      ...(patch.last_run_error !== undefined ? { last_run_error: patch.last_run_error?.slice(0, 200) ?? null } : {}),
    }, { onConflict: SCOPE_CONFLICT });
  throwIf(error, 'provider run gate write');
}



export async function claimProviderManualRun(
  admin: AdminClient,
  scope: RepliesScope,
  now: Date,
  intervalMs: number,
): Promise<boolean> {
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - intervalMs).toISOString();
  const { count: updated, error: updateError } = await admin.from('replies_provider_run_gate')
    .update({ last_manual_at: nowIso, updated_at: nowIso }, { count: 'exact' })
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .or(`last_manual_at.is.null,last_manual_at.lte.${cutoff}`);
  throwIf(updateError, 'provider manual run claim');
  if ((updated ?? 0) > 0) return true;
  const { count: inserted, error: insertError } = await admin
    .from('replies_provider_run_gate')
    .upsert({
      workspace_id: scope.workspaceId,
      user_id: scope.userId,
      x_account_id: scope.xAccountId,
      last_manual_at: nowIso,
      last_run_status: null,
      last_run_error: null,
      updated_at: nowIso,
    }, { onConflict: SCOPE_CONFLICT, ignoreDuplicates: true, count: 'exact' });
  throwIf(insertError, 'provider manual run claim insert');
  return (inserted ?? 0) > 0;
}



export async function claimProviderAutoRun(
  admin: AdminClient,
  scope: RepliesScope,
  now: Date,
  leaseMs: number,
): Promise<string | null> {
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + leaseMs).toISOString();
  const { count: updated, error: updateError } = await admin.from('replies_provider_run_gate')
    .update({ auto_run_claimed_until: until, updated_at: nowIso }, { count: 'exact' })
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .or(`auto_run_claimed_until.is.null,auto_run_claimed_until.lte.${nowIso}`);
  throwIf(updateError, 'provider auto run claim');
  if ((updated ?? 0) > 0) return until;
  const { count: inserted, error: insertError } = await admin
    .from('replies_provider_run_gate')
    .upsert({
      workspace_id: scope.workspaceId,
      user_id: scope.userId,
      x_account_id: scope.xAccountId,
      last_manual_at: null,
      last_run_status: null,
      last_run_error: null,
      auto_run_claimed_until: until,
      updated_at: nowIso,
    }, { onConflict: SCOPE_CONFLICT, ignoreDuplicates: true, count: 'exact' });
  throwIf(insertError, 'provider auto run claim insert');
  return (inserted ?? 0) > 0 ? until : null;
}

/**
 * Clear the auto-run lease THIS run holds (`until` = the value its claim wrote). A lease that
 * expired and was re-claimed by another instance carries a different value and is untouched.
 */
export async function releaseProviderAutoRun(
  admin: AdminClient,
  scope: RepliesScope,
  until: string,
): Promise<void> {
  const { error } = await admin.from('replies_provider_run_gate')
    .update({ auto_run_claimed_until: null, updated_at: new Date().toISOString() })
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .eq('auto_run_claimed_until', until);
  throwIf(error, 'provider auto run release');
}

// ─── budget reservation ledger ───────────────────────────────────────────────────




