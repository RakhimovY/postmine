/**
 * posts/retry.ts - server-only.
 *
 * Manual Retry core (spec § 8). One function, `retryTarget`, behind the same
 * publish path as the cron and post-now. The route wraps it with the billing
 * gate; this module assumes billing was already checked.
 *
 * Flow (spec § 8 Manual Retry):
 *   1. Ownership: target → post → workspace owner. A non-owner (or a missing
 *      target) is indistinguishable from not-found by design (RetryNotFoundError).
 *   2. Reconnect re-pointing: resolve the CURRENT live account for
 *      (workspace, target.platform). None → NoActiveAccountError.
 *   3. claim_retry_target(targetId, activeAccountId): SINGLE transaction (Post row
 *      lock, then target claim). SQL proves the replacement is in the same workspace
 *      and carries the SAME external `meta.xUserId`; handle/account_ref changes never
 *      authorize another identity. Unknown outcomes are refused. SQL guards raise:
 *        'retry_rejected_blocked'            → RetryBlockedError
 *        'retry_target_not_eligible'         → RetryNotEligibleError
 *        'retry_account_identity_unproven'   → RetryAccountIdentityUnprovenError
 *        'retry_different_x_account'         → RetryDifferentXAccountError
 *   4. Reload the claimed target row + its verified account + the post, then runTarget()
 *      resuming from segment_state, and resolve_post_status().
 *   5. Return the fresh post+targets view (same shape the page consumes).
 *
 * `requireActiveBilling()` is the ROUTE's job (Retry is behind the billing gate
 * like every publish path); retryTarget does NOT call it so the live-DB tests can
 * exercise the core without a billing fixture.
 *
 * Concurrency: claim_retry_target is one transaction with conditional UPDATEs and
 * resolve_post_status derives - concurrent retries on the same target are safe
 * (only one claim flips failed|skipped → publishing; the loser claims nothing and
 * raises retry_target_not_eligible).
 */

import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import { assertXSendEnabled } from '@/lib/services/x-publish-mode';
import { runTarget, type PostRow, type PostTargetRow } from '@/lib/publish-core';
import type { Platform, SocialAccountRow } from '@/lib/platforms/types';
import {
  OwnershipError,
  PostNotFoundError,
  type PostWithTargets,
  getPostWithTargets,
} from '@/lib/posts/mutations';

// ─── typed errors (routes map to HTTP) ──────────────────────────────────────────

/**
 * The target (or its post) was not found, OR the requesting user does not own the
 * workspace. Indistinguishable on purpose: a stranger must not be able to probe
 * target ids. Surfaced as 404.
 */
export class RetryNotFoundError extends Error {
  constructor(targetId: string) {
    super(`retry_not_found: ${targetId}`);
    this.name = 'RetryNotFoundError';
  }
}

/** No active (non-disconnected) account for (workspace, platform). Route → 409 'reconnect_first'. */
export class NoActiveAccountError extends Error {
  constructor(public readonly platform: Platform) {
    super(`no_active_account: ${platform}`);
    this.name = 'NoActiveAccountError';
  }
}

/** The frozen or replacement row lacks the external X id needed to prove a safe rebind. */
export class RetryAccountIdentityUnprovenError extends Error {
  constructor(public readonly platform: Platform) {
    super(`account_identity_unproven: ${platform}`);
    this.name = 'RetryAccountIdentityUnprovenError';
  }
}

/** The live replacement proves it belongs to a different external X identity. */
export class RetryDifferentXAccountError extends Error {
  constructor(public readonly platform: Platform) {
    super(`different_x_account: ${platform}`);
    this.name = 'RetryDifferentXAccountError';
  }
}

/** The post is blocked - retrying its targets is rejected ("edit the post instead"). Route → 409 'post_blocked'. */
export class RetryBlockedError extends Error {
  constructor() {
    super('retry_rejected_blocked');
    this.name = 'RetryBlockedError';
  }
}

/** The target is not failed|skipped (already published / queued / publishing). Route → 409 'not_eligible'. */
export class RetryNotEligibleError extends Error {
  constructor() {
    super('retry_target_not_eligible');
    this.name = 'RetryNotEligibleError';
  }
}

// ─── row shapes (only the columns retry touches) ────────────────────────────────

interface TargetOwnerRow {
  id: string;
  post_id: string;
  platform: Platform;
  workspace_id: string;
}

// ─── retryTarget ────────────────────────────────────────────────────────────────

/**
 * Manual Retry one target (spec § 8). Returns the fresh post+targets view.
 * Throws the typed ownership, readiness, identity, eligibility, or blocked error
 * corresponding to the database refusal; consumers never infer identity from handles.
 */
export async function retryTarget(
  userId: string,
  targetId: string,
  run: typeof runTarget = runTarget,
): Promise<PostWithTargets> {
  const admin = createAdminSupabase();

  // 1. Ownership: target → post → workspace owner.
  const { data: row, error: rowErr } = await admin
    .from('post_targets')
    .select('id, post_id, platform, posts!inner(workspace_id)')
    .eq('id', targetId)
    .maybeSingle();
  if (rowErr) throw new Error(`retryTarget load: ${rowErr.message}`);
  if (!row) throw new RetryNotFoundError(targetId);

  // PostgREST nests the joined posts row; normalise to a flat shape.
  const post = (row as unknown as { posts: { workspace_id: string } }).posts;
  const target: TargetOwnerRow = {
    id: row.id as string,
    post_id: row.post_id as string,
    platform: row.platform as Platform,
    workspace_id: post.workspace_id,
  };

  const { data: ws, error: wsErr } = await admin
    .from('workspaces')
    .select('owner_id')
    .eq('id', target.workspace_id)
    .maybeSingle();
  if (wsErr) throw new Error(`retryTarget workspace: ${wsErr.message}`);
  // Same 404 semantics as the rest of the post mutations (probe-proof).
  if (!ws || ws.owner_id !== userId) throw new RetryNotFoundError(targetId);
  if (target.platform === 'x') assertXSendEnabled();

  // 2. Resolve the current LIVE row. The claim RPC still proves it represents the
  // target's original external X identity before it changes the binding.
  const { data: account, error: accErr } = await admin
    .from('social_accounts')
    .select('*')
    .eq('workspace_id', target.workspace_id)
    .eq('platform', target.platform)
    .is('disconnected_at', null)
    .neq('status', 'expired')
    .maybeSingle();
  if (accErr) throw new Error(`retryTarget active account: ${accErr.message}`);
  if (!account) throw new NoActiveAccountError(target.platform);

  // 3. Atomic same-identity claim. Keep identity proof failures distinct from connection
  // readiness: neither refusal means the live account's token expired.
  const { data: claimed, error: claimErr } = await admin.rpc('claim_retry_target', {
    p_target_id: targetId,
    p_new_account_id: account.id as string,
  });
  if (claimErr) {
    const m = claimErr.message ?? '';
    if (m.includes('retry_rejected_blocked')) throw new RetryBlockedError();
    if (m.includes('retry_target_not_eligible')) throw new RetryNotEligibleError();
    if (m.includes('retry_account_identity_unproven')) {
      throw new RetryAccountIdentityUnprovenError(target.platform);
    }
    if (m.includes('retry_different_x_account')) {
      throw new RetryDifferentXAccountError(target.platform);
    }
    throw new Error(`claim_retry_target: ${claimErr.message}`);
  }
  // The RPC returns the claimed post_targets composite row.
  const claimedRow = (claimed ?? null) as PostTargetRow | null;
  if (!claimedRow || !claimedRow.id) {
    // Defensive: a successful RPC always returns the row. A null row means the
    // conditional UPDATE matched nothing despite the eligibility check passing
    // (a concurrent retry won the claim) → not eligible anymore.
    throw new RetryNotEligibleError();
  }

  // 4. Reload the claimed target + the post (the RPC re-pointed account_id), then
  //    run the same publish-core target path resuming from segment_state.
  const { data: postRow, error: postErr } = await admin
    .from('posts')
    .select('id, workspace_id, status')
    .eq('id', target.post_id)
    .single();
  if (postErr || !postRow) {
    throw new Error(`retryTarget reload post: ${postErr?.message ?? 'no row'}`);
  }

  await run(
    claimedRow,
    account as unknown as SocialAccountRow,
    postRow as PostRow,
  );

  const { error: resolveErr } = await admin.rpc('resolve_post_status', {
    p_post_id: target.post_id,
  });
  if (resolveErr) throw new Error(`retryTarget resolve: ${resolveErr.message}`);

  // 5. Fresh post+targets view (owner-checked again inside).
  return getPostWithTargets(userId, target.post_id);
}

// Re-export the mutation errors retry callers may also see (none thrown here today,
// but kept for a stable surface should ownership delegate later).
export { OwnershipError, PostNotFoundError };
