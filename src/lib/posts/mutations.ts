/**
 * posts/mutations.ts - server-only.
 *
 * Core post-lifecycle mutations (spec § 6 min-content, § 8 status machine /
 * edit-lock-cancel guard). Routes stay thin and delegate here.
 *
 *   schedulePost(userId, postId, when)   draft → scheduled (conditional flip)
 *   publishNow(userId, postId)           schedule 'now' + inline claim + publish
 *   unschedulePost(userId, postId)       scheduled|blocked → draft (guarded RPC)
 *   deletePost(userId, postId)           delete draft|scheduled|blocked (guarded RPC)
 *
 * Concurrency (spec § 8): correctness is carried by conditional UPDATEs, never by
 * locks. Every flip runs `WHERE status IN (...)` and 0 rows → ConflictError. The
 * post-now inline claim is race-safe against the cron: only one of them flips
 * scheduled → publishing; the loser publishes nothing and just reports status.
 *
 * Ownership: the workspace OWNER is the only solo user (Layer A). We resolve the
 * post's workspace owner and reject when it differs from userId - an admin-client
 * mutation must never act across users. The guarded RPCs additionally re-check
 * workspace_id (defence in depth).
 *
 * Typed errors (routes map to HTTP):
 *   MinContentError  → 422 (empty source or zero targets)
 *   NoVariantsError  → 422 (a target has no text/segments → "Adapt first")
 *   ConflictError    → 409 (lost the status guard / already publishing)
 *   PostNotFoundError→ 404
 *   OwnershipError   → 404 (indistinguishable from not-found by design)
 */

import 'server-only';
import { cleanupPostImageTombstones } from '@/lib/services/post-images';

import { createAdminSupabase } from '@/lib/services/supabase';
import { assertXSendEnabled } from '@/lib/services/x-publish-mode';
import { publishClaimedPost, type PublishDeps } from '@/lib/publish-core';
import { assertScheduleNotPast } from '@/lib/posts/schedule-guard';
import type { Platform, TargetPayload } from '@/lib/platforms/types';

export { PastScheduleError } from '@/lib/posts/schedule-guard';

// ─── typed errors ─────────────────────────────────────────────────────────────

export class MinContentError extends Error {
  constructor(public readonly reason: 'no_source' | 'no_targets') {
    super(`min_content: ${reason}`);
    this.name = 'MinContentError';
  }
}

export class NoVariantsError extends Error {
  constructor(public readonly platforms: Platform[]) {
    super(`no_variants: ${platforms.join(',')}`);
    this.name = 'NoVariantsError';
  }
}

export class ConflictError extends Error {
  constructor(public readonly currentStatus: string) {
    super(`conflict: post is ${currentStatus}`);
    this.name = 'ConflictError';
  }
}

export class PostNotFoundError extends Error {
  constructor(postId: string) {
    super(`post_not_found: ${postId}`);
    this.name = 'PostNotFoundError';
  }
}

/** Non-owner access; surfaced as 404 so a stranger cannot probe post ids. */
export class OwnershipError extends Error {
  constructor(postId: string, userId: string) {
    super(`User ${userId} does not own post ${postId}`);
    this.name = 'OwnershipError';
  }
}

// ─── row shapes ───────────────────────────────────────────────────────────────

interface PostRow {
  id: string;
  workspace_id: string;
  source_text: string;
  status: string;
  scheduled_at: string | null;
}

interface TargetRow {
  platform: Platform;
  payload: TargetPayload;
}

export interface PostWithTargets {
  id: string;
  workspace_id: string;
  status: string;
  scheduled_at: string | null;
  targets: Array<{
    id: string;
    platform: Platform;
    account_id: string;
    status: string;
    payload: TargetPayload;
    /** per-target tone override (post_targets.tone_override); falls back to posts.tone. */
    tone_override: string | null;
    error_code: string | null;
    error_message: string | null;
    remote_post_id: string | null;
    permalink: string | null;
    published_at: string | null;
  }>;
}

type Admin = ReturnType<typeof createAdminSupabase>;

// ─── helpers ──────────────────────────────────────────────────────────────────

/**
 * Load the post and assert userId owns its workspace. Throws PostNotFoundError /
 * OwnershipError (both surface as 404). Returns the post row on success.
 */
async function loadOwnedPost(
  admin: Admin,
  userId: string,
  postId: string,
): Promise<PostRow> {
  const { data: post, error } = await admin
    .from('posts')
    .select('id, workspace_id, source_text, status, scheduled_at')
    .eq('id', postId)
    .maybeSingle();
  if (error) throw new Error(`loadOwnedPost: ${error.message}`);
  if (!post) throw new PostNotFoundError(postId);

  const { data: ws, error: wsErr } = await admin
    .from('workspaces')
    .select('owner_id')
    .eq('id', post.workspace_id)
    .maybeSingle();
  if (wsErr) throw new Error(`loadOwnedPost workspace: ${wsErr.message}`);
  if (!ws || ws.owner_id !== userId) throw new OwnershipError(postId, userId);

  return post as PostRow;
}

/** A target "has a variant" when its payload carries text or ≥1 non-empty segment. */
function hasVariant(payload: TargetPayload): boolean {
  if ((payload.text ?? '').trim().length > 0) return true;
  const segments = payload.segments ?? [];
  return segments.some((s) => s.trim().length > 0);
}

/**
 * Min-content + variants validation (spec § 6). Throws MinContentError /
 * NoVariantsError. Returns the target rows on success.
 */
async function validateReady(admin: Admin, post: PostRow): Promise<TargetRow[]> {
  if ((post.source_text ?? '').trim().length === 0) {
    throw new MinContentError('no_source');
  }

  const { data, error } = await admin
    .from('post_targets')
    .select('platform, payload')
    .eq('post_id', post.id);
  if (error) throw new Error(`validateReady targets: ${error.message}`);

  const targets = (data ?? []) as TargetRow[];
  if (targets.length === 0) {
    // spec § 6: a post can never reach scheduled with zero targets.
    throw new MinContentError('no_targets');
  }

  // spec § 6: every target payload must carry text or segments (adapt-first).
  const empty = targets.filter((t) => !hasVariant(t.payload)).map((t) => t.platform);
  if (empty.length > 0) {
    throw new NoVariantsError(empty);
  }

  return targets;
}

// ─── schedulePost ─────────────────────────────────────────────────────────────

/**
 * Validate (ownership + min-content + variants), then conditionally flip
 * draft → scheduled with scheduled_at (now() for 'now', else the given Date).
 *
 * The flip is `WHERE id=? AND workspace_id=? AND status='draft'`; 0 rows →
 * ConflictError (the post is not a draft anymore - already scheduled/publishing).
 *
 * Returns the resulting { id, status, scheduled_at } on success.
 */
export async function schedulePost(
  userId: string,
  postId: string,
  when: 'now' | Date,
): Promise<{ id: string; status: string; scheduled_at: string }> {
   
  // must be strictly in the future. Checked before any DB work so a past time
  // never flips a post to scheduled (the client guards too, but the server is
  // the authority for every caller).
  if (when !== 'now') assertScheduleNotPast(when);

  const admin = createAdminSupabase();
  const post = await loadOwnedPost(admin, userId, postId);
  const targets = await validateReady(admin, post);
  if (targets.some((target) => target.platform === 'x')) assertXSendEnabled();

  const scheduledAt = when === 'now' ? new Date().toISOString() : when.toISOString();

  const { data, error } = await admin
    .from('posts')
    .update({ status: 'scheduled', scheduled_at: scheduledAt })
    .eq('id', postId)
    .eq('workspace_id', post.workspace_id)
    .eq('status', 'draft')
    .select('id, status, scheduled_at')
    .maybeSingle();
  if (error) throw new Error(`schedulePost flip: ${error.message}`);
  if (!data) throw new ConflictError(post.status);

  return {
    id: data.id as string,
    status: data.status as string,
    scheduled_at: data.scheduled_at as string,
  };
}

// ─── publishNow ───────────────────────────────────────────────────────────────

/**
 * Post-now (spec § 8): schedulePost(..., 'now') to flip draft → scheduled, then
 * an INLINE claim scoped to THIS post:
 *   UPDATE posts SET status='publishing', claimed_at=now()
 *    WHERE id=? AND status='scheduled' RETURNING
 * Race-safe: if the cron already claimed (or anything moved the post off
 * 'scheduled'), 0 rows come back and we publish nothing - just report the
 * current post+targets state. Otherwise we own the claim and run publish-core.
 *
 * Race tolerance at the SCHEDULE step too: if another post-now / the cron already
 * advanced the post past 'draft' (it is already 'scheduled' or 'publishing'), the
 * draft→scheduled flip 0-rows with a ConflictError. That is NOT a user-facing
 * failure for post-now - the post is on its way out; we swallow it and fall
 * through to the inline claim, which is itself race-safe (publishes only if it
 * wins). Min-content / no-variants validation errors still propagate (the post
 * is genuinely not publishable). Any OTHER conflict status surfaces.
 *
 * `deps` flow straight into publishClaimedPost (tests inject a fake adapter /
 * no-op sleep / spy email to assert the no-double-publish path).
 */
export async function publishNow(
  userId: string,
  postId: string,
  deps: Partial<PublishDeps> = {},
): Promise<PostWithTargets> {
  const admin = createAdminSupabase();

  // schedulePost does ownership + min-content + variants validation + the flip.
  try {
    await schedulePost(userId, postId, 'now');
  } catch (err) {
    // Already advanced past draft by a concurrent post-now / cron → not a
    // failure for post-now; fall through to the race-safe inline claim.
    const racedAhead =
      err instanceof ConflictError &&
      (err.currentStatus === 'scheduled' || err.currentStatus === 'publishing');
    if (!racedAhead) throw err;
  }

  // Inline claim scoped to this post (race vs cron resolved here).
  const { data: claimed, error: claimErr } = await admin
    .from('posts')
    .update({ status: 'publishing', claimed_at: new Date().toISOString() })
    .eq('id', postId)
    .eq('status', 'scheduled')
    .select('id')
    .maybeSingle();
  if (claimErr) throw new Error(`publishNow claim: ${claimErr.message}`);

  // claimed null → cron won the claim (or post already moved on); do NOT publish.
  if (claimed) {
    await publishClaimedPost(postId, deps);
  }

  return loadPostWithTargets(admin, postId);
}

// ─── unschedulePost ───────────────────────────────────────────────────────────

/**
 * scheduled|blocked → draft, scheduled_at cleared (spec § 8). The conditional
 * (status allow-list + NOT post_partially_published + workspace check) lives in
 * the unschedule_post RPC (PostgREST can't filter on a function call). Billing is
 * NOT required - unscheduling makes a post LESS active (documented in the route).
 *
 * Returns the post+targets state. ConflictError when the RPC matched no row
 * (post already publishing, or a target is partially published → only Retry).
 */
export async function unschedulePost(
  userId: string,
  postId: string,
): Promise<PostWithTargets> {
  const admin = createAdminSupabase();
  const post = await loadOwnedPost(admin, userId, postId);

  const { data: ok, error } = await admin.rpc('unschedule_post', {
    p_post_id: postId,
    p_workspace_id: post.workspace_id,
  });
  if (error) throw new Error(`unschedulePost rpc: ${error.message}`);
  if (ok !== true) throw new ConflictError(post.status);

  return loadPostWithTargets(admin, postId);
}

// ─── deletePost ───────────────────────────────────────────────────────────────

/**
 * Delete a draft|scheduled|blocked post that is NOT partially published (spec
 * § 8). post_targets cascade via the post_id FK (ON DELETE CASCADE, 0000_init.sql),
 * so a single DELETE removes the targets too. The conditional lives in the
 * delete_post RPC. ConflictError when nothing matched (publishing / partially
 * published → only Retry).
 */
export async function deletePost(userId: string, postId: string): Promise<void> {
  const admin = createAdminSupabase();
  const post = await loadOwnedPost(admin, userId, postId);

  const { data: ok, error } = await admin.rpc('delete_post', {
    p_post_id: postId,
    p_workspace_id: post.workspace_id,
  });
  if (error) throw new Error(`deletePost rpc: ${error.message}`);
  if (ok !== true) throw new ConflictError(post.status);
  await cleanupPostImageTombstones(userId, post.workspace_id);
}

// ─── shared loader (post details / reload) ────────────────────────────────────

/** Load a post with its targets, owner-checked. Used by GET + mutation returns. */
export async function getPostWithTargets(
  userId: string,
  postId: string,
): Promise<PostWithTargets> {
  const admin = createAdminSupabase();
  await loadOwnedPost(admin, userId, postId);
  return loadPostWithTargets(admin, postId);
}

async function loadPostWithTargets(
  admin: Admin,
  postId: string,
): Promise<PostWithTargets> {
  const { data: post, error } = await admin
    .from('posts')
    .select('id, workspace_id, status, scheduled_at')
    .eq('id', postId)
    .single();
  if (error || !post) throw new Error(`loadPostWithTargets: ${error?.message ?? 'no row'}`);

  const { data: targets, error: tErr } = await admin
    .from('post_targets')
    .select(
      'id, platform, account_id, status, payload, tone_override, error_code, error_message, remote_post_id, permalink, published_at',
    )
    .eq('post_id', postId)
    .order('created_at', { ascending: true });
  if (tErr) throw new Error(`loadPostWithTargets targets: ${tErr.message}`);

  return {
    id: post.id as string,
    workspace_id: post.workspace_id as string,
    status: post.status as string,
    scheduled_at: (post.scheduled_at as string | null) ?? null,
    targets: (targets ?? []) as PostWithTargets['targets'],
  };
}
