


import 'server-only';

import { createHash } from 'node:crypto';

import { after } from 'next/server';
import { z } from 'zod';

import { createAdminSupabase } from '@/lib/services/supabase';

import { readCoverage, startInitialLoad } from './collector';
import { rpc, XAnalyticsStorageError } from './db';
import type { AnalyticsHistory, InitialLoadEvidence, LoadedOwnMetricsSnapshot, OwnPost, OwnPostKind, OwnPostsCoverage, OwnProfile, XAnalyticsScope } from './types';
import { logWarn } from '@/lib/log';
import { afterTask } from '@/lib/telemetry/after-task';
import { parseFollowerAvatars, type FollowerAvatar } from './follower-avatars';

const KINDS: Record<OwnPostKind, true> = { original: true, reply: true, quote: true };
const usageIdSchema = z.string().uuid();

export class InvalidOwnPostsQuery extends Error {}

type ListedPost = Omit<OwnPost, 'hasMedia'>;

function encodeCursor(post: ListedPost): string {
  return Buffer.from(JSON.stringify([post.createdAt, post.postId])).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: string; postId: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string'
      && !Number.isNaN(Date.parse(value[0])) && /^[0-9]+$/.test(value[1])) {
      return { createdAt: value[0], postId: value[1] };
    }
  } catch {
    // fall through to the typed refusal below
  }
  throw new InvalidOwnPostsQuery('invalid cursor');
}

function instantOrNull(value: string | undefined, name: string): string | null {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new InvalidOwnPostsQuery(`invalid ${name}`);
  return new Date(ms).toISOString();
}

/**
 * DB-only page in the stable order (created_at desc, post_id desc). Rows of the first persisted
 * page are readable while coverage is still 'collecting'. Each listOwnPosts call (each cursor
 * page) returns its posts and coverage.corpusVersion from one database snapshot, so the reported
 * corpusVersion is the version of exactly those rows and never newer; a consumer reading several
 * pages must treat a different corpusVersion between pages as a changed corpus and restart from
 * the first page.
 */
export async function listOwnPosts(input: XAnalyticsScope & {
  kinds?: OwnPostKind[];
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
}): Promise<{ posts: OwnPost[]; nextCursor: string | null; coverage: OwnPostsCoverage }> {
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new InvalidOwnPostsQuery('invalid limit');
  if (input.kinds && (input.kinds.length === 0 || input.kinds.some((kind) => !KINDS[kind]))) throw new InvalidOwnPostsQuery('invalid kinds');
  const keyset = input.cursor ? decodeCursor(input.cursor) : null;
  const result = await rpc<{ posts: ListedPost[]; coverage: OwnPostsCoverage }>(createAdminSupabase(), 'x_analytics_list_posts', {
    p_workspace: input.workspaceId,
    p_x: input.xUserId,
    p_kinds: input.kinds ?? null,
    p_since: instantOrNull(input.since, 'since'),
    p_until: instantOrNull(input.until, 'until'),
    p_limit: limit + 1,
    p_after_created: keyset?.createdAt ?? null,
    p_after_post: keyset?.postId ?? null,
  });
  const rows = result.posts;
  const page = rows.slice(0, limit);
  return {
    posts: page.map((post) => ({ ...post, hasMedia: post.mediaCount > 0 })),
    nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!) : null,
    coverage: { ...result.coverage, storedCount: Number(result.coverage.storedCount), corpusVersion: Number(result.coverage.corpusVersion) },
  };
}

/** DB-only primary-key selection, scoped exactly like listOwnPosts; no collection or hydration. */
export async function getOwnPostsByIds(input: XAnalyticsScope & {
  postIds: string[];
  kinds?: OwnPostKind[];
}): Promise<OwnPost[]> {
  if (input.postIds.length < 1 || input.postIds.length > 100 || input.postIds.some((id) => !/^\d{1,20}$/.test(id))) {
    throw new InvalidOwnPostsQuery('invalid post ids');
  }
  if (input.kinds && (input.kinds.length === 0 || input.kinds.some((kind) => !KINDS[kind]))) throw new InvalidOwnPostsQuery('invalid kinds');
  let query = createAdminSupabase().from('x_own_posts').select(`
    postId:post_id,kind,createdAt:created_at,text,textComplete:text_complete,
    quotedPostId:quoted_post_id,quotedAuthorId:quoted_author_id,inReplyToId:in_reply_to_id,
    inReplyToUserId:in_reply_to_user_id,conversationId:conversation_id,mediaCount:media_count,
    urlEntityCount:url_entity_count,source,firstSeenAt:first_seen_at,fetchedAt:fetched_at,collectorVersion:collector_version,
    snapshots:x_post_metric_snapshots(views,likes,replies,reposts,quotes,bookmarks,observedAt:observed_at)
  `).eq('workspace_id', input.workspaceId).eq('x_user_id', input.xUserId).in('post_id', [...new Set(input.postIds)])
    .order('observed_at', { referencedTable: 'snapshots', ascending: false })
    .order('run_id', { referencedTable: 'snapshots', ascending: true })
    .limit(1, { referencedTable: 'snapshots' });
  if (input.kinds) query = query.in('kind', input.kinds);
  const { data, error } = await query;
  if (error) throw new Error(`x_own_posts read failed: ${error.message}`);
  return (data ?? []).map(({ snapshots, ...post }) => ({
    ...post,
    hasMedia: post.mediaCount > 0,
    latest: snapshots[0] ?? null,
  })) as OwnPost[];
}

/** DB-only status read, no paid work. */
export async function getOwnPostsCoverage(input: XAnalyticsScope): Promise<OwnPostsCoverage> {
  return readCoverage(createAdminSupabase(), { workspaceId: input.workspaceId, xUserId: input.xUserId });
}

 
export async function readLoadedOwnMetrics(input: XAnalyticsScope): Promise<LoadedOwnMetricsSnapshot> {
  return rpc<LoadedOwnMetricsSnapshot>(createAdminSupabase(), 'x_analytics_loaded_metrics', {
    p_workspace: input.workspaceId,
    p_x: input.xUserId,
  });
}

/** Advisory only: admission re-reads this evidence transactionally under kernel ownership. */
export async function readInitialLoadEvidence(input: XAnalyticsScope): Promise<InitialLoadEvidence> {
  const evidence = await rpc<InitialLoadEvidence>(createAdminSupabase(), 'x_analytics_initial_evidence', {
    p_workspace: input.workspaceId,
    p_x: input.xUserId,
  });
  if (!Number.isSafeInteger(evidence.usageCount) || evidence.usageCount < 0
    || !Array.isArray(evidence.usage) || evidence.usage.length > 1
    || evidence.usage.length !== Math.min(1, evidence.usageCount)
    || evidence.usage.some((row) => typeof row.id !== 'string' || !usageIdSchema.safeParse(row.id).success)) {
    throw new XAnalyticsStorageError('x_analytics_initial_evidence', 'invalid bounded usage evidence');
  }
  return evidence;
}

/** DB-only latest profile snapshot; null when none was observed yet. Never a user/info call. */
export async function getLatestOwnProfile(input: XAnalyticsScope): Promise<OwnProfile | null> {
  const { data, error } = await createAdminSupabase()
    .from('x_profile_snapshots')
    .select('name,handle,bio,followers,following,statuses_count,observed_at,source')
    .eq('workspace_id', input.workspaceId)
    .eq('x_user_id', input.xUserId)
    .order('observed_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(`x_profile_snapshots read failed: ${error.message}`);
  const row = data?.[0];
  if (!row) return null;
  return {
    name: row.name,
    handle: row.handle,
    bio: row.bio,
    followers: row.followers === null ? null : Number(row.followers),
    following: row.following === null ? null : Number(row.following),
    statusesCount: row.statuses_count === null ? null : Number(row.statuses_count),
    observedAt: new Date(row.observed_at).toISOString(),
    source: row.source,
  };
}

 
export async function readFollowerAvatars(input: XAnalyticsScope): Promise<FollowerAvatar[]> {
  const { data, error } = await createAdminSupabase().from('x_follower_previews').select('followers')
    .eq('workspace_id', input.workspaceId).eq('x_user_id', input.xUserId).maybeSingle();
  if (error) {
    logWarn('x-analytics', 'followers_read_failed', { workspaceId: input.workspaceId, code: error.code ?? null });
    return [];
  }
  return parseFollowerAvatars(data?.followers);
}

 
export async function readTopPostViews(input: XAnalyticsScope, postId: string | null): Promise<{ observedAt: string; views: number }[]> {
  if (postId === null) return [];
  const { data, error } = await createAdminSupabase().from('x_post_metric_snapshots').select('observed_at,views')
    .eq('workspace_id', input.workspaceId).eq('x_user_id', input.xUserId).eq('post_id', postId)
    .not('views', 'is', null).order('observed_at', { ascending: false }).limit(200);
  if (error) {
    logWarn('x-analytics', 'top_post_read_failed', { workspaceId: input.workspaceId, code: error.code ?? null });
    return [];
  }
  return (data ?? []).reverse().map((row) => ({ observedAt: new Date(row.observed_at).toISOString(), views: Number(row.views) }));
}

/** CHANGE 68: the image URLs stored for our top post (empty when none, or when the read fails: the card shows no images). */
export async function readTopPostMedia(input: XAnalyticsScope, postId: string | null): Promise<string[]> {
  if (postId === null) return [];
  const { data, error } = await createAdminSupabase().from('x_own_post_media').select('media_urls')
    .eq('workspace_id', input.workspaceId).eq('x_user_id', input.xUserId).eq('post_id', postId).maybeSingle();
  if (error) {
    logWarn('x-analytics', 'top_post_media_read_failed', { workspaceId: input.workspaceId, code: error.code ?? null });
    return [];
  }
  return data?.media_urls ?? [];
}

/** Opaque equality token of a trusted scope; never an authorization proof, never raw ids. */
export function analyticsScopeKey(scope: XAnalyticsScope): string {
  return createHash('sha256').update(JSON.stringify([scope.workspaceId, scope.xUserId])).digest('hex');
}

/**
 * DB-only proof that this scope ever stored an observed number: a profile or post-metric snapshot
 * with a non-null counter (0 counts), or any CSV cell. Coverage, jobs, name-only profiles, posts
 * without metrics and all-NULL snapshots are not data. Three indexed limit-1 existence reads.
 */
export async function readHomeAnalyticsHistory(scope: XAnalyticsScope): Promise<AnalyticsHistory> {
  const admin = createAdminSupabase();
  const exists = async (table: string, nonNull: string[] | null): Promise<boolean> => {
    let query = admin.from(table).select('workspace_id').eq('workspace_id', scope.workspaceId).eq('x_user_id', scope.xUserId);
    if (nonNull) query = query.or(nonNull.map((column) => `${column}.not.is.null`).join(','));
    const { data, error } = await query.limit(1);
    if (error) throw new XAnalyticsStorageError(table, error.message);
    return (data?.length ?? 0) > 0;
  };
  const found = await Promise.all([
    exists('x_profile_snapshots', ['followers', 'following', 'statuses_count']),
    exists('x_post_metric_snapshots', ['views', 'likes', 'replies', 'reposts', 'quotes', 'bookmarks']),
    exists('x_account_daily_csv', null),
  ]);
  return { scopeKey: analyticsScopeKey(scope), hasData: found.some(Boolean) };
}

/**
 * Paid, leased, idempotent background entry: the initial 7-day load topped up to 100. Returns the
 * current coverage promptly; the collection continues in after(). A complete load or a live
 * lease returns the coverage without new provider work.
 */
export async function ensureInitialLoad(input: XAnalyticsScope): Promise<OwnPostsCoverage> {
  const admin = createAdminSupabase();
  const scope = { workspaceId: input.workspaceId, xUserId: input.xUserId };
  const run = await startInitialLoad(admin, scope);
  if (run) after(afterTask('x-analytics', 'collect_failed', run));
  return readCoverage(admin, scope);
}
