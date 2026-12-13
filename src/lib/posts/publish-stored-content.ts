/** Canonical posts/post_targets publication for stored composer content. */

import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { isXSendDisabled } from '@/lib/services/x-publish-mode';
import { readComposerReplyBinding } from '@/lib/composer/reply-conversation';
import { abandonNativeReplyForPost } from '@/lib/composer/native-reply-recovery';
import { frozenPublicationIntent } from '@/lib/posts/schedule-intent';
import { runTarget, type PostRow, type PostTargetRow } from '@/lib/publish-core';
import type { Platform, SocialAccountRow } from '@/lib/platforms/types';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  NoActiveAccountError,
  RetryAccountIdentityUnprovenError,
  RetryDifferentXAccountError,
  RetryNotEligibleError,
  retryTarget as retryPostTarget,
} from '@/lib/posts/retry';
import type { PostWithTargets } from '@/lib/posts/mutations';

const PUBLISHING_STALE_MS = 10 * 60 * 1000;

async function loadAccount(
  workspaceId: string,
  platform: Platform,
): Promise<SocialAccountRow | null> {
  const { data } = await createAdminSupabase()
    .from('social_accounts')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('platform', platform)
    .is('disconnected_at', null)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  return (data as SocialAccountRow | null) ?? null;
}

export type PublishStoredResult =
  | { status: 'published'; url: string | null; publishedAt?: string }
   
  // Manual Retry (resume via segment_state) instead of re-sending the post from scratch.
  | { status: 'failed'; error: string; targetId?: string }
  | { status: 'not_connected' }
  | { status: 'token_expired'; targetId?: string }
  | { status: 'account_identity_unproven'; targetId: string }
  | { status: 'different_x_account'; targetId: string };



export function classifyPublishOutcome(
  row: { status?: string | null; permalink?: string | null; published_at?: string | null; error_code?: string | null; error_message?: string | null } | null,
): { status: 'published'; url: string | null; publishedAt?: string } | { status: 'failed'; error: string } | { status: 'token_expired' } {
  if (row?.status === 'published') {
    return {
      status: 'published',
      url: (row.permalink as string | null) ?? null,
      ...(row.published_at ? { publishedAt: row.published_at } : {}),
    };
  }
  const code = String(row?.error_code ?? '');
  const msg = String(row?.error_message ?? '');
  if (code === 'auth' || code === 'expired' || /expired|reconnect|401/i.test(msg)) {
    return { status: 'token_expired' };
  }
  return { status: 'failed', error: code || msg || 'publish_failed' };
}

/**
 * The guarded result adds 'in_progress': a CONCURRENT publish request lost the idempotency
 * claim and another request is mid-flight, so this one did NOT publish (and there is no
 * outcome yet). The route maps it to a 409; the common REPLAY case (already posted) resolves
 * to 'published' with the stored URL instead.
 */
export type GuardedPublishResult = PublishStoredResult | { status: 'in_progress' };

export const X_SEND_REFUSAL = { status: 'failed', error: 'x_send_disabled' } as const;

type PublishContentArgs = {
  workspaceId: string;
  projectId: string;
  userId: string;
  platform: Platform;
  sourceChatTurnId: string;
  previewId: string;
};


type BoundTargetRow = {
  id: string;
  status: string | null;
  permalink: string | null;
  error_code: string | null;
  error_message: string | null;
  published_at: string | null;
  updated_at: string;
  dispatch_state: PostTargetRow['dispatch_state'];
};

type BoundPostRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  status: string;
  created_at: string;
  updated_at: string;
  source_chat_turn_id: string | null;
  post_targets: BoundTargetRow[];
};

export type PublishStoredContentDeps = {
  now: () => Date;
  runTarget: typeof runTarget;
  retryTarget: (userId: string, targetId: string, run: typeof runTarget) => Promise<PostWithTargets>;
};

 
type PublishAddress = { sourceChatTurnId: string } | { postId: string };

async function readBoundPublish(
  admin: SupabaseClient,
  workspaceId: string,
  projectId: string,
  address: PublishAddress,
): Promise<BoundPostRow | null> {
  let postId: string | null = 'postId' in address ? address.postId : null;
  if (!('postId' in address)) {
    const { data: turn, error: turnError } = await admin.from('project_chat_turns').select('post_id')
      .eq('id', address.sourceChatTurnId).eq('workspace_id', workspaceId).eq('project_id', projectId).maybeSingle();
    if (turnError) throw new Error(`composer publish identity read failed: ${turnError.message}`);
    postId = turn?.post_id ?? null;
  }
  const query = admin.from('posts')
    .select('id,workspace_id,project_id,status,created_at,updated_at,source_chat_turn_id,post_targets(id,status,permalink,published_at,error_code,error_message,updated_at,dispatch_state)')
    .eq('workspace_id', workspaceId).eq('project_id', projectId);
  const { data, error } = await (postId
    ? query.eq('id', postId)
    : query.eq('source_chat_turn_id', 'sourceChatTurnId' in address ? address.sourceChatTurnId : '')).maybeSingle();
  if (error) throw new Error(`composer publish binding read failed: ${error.message}`);
  return data ? data as unknown as BoundPostRow : null;
}

function targetOutcome(target: BoundTargetRow): GuardedPublishResult {
  const outcome = classifyPublishOutcome(target);
  return outcome.status === 'published' ? outcome : { ...outcome, targetId: target.id };
}

function retryOutcome(post: PostWithTargets, targetId: string): GuardedPublishResult {
  const target = post.targets.find((candidate) => candidate.id === targetId);
  if (!target) return { status: 'failed', error: 'publish_target_missing', targetId };
  const outcome = classifyPublishOutcome(target);
  return outcome.status === 'published' ? outcome : { ...outcome, targetId };
}

async function retryBoundTarget(input: {
  admin: SupabaseClient;
  workspaceId: string;
  projectId: string;
  address: PublishAddress;
  userId: string;
  targetId: string;
  deps: PublishStoredContentDeps;
}): Promise<GuardedPublishResult> {
  try {
    return retryOutcome(
      await input.deps.retryTarget(input.userId, input.targetId, input.deps.runTarget),
      input.targetId,
    );
  } catch (error) {
    if (error instanceof NoActiveAccountError) {
      return { status: 'token_expired', targetId: input.targetId };
    }
    if (error instanceof RetryAccountIdentityUnprovenError) {
      return { status: 'account_identity_unproven', targetId: input.targetId };
    }
    if (error instanceof RetryDifferentXAccountError) {
      return { status: 'different_x_account', targetId: input.targetId };
    }
    if (error instanceof RetryNotEligibleError) {
      const current = await readBoundPublish(input.admin, input.workspaceId, input.projectId, input.address);
      const target = current?.post_targets[0] ?? null;
      if (!target) return { status: 'failed', error: 'publish_target_missing', targetId: input.targetId };
      if (target.status === 'published') return targetOutcome(target);
      if (target.dispatch_state) return { status: 'failed', error: 'publish_outcome_unknown', targetId: target.id };
      if (target.status === 'publishing' || target.status === 'queued') return { status: 'in_progress' };
      return { status: 'failed', error: 'retry_target_not_eligible', targetId: target.id };
    }
    throw error;
  }
}

async function resolveBoundPublish(input: {
  admin: SupabaseClient;
  workspaceId: string;
  projectId: string;
  address: PublishAddress;
  userId: string;
  bound: BoundPostRow;
  deps: PublishStoredContentDeps;
}): Promise<GuardedPublishResult | null> {
  if ('sourceChatTurnId' in input.address && input.bound.source_chat_turn_id !== input.address.sourceChatTurnId) {
    return { status: 'failed', error: 'draft_snapshot_changed' };
  }
  const target = input.bound.post_targets[0] ?? null;
  if (!target) {
    if (input.bound.status === 'draft') return null;
    const staleBefore = input.deps.now().getTime() - PUBLISHING_STALE_MS;
    return Date.parse(input.bound.created_at) <= staleBefore ? null : { status: 'in_progress' };
  }
  if (target.status === 'published') return targetOutcome(target);
  if (target.dispatch_state) return { status: 'failed', error: 'publish_outcome_unknown', targetId: target.id };
  // Native replay is observation only. Neither a repeated preview nor a stale projection
  // is consent to resume a quota-blocked/held generation; use the explicit Retry endpoint.
  const native = await input.admin.from('billing_native_dispatches').select('id')
    .eq('target_id', target.id).order('generation', { ascending: false }).limit(1).maybeSingle();
  if (native.error) throw new Error('native dispatch replay read failed');
  if (native.data) {
    if (target.status === 'failed' || target.status === 'skipped') {
      return targetOutcome(target);
    }
    return { status: 'in_progress' };
  }
  if (target.status === 'failed' || target.status === 'skipped') {
    return retryBoundTarget({ ...input, targetId: target.id });
  }
  if (target.status !== 'publishing' && target.status !== 'queued') return { status: 'in_progress' };

  const staleBefore = new Date(input.deps.now().getTime() - PUBLISHING_STALE_MS).toISOString();
  if (Date.parse(target.updated_at) > Date.parse(staleBefore)) return { status: 'in_progress' };

  const { data, error } = await input.admin
    .from('post_targets')
    .update({ status: 'failed', error_code: 'stale_publish', error_message: 'Publish attempt exceeded the recovery window.' })
    .eq('id', target.id)
    .in('status', ['publishing', 'queued'])
    .lte('updated_at', staleBefore)
    .select('id');
  if (error) throw new Error(`composer stale publish recovery failed: ${error.message}`);
  if ((data as { id: string }[] | null)?.length) {
    return retryBoundTarget({ ...input, targetId: target.id });
  }

  const current = await readBoundPublish(input.admin, input.workspaceId, input.projectId, input.address);
  const currentTarget = current?.post_targets[0] ?? null;
  if (!currentTarget) return { status: 'in_progress' };
  if (currentTarget.status === 'published') return targetOutcome(currentTarget);
  if (currentTarget.status === 'failed' || currentTarget.status === 'skipped') {
    return retryBoundTarget({ ...input, targetId: currentTarget.id });
  }
  return { status: 'in_progress' };
}

export async function publishStoredContent(
  args: PublishContentArgs,
  depOverrides: Partial<PublishStoredContentDeps> = {},
): Promise<GuardedPublishResult> {
  const { workspaceId, projectId, userId, platform, sourceChatTurnId } = args;
  if (platform === 'x' && isXSendDisabled()) return X_SEND_REFUSAL;
  const admin = createAdminSupabase();
  const deps: PublishStoredContentDeps = {
    now: () => new Date(),
    runTarget,
    retryTarget: retryPostTarget,
    ...depOverrides,
  };
  if (!args.previewId) return { status: 'failed', error: 'publish_preview_required' };
   
  // reply-bound is rejected BEFORE the claim RPC, so a scheduled or stale standalone
  // path can neither claim a target nor mutate state. The durable conversation binding
  // is the authority - the client's payload intent (including a forged `standalone`)
  // cannot bypass it; only the frozen reply intent naming the exact bound target passes.
  const { data: dispatchPostRow, error: dispatchPostError } = await admin.from('posts').select('id,conversation_id')
    .eq('workspace_id', workspaceId).eq('project_id', projectId)
    .eq('author_id', userId).eq('source_chat_turn_id', sourceChatTurnId)
    .maybeSingle();
  if (dispatchPostError) return { status: 'failed', error: 'reply_binding_guard_unavailable' };
  if (dispatchPostRow?.conversation_id) {
    const binding = await readComposerReplyBinding(admin, {
      userId,
      workspaceId,
      projectId,
      conversationId: dispatchPostRow.conversation_id,
    });
    if (binding) {
      const { data: dispatchPreview } = await admin.from('composer_publish_previews').select('payload')
        .eq('id', args.previewId).eq('user_id', userId).eq('workspace_id', workspaceId)
        .eq('project_id', projectId).maybeSingle();
      const intent = dispatchPreview ? frozenPublicationIntent(dispatchPreview.payload) : null;
      if (!intent || intent.kind !== 'reply' || intent.targetPostId !== binding.targetPostId) {
        return { status: 'failed', error: 'reply_standalone_rejected' };
      }
    }
  }
  const account = await loadAccount(workspaceId, platform);
  if (!account) return { status: 'not_connected' };
  if (account.status === 'expired') return { status: 'token_expired' };
  const { data, error } = await admin.rpc('claim_composer_publication', {
    p_user_id: userId, p_workspace_id: workspaceId, p_project_id: projectId,
    p_turn_id: sourceChatTurnId, p_preview_id: args.previewId, p_account_id: account.id,
  });
  if (error) {
    const code = ['reply_abandoned', 'reply_send_in_flight', 'reply_already_answered', 'image_not_ready']
      .find((candidate) => error.message.includes(candidate));
    return { status: 'failed', error: code ?? 'publish_preview_changed' };
  }
  if (data?.refused) return { status: 'failed', error: data.refused };
  const claim = data as { target: PostTargetRow; claimed: boolean };
  const address = { sourceChatTurnId };
  const bound = await readBoundPublish(admin, workspaceId, projectId, address);
  if (!bound) return { status: 'failed', error: 'draft_snapshot_changed' };
  if (!claim.claimed) return await resolveBoundPublish({ admin, workspaceId, projectId, address, userId, bound, deps }) ?? { status: 'in_progress' };
  return finishStoredPublication(admin, deps, bound as PostRow, claim.target, account);

}



export async function publishComposerEntry(
  args: { workspaceId: string; projectId: string; userId: string; postId: string; previewId: string },
  depOverrides: Partial<PublishStoredContentDeps> = {},
): Promise<GuardedPublishResult> {
  if (isXSendDisabled()) return X_SEND_REFUSAL;
  const result = await publishComposerEntryAttempt(args, depOverrides);
  if (result.status !== 'published' && result.status !== 'in_progress') {
    await abandonNativeReplyForPost(args);
  }
  return result;
}

async function publishComposerEntryAttempt(
  args: Parameters<typeof publishComposerEntry>[0],
  depOverrides: Partial<PublishStoredContentDeps>,
): Promise<GuardedPublishResult> {
  const { workspaceId, projectId, userId, postId } = args;
  const admin = createAdminSupabase();
  const deps: PublishStoredContentDeps = {
    now: () => new Date(),
    runTarget,
    retryTarget: retryPostTarget,
    ...depOverrides,
  };
  const account = await loadAccount(workspaceId, 'x');
  if (!account) return { status: 'not_connected' };
  if (account.status === 'expired') return { status: 'token_expired' };
  const { data, error } = await admin.rpc('claim_composer_entry_publication', {
    p_user_id: userId, p_workspace_id: workspaceId, p_project_id: projectId,
    p_post_id: postId, p_preview_id: args.previewId, p_account_id: account.id,
  });
  if (error) {
    const code = ['reply_abandoned', 'reply_send_in_flight', 'reply_already_answered', 'image_not_ready', 'not_connected', 'publish_in_progress']
      .find((candidate) => error.message.includes(candidate));
    return { status: 'failed', error: code ?? 'publish_preview_changed' };
  }
  if (data?.refused) return { status: 'failed', error: data.refused };
  const claim = data as { target: PostTargetRow; claimed: boolean };
  const address = { postId };
  const bound = await readBoundPublish(admin, workspaceId, projectId, address);
  if (!bound) return { status: 'failed', error: 'draft_snapshot_changed' };
  if (!claim.claimed) return await resolveBoundPublish({ admin, workspaceId, projectId, address, userId, bound, deps }) ?? { status: 'in_progress' };
  return finishStoredPublication(admin, deps, bound as PostRow, claim.target, account);
}



export async function retryComposerEntry(
  args: { workspaceId: string; projectId: string; userId: string; postId: string },
  depOverrides: Partial<PublishStoredContentDeps> = {},
): Promise<GuardedPublishResult> {
  if (isXSendDisabled()) return X_SEND_REFUSAL;
  const admin = createAdminSupabase();
  const deps: PublishStoredContentDeps = { now: () => new Date(), runTarget, retryTarget: retryPostTarget, ...depOverrides };
  const address = { postId: args.postId };
  const bound = await readBoundPublish(admin, args.workspaceId, args.projectId, address);
  const target = bound?.post_targets[0] ?? null;
  if (!target) return { status: 'failed', error: 'publish_target_missing' };
  if (target.status === 'published') return targetOutcome(target);
  if (target.dispatch_state) return { status: 'failed', error: 'publish_outcome_unknown', targetId: target.id };
  if (target.status !== 'failed' && target.status !== 'skipped') return { status: 'in_progress' };
  return retryBoundTarget({ admin, workspaceId: args.workspaceId, projectId: args.projectId, address, userId: args.userId, targetId: target.id, deps });
}

async function finishStoredPublication(admin: SupabaseClient, deps: PublishStoredContentDeps, post: PostRow, target: PostTargetRow, account: SocialAccountRow): Promise<GuardedPublishResult> {
  try {
    await deps.runTarget(target as PostTargetRow, account, post as PostRow);
  } catch {
    // runTarget writes the terminal status itself; read it back below.
  }

  const { data: done } = await admin
    .from('post_targets')
    .select('status, permalink, published_at, error_code, error_message')
    .eq('id', target.id)
    .single();

  const outcome = classifyPublishOutcome(done);
  if (outcome.status === 'published') {
    // Best-effort: mark the post done so it does not look stuck in the history.
    await admin.from('posts').update({ status: 'done' }).eq('id', post.id);
    return outcome;
  }
  return { ...outcome, targetId: target.id };
}

