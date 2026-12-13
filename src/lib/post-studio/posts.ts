 
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveStudioDay } from './day';
import type { PostsListQuery, RunsListQuery, StudioPost, StudioPostStatus, StudioRun } from './contract';
import type { StudioPostRow } from './repo';

/** Post history and the retention delete keep posts this long (by created_at). Runs are kept. */
export const STUDIO_POST_RETENTION_DAYS = 30;
 
export const AUTHOR_POOL_RETENTION_DAYS = 45;

const POST_SELECT = 'id, status, text, about, about_label, shape, writer_id, run_id, batch_position, local_day, created_at, status_at, '
  + 'writer:studio_writers(id, name, icon, color, about, topic, shape, product_id, deleted_at)';
const RUN_SELECT = 'id, writer_id, kind, status, posts_target, posts_done, credits, free, error_code, author_skips, started_at, finished_at';
/** To review = today's untouched (`new`) posts: Daily batch order first (Home takes the first two), then the rest newest first. */
const REVIEW_STATUSES: readonly StudioPostStatus[] = ['new'];

type WriterJoin = {
  id: string; name: string; icon: string; color: string; about: 'profile' | 'product' | 'topic'; topic: string | null;
  shape: 'liked' | 'popular' | 'free'; product_id: string | null; deleted_at: string | null;
};
type PostJoinRow = Omit<StudioPostRow, 'user_id' | 'workspace_id' | 'sample_id'> & { writer: WriterJoin | null };
type Scope = { userId: string; workspaceId: string; projectId: string };

/** A page: `next` is the offset cursor of the following page, null at the end. `today` is the request's day key. */
export type StudioPage<T> = { today: string; items: T[]; next: string | null };

/** Product labels for writers that point at a product (read live: a renamed product shows its new name). */
async function productLabels(ids: string[], admin: SupabaseClient): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  if (ids.length === 0) return labels;
  const { data, error } = await admin.from('products').select('id, name, host').in('id', ids);
  if (error) throw new Error(`studio product labels failed: ${error.message}`);
  for (const row of (data ?? []) as { id: string; name: string | null; host: string }[]) labels.set(row.id, row.name ?? row.host);
  return labels;
}

/** Names of the writers a run points at, deleted writers included (their runs keep the name). */
async function writerNames(ids: string[], admin: SupabaseClient): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const { data, error } = await admin.from('studio_writers').select('id, name').in('id', ids);
  if (error) throw new Error(`studio writer names failed: ${error.message}`);
  for (const row of (data ?? []) as { id: string; name: string }[]) names.set(row.id, row.name);
  return names;
}

/** The author pool row each Authors post was written from, keyed by the post id (its used_by_post_id). The row keeps its author's
 * handle, so the attribution holds after the author is removed from the writer. */
async function sourcesOf(postIds: string[], admin: SupabaseClient): Promise<Map<string, { handle: string | null; postId: string }>> {
  const sources = new Map<string, { handle: string | null; postId: string }>();
  if (postIds.length === 0) return sources;
  const { data, error } = await admin.from('studio_author_posts').select('used_by_post_id, author_handle, post_id').in('used_by_post_id', postIds);
  if (error) throw new Error(`studio post sources read failed: ${error.message}`);
  for (const row of (data ?? []) as { used_by_post_id: string; author_handle: string | null; post_id: string }[]) {
    sources.set(row.used_by_post_id, { handle: row.author_handle, postId: row.post_id });
  }
  return sources;
}

 
export async function photoIdsByPost(postIds: string[], admin: SupabaseClient): Promise<Map<string, string[]>> {
  const photos = new Map<string, string[]>();
  if (postIds.length === 0) return photos;
  const { data, error } = await admin.from('studio_post_image_refs').select('post_id, asset_id').in('post_id', postIds).order('ordinal');
  if (error) throw new Error(`studio post photos read failed: ${error.message}`);
  for (const row of (data ?? []) as { post_id: string; asset_id: string }[]) photos.set(row.post_id, [...(photos.get(row.post_id) ?? []), row.asset_id]);
  return photos;
}

/** The effective About/Shape/label: a writer post reads them live from its writer; a Daily post stores its own. */
function toStudioPost(row: PostJoinRow, labels: Map<string, string>, sources: Map<string, { handle: string | null; postId: string }>, photos: string[]): StudioPost {
  const w = row.writer;
  const source = sources.get(row.id);
  const aboutLabel = w
    ? (w.about === 'topic' ? w.topic : w.about === 'product' && w.product_id ? (labels.get(w.product_id) ?? null) : null)
    : row.about_label;
  return {
    id: row.id,
    status: row.status,
    text: row.text,
    about: w ? w.about : row.about,
    aboutLabel,
    shape: w ? w.shape : row.shape,
    writer: w ? { id: w.id, name: w.name, icon: w.icon, color: w.color, about: w.about, shape: w.shape, deleted: w.deleted_at !== null } : null,
    source: source?.handle ? { handle: source.handle, postId: source.postId } : null,
    imageAssetIds: photos,
    runId: row.run_id,
    localDay: row.local_day,
    createdAt: row.created_at,
    statusAt: row.status_at,
  };
}

/**
 * Review = today's new posts; the status filter intersects with them (no filter = new only). History = every post in the
 * retention window, filtered by status. Review rows keep the Daily batch order (batch_position, nulls last), then newest first.
 */
export async function readStudioPosts(
  query: PostsListQuery & { scope: Scope; offset: number },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<StudioPage<StudioPost>> {
  const { today } = await resolveStudioDay({ ...query.scope, zoneHint: query.timeZoneHint }, admin);
  let request = admin.from('studio_posts').select(POST_SELECT).eq('user_id', query.scope.userId);
  if (query.view === 'review') {
    const statuses = query.status.length > 0 ? query.status.filter((status) => REVIEW_STATUSES.includes(status)) : REVIEW_STATUSES;
    if (statuses.length === 0) return { today, items: [], next: null };
    request = request.eq('local_day', today).in('status', statuses)
      .order('batch_position', { ascending: true, nullsFirst: false });
  } else {
    const cutoff = new Date(Date.now() - STUDIO_POST_RETENTION_DAYS * 86_400_000).toISOString();
    request = request.gte('created_at', cutoff);
    if (query.status.length > 0) request = request.in('status', query.status);
  }
  request = request.order('created_at', { ascending: false }).order('id', { ascending: false });
  const { data, error } = await request.range(query.offset, query.offset + query.limit);
  if (error) throw new Error(`studio posts read failed: ${error.message}`);
  const rows = (data ?? []) as unknown as PostJoinRow[];
  const page = rows.slice(0, query.limit);
  const labels = await productLabels(page.flatMap((row) => (row.writer?.product_id ? [row.writer.product_id] : [])), admin);
  const sources = await sourcesOf(page.map((row) => row.id), admin);
  const photos = await photoIdsByPost(page.map((row) => row.id), admin);
  return {
    today,
    items: page.map((row) => toStudioPost(row, labels, sources, photos.get(row.id) ?? [])),
    next: rows.length > query.limit ? String(query.offset + query.limit) : null,
  };
}

/** One Post Studio post of the user (MCP post_get), or null when it is not theirs or does not exist. */
export async function readStudioPost(userId: string, postId: string, admin: SupabaseClient = createAdminSupabase()): Promise<StudioPost | null> {
  const { data, error } = await admin.from('studio_posts').select(POST_SELECT).eq('user_id', userId).eq('id', postId).maybeSingle();
  if (error) throw new Error(`studio post read failed: ${error.message}`);
  if (!data) return null;
  const row = data as unknown as PostJoinRow;
  const labels = await productLabels(row.writer?.product_id ? [row.writer.product_id] : [], admin);
  return toStudioPost(row, labels, await sourcesOf([row.id], admin), (await photoIdsByPost([row.id], admin)).get(row.id) ?? []);
}

/** Runs, newest first, filtered by status (empty = all). A writer run carries its writer's name. */
export async function readStudioRuns(
  query: RunsListQuery & { scope: Scope; offset: number },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<StudioPage<StudioRun>> {
  const { today } = await resolveStudioDay({ ...query.scope, zoneHint: query.timeZoneHint }, admin);
   
  let request = admin.from('studio_runs').select(RUN_SELECT).eq('user_id', query.scope.userId).neq('kind', 'manual')
    .order('started_at', { ascending: false }).order('id', { ascending: false });
  if (query.status.length > 0) request = request.in('status', query.status);
  const { data, error } = await request.range(query.offset, query.offset + query.limit);
  if (error) throw new Error(`studio runs read failed: ${error.message}`);
  const rows = (data ?? []) as Record<string, unknown>[];
  const page = rows.slice(0, query.limit);
  const names = await writerNames(page.flatMap((row) => (row.writer_id ? [row.writer_id as string] : [])), admin);
  const items = page.map((row): StudioRun => ({
    id: row.id as string,
    writerId: row.writer_id as string | null,
    writerName: row.writer_id ? (names.get(row.writer_id as string) ?? null) : null,
    kind: row.kind as 'daily' | 'writer',
    status: row.status as StudioRun['status'],
    postsTarget: row.posts_target as number,
    postsDone: row.posts_done as number,
    credits: row.credits as number,
    free: row.free as boolean,
    errorCode: row.error_code as string | null,
    authorSkips: row.author_skips as StudioRun['authorSkips'],
    startedAt: row.started_at as string,
    finishedAt: row.finished_at as string | null,
  }));
  return { today, items, next: rows.length > query.limit ? String(query.offset + query.limit) : null };
}

 
export async function deleteExpiredAuthorPosts(now: Date, admin: SupabaseClient = createAdminSupabase()): Promise<number> {
  const cutoff = new Date(now.getTime() - AUTHOR_POOL_RETENTION_DAYS * 86_400_000).toISOString();
  const { error, count } = await admin.from('studio_author_posts').delete({ count: 'exact' }).lt('fetched_at', cutoff);
  if (error) throw new Error(`studio author pool retention failed: ${error.message}`);
  return count ?? 0;
}

/** Deletes posts created before the retention window. Runs and writers are untouched. Returns the number deleted. */
export async function deleteExpiredStudioPosts(now: Date, admin: SupabaseClient = createAdminSupabase()): Promise<number> {
  const cutoff = new Date(now.getTime() - STUDIO_POST_RETENTION_DAYS * 86_400_000).toISOString();
  const { error, count } = await admin.from('studio_posts').delete({ count: 'exact' }).lt('created_at', cutoff);
  if (error) throw new Error(`studio post retention failed: ${error.message}`);
  return count ?? 0;
}
