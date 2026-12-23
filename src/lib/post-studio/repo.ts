 
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { createAdminSupabase } from '@/lib/services/supabase';
import { readAllPages } from '@/lib/post-library/pick';
import { compactWhitespace } from '@/lib/services/html-text';
import type { StudioAbout, StudioAuthor, StudioAuthorSkip, StudioPostStatus, StudioRunStatus, StudioShape, StudioTargetStatus } from './contract';
import type { PoolRow } from './authors';

export type StudioPostRow = {
  id: string; user_id: string; workspace_id: string; writer_id: string | null; run_id: string; sample_id: string | null;
  about: StudioAbout | null; about_label: string | null; shape: StudioShape | null; batch_position: number | null;
  text: string; status: StudioPostStatus; local_day: string; created_at: string; status_at: string;
};
export type StudioRunRow = {
  id: string; user_id: string; writer_id: string | null; kind: 'daily' | 'writer'; status: StudioRunStatus;
  posts_target: number; posts_done: number; credits: number; free: boolean; error_code: string | null;
  lease_until: string | null; lease_token: string; started_at: string; finished_at: string | null;
  authors_refreshed: string[]; author_skips: StudioAuthorSkip[]; deep_read: boolean;
};
export type DailyPostInput = {
  about: 'profile' | 'product'; about_label: string | null; shape: StudioShape; text: string; sample_id: string | null;
};
/** source_post_id: the X post id of the pool row this post is written from (marked used in the same write). */
export type WriterPostInput = { text: string; sample_id: string | null; local_day: string; source_post_id?: string | null };

const dailyClaimSchema = z.object({
  claimed: z.boolean(),
  state: z.enum(['preparing', 'ready', 'failed']),
  runId: z.uuid().optional(),
  leaseToken: z.uuid().optional(),
  attempts: z.number().int(),
});
export type DailyClaim = z.infer<typeof dailyClaimSchema>;

/** Post status change. 'not_found' = no such post for this user; 'conflict' = from-state not allowed. */
export async function transitionPost(
  input: { userId: string; postId: string; target: StudioTargetStatus },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<StudioPostRow | 'not_found' | 'conflict'> {
  const { data, error } = await admin.rpc('studio_post_transition',
    { p_user: input.userId, p_post: input.postId, p_target: input.target });
  if (error?.code === 'P0002') return 'not_found';
  if (error?.code === 'P0001') return 'conflict';
  if (error) throw new Error(`studio post transition failed: ${error.message}`);
  return data as StudioPostRow;
}

/** Claims today's Daily batch (lease 10 min, 3 attempts per user-day). Only `claimed` runs the work. */
export async function claimDaily(
  input: { userId: string; localDay: string; now: Date },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<DailyClaim> {
  const { data, error } = await admin.rpc('studio_daily_claim',
    { p_user: input.userId, p_day: input.localDay, p_now: input.now.toISOString() });
  if (error) throw new Error(`studio daily claim failed: ${error.message}`);
  return dailyClaimSchema.parse(data);
}

/** Writes the accepted Daily posts in batch order and the ready state together; fails if the claim was lost. */
export async function commitDaily(
  input: { userId: string; workspaceId: string; localDay: string; runId: string; posts: DailyPostInput[] },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<void> {
  const { error } = await admin.rpc('studio_daily_commit', {
    p_user: input.userId, p_workspace: input.workspaceId, p_day: input.localDay, p_run: input.runId, p_posts: input.posts,
  });
  if (error) throw new Error(`studio daily commit failed: ${error.message}`);
}

/** Due writers become running runs (their next slot advances in the same transaction); expired leases are taken over. */
export async function claimDueWriterRuns(
  input: { now: Date; limit: number },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<StudioRunRow[]> {
  const { data, error } = await admin.rpc('studio_writer_claim_due',
    { p_now: input.now.toISOString(), p_limit: input.limit });
  if (error) throw new Error(`studio writer claim failed: ${error.message}`);
  return data as StudioRunRow[];
}

/** Lease renewal, fenced by the holder's token. False = the token was replaced: stop the runner. */
export async function renewRun(
  input: { runId: string; leaseToken: string; now: Date },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<boolean> {
  const { data, error } = await admin.rpc('studio_run_renew',
    { p_run: input.runId, p_token: input.leaseToken, p_now: input.now.toISOString() });
  if (error) throw new Error(`studio run renew failed: ${error.message}`);
  return data === true;
}

/** Persists one writer post and counts it, fenced by the token. False = nothing written (token replaced). */
export async function recordWriterPost(
  input: { runId: string; leaseToken: string; now: Date; credits: number; post: WriterPostInput },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<boolean> {
  const { data, error } = await admin.rpc('studio_run_record_post', {
    p_run: input.runId, p_token: input.leaseToken, p_now: input.now.toISOString(), p_credits: input.credits,
    p_post: input.post,
  });
  if (error) throw new Error(`studio run record post failed: ${error.message}`);
  return data === true;
}

 
export async function nextBillingAttempt(
  input: { runId: string; leaseToken: string },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<number | null> {
  const { data, error } = await admin.rpc('studio_run_next_attempt', { p_run: input.runId, p_token: input.leaseToken });
  if (error) throw new Error(`studio run attempt failed: ${error.message}`);
  return typeof data === 'number' ? data : null;
}

 
export async function markDeepRead(
  input: { runId: string; leaseToken: string },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<boolean> {
  const { data, error } = await admin.rpc('studio_run_mark_deep_read', { p_run: input.runId, p_token: input.leaseToken });
  if (error) throw new Error(`studio run deep read failed: ${error.message}`);
  return data === true;
}

/** Finishes a run, fenced by the token. False = the token was replaced (someone else owns the run now). */
export async function finishRun(
  input: { runId: string; leaseToken: string; now: Date; status: 'done' | 'failed'; errorCode: string | null;
    skips?: StudioAuthorSkip[] },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<boolean> {
  const { data, error } = await admin.rpc('studio_run_finish', {
    p_run: input.runId, p_token: input.leaseToken, p_now: input.now.toISOString(), p_status: input.status,
    p_error_code: input.errorCode, ...(input.skips ? { p_skips: input.skips } : {}),
  });
  if (error) throw new Error(`studio run finish failed: ${error.message}`);
  return data === true;
}

/** One free first writer run per account; the same transaction marks `runId` free. True when this call took it. */
export async function claimFirstRun(
  input: { userId: string; workspaceId: string; runId: string },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<boolean> {
  const { data, error } = await admin.rpc('studio_first_run_claim',
    { p_user: input.userId, p_workspace: input.workspaceId, p_run: input.runId });
  if (error) throw new Error(`studio first run claim failed: ${error.message}`);
  return data === true;
}

/** Next scheduled slot strictly after `after` in the writer's zone (DB rule); null when on demand. */
export async function nextSlot(
  input: { schedule: 'onDemand' | 'daily' | 'weekly'; weekday: number | null; time: string; zone: string; after: Date },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<string | null> {
  const { data, error } = await admin.rpc('studio_next_slot', {
    p_schedule: input.schedule, p_weekday: input.weekday, p_time: input.time, p_zone: input.zone,
    p_after: input.after.toISOString(),
  });
  if (error) throw new Error(`studio next slot failed: ${error.message}`);
  return data as string | null;
}

/** One author's read, fenced by the token: the author's status and checkedAt, the pool rows, the run's refreshed list. */
export async function recordAuthorRead(
  input: { runId: string; leaseToken: string; now: Date; author: Pick<StudioAuthor, 'userId' | 'handle' | 'name' | 'avatar' | 'status'>
    & { checkedAt: string }; posts: Array<{ postId: string; text: string; views: number | null; likes: number | null;
      postedAt: string; isThread: boolean }> },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<boolean> {
  const { data, error } = await admin.rpc('studio_run_record_author', {
    p_run: input.runId, p_token: input.leaseToken, p_now: input.now.toISOString(), p_author: input.author,
    p_posts: input.posts.map((post) => ({ post_id: post.postId, text: post.text, views: post.views, likes: post.likes,
      posted_at: post.postedAt, is_thread: post.isThread })),
  });
  if (error) throw new Error(`studio author record failed: ${error.message}`);
  return data === true;
}

/** The writer's pool rows posted since `since` or used since then (used and rejected rows included: the pick decides). */
export async function readAuthorPool(
  input: { writerId: string; since: Date },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<PoolRow[]> {
  const since = input.since.toISOString();
  const rows = await readAllPages((from, to) => admin.from('studio_author_posts')
    .select('author_id, post_id, text, views, posted_at, is_thread, used_at, rejected_at, kept_at')
    .eq('writer_id', input.writerId).or(`posted_at.gte.${since},used_at.gte.${since}`)
    .order('post_id').range(from, to))
    .catch((error: Error) => { throw new Error(`studio author pool read failed: ${error.message}`); });
  return rows.map((row) => ({
    authorId: row.author_id as string, postId: row.post_id as string, text: row.text as string, views: row.views as number | null,
    postedAt: new Date(row.posted_at as string), isThread: row.is_thread as boolean,
    usedAt: row.used_at ? new Date(row.used_at as string) : null, rejectedAt: row.rejected_at ? new Date(row.rejected_at as string) : null,
    keptAt: row.kept_at ? new Date(row.kept_at as string) : null,
  }));
}

/** Stamps the writer's pool posts as rejected (the filter's drops) or kept (judged and kept): each stamp is set once. Idempotent. */
export async function markAuthorPosts(
  input: { writerId: string; postIds: string[]; now: Date; mark: 'rejected_at' | 'kept_at' },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<void> {
  if (input.postIds.length === 0) return;
  const { error } = await admin.from('studio_author_posts').update({ [input.mark]: input.now.toISOString() })
    .eq('writer_id', input.writerId).in('post_id', input.postIds).is(input.mark, null);
  if (error) throw new Error(`studio author mark failed: ${error.message}`);
}

/** Whether the writer's pool already holds any of these X post ids (a page that overlaps the pool needs no second page). */
export async function poolHoldsPosts(input: { writerId: string; postIds: string[] },
  admin: SupabaseClient = createAdminSupabase()): Promise<boolean> {
  if (input.postIds.length === 0) return false;
  const { data, error } = await admin.from('studio_author_posts').select('post_id')
    .eq('writer_id', input.writerId).in('post_id', input.postIds).limit(1);
  if (error) throw new Error(`studio author pool check failed: ${error.message}`);
  return (data ?? []).length > 0;
}

/** Restore a resumed run once, including posts already handled in Review. Only Authors need the rotation cursor. */
export async function readWriterProgress(input: { writerId: string | null; runId: string },
  admin: SupabaseClient = createAdminSupabase()): Promise<{ texts: Set<string>; after: string | null }> {
  const posts = await admin.from('studio_posts').select('id, text').eq('run_id', input.runId);
  if (posts.error) throw new Error(`studio run posts read failed: ${posts.error.message}`);
  const rows = posts.data ?? [];
  const texts = new Set(rows.map((row) => compactWhitespace(row.text)));
  if (!input.writerId || rows.length === 0) return { texts, after: null };
  const { data, error } = await admin.from('studio_author_posts').select('author_id').eq('writer_id', input.writerId)
    .in('used_by_post_id', rows.map((row) => row.id)).order('used_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error(`studio last pick read failed: ${error.message}`);
  return { texts, after: data?.author_id ?? null };
}

/** The workspace's connected X account: its row id (the gateway scope) and the X user id (the owner's own account). */
export async function connectedXAccount(workspaceId: string,
  admin: SupabaseClient = createAdminSupabase()): Promise<{ id: string; xUserId: string | null } | null> {
  const { data, error } = await admin.from('social_accounts').select('id, meta').eq('workspace_id', workspaceId)
    .eq('platform', 'x').is('disconnected_at', null).order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (error) throw new Error(`studio x account read failed: ${error.message}`);
  if (!data) return null;
  const xUserId = (data.meta as { xUserId?: unknown } | null)?.xUserId;
  return { id: data.id as string, xUserId: typeof xUserId === 'string' ? xUserId : null };
}

export async function getRun(runId: string, admin: SupabaseClient = createAdminSupabase()): Promise<StudioRunRow | null> {
  const { data, error } = await admin.from('studio_runs').select('*').eq('id', runId).maybeSingle();
  if (error) throw new Error(`studio run read failed: ${error.message}`);
  return data as StudioRunRow | null;
}
