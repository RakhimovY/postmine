


import type { SupabaseClient } from '@supabase/supabase-js';
import { composerReplySourceSchema, type ComposerReplySource } from './attachments';
import type { PublicationIntent } from '@/lib/posts/schedule-wire';
import { getOwnPostsByIds, InvalidOwnPostsQuery } from '@/lib/x-analytics/store';

export type { ComposerReplySource };

// ─── durable binding ─────────────────────────────────────────────────────────────



export async function readComposerReplyBinding(
  admin: Pick<SupabaseClient, 'from'>,
  scope: { userId: string; workspaceId: string; projectId: string; conversationId: string },
): Promise<ComposerReplySource | null> {
  const { data, error } = await admin.from('composer_conversations')
    .select('input_state')
    .eq('id', scope.conversationId)
    .eq('user_id', scope.userId)
    .eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId)
    .maybeSingle();
  if (error) throw new Error(`composer reply binding read failed: ${error.message}`);
  const raw = (data?.input_state ?? null) as { replySource?: unknown } | null;
  const parsed = composerReplySourceSchema.nullable().safeParse(raw?.replySource ?? null);
  return parsed.success ? parsed.data : null;
}



export async function selectOwnReplyTargets(
  admin: Pick<SupabaseClient, 'from'>,
  account: { workspaceId: string; xAccountId: string },
  postIds: string[],
): Promise<Set<string>> {
  if (postIds.length < 1 || postIds.length > 100 || postIds.some((id) => !/^\d{1,20}$/.test(id))) {
    throw new InvalidOwnPostsQuery('invalid post ids');
  }
  const ids = [...new Set(postIds)];
  const [published, collected] = await Promise.all([
    admin.from('post_targets')
      .select('remote_post_id,posts!inner(workspace_id),social_accounts!inner(workspace_id,meta,disconnected_at)')
      .eq('status', 'published').eq('platform', 'x').in('remote_post_id', ids)
      .eq('posts.workspace_id', account.workspaceId)
      .eq('social_accounts.workspace_id', account.workspaceId)
      .eq('social_accounts.meta->>xUserId', account.xAccountId)
      .eq('social_accounts.platform', 'x')
      .is('social_accounts.disconnected_at', null),
    getOwnPostsByIds({ workspaceId: account.workspaceId, xUserId: account.xAccountId, postIds: ids }),
  ]);
  if (published.error) throw new Error(`own reply target read failed: ${published.error.message}`);
  const owned = new Set(collected.map((post) => post.postId));
  for (const row of published.data ?? []) if (row.remote_post_id) owned.add(row.remote_post_id);
  return owned;
}



 

/**
 * The ONLY source of a reply publication intent: the conversation binding. Model output,
 * drafts and client payloads are not inputs, so a generated answer cannot change the
 * frozen `{kind: "reply", targetPostId}`. The preview route freezes this value into the
 * approved payload; the claim RPC copies it into `post_targets` atomically with the
 * account and the approved text/draft revision.
 */
export function frozenReplyPublicationIntent(binding: ComposerReplySource): PublicationIntent {
  return { kind: 'reply', targetPostId: binding.targetPostId, ...(binding.targetKind ? { targetKind: binding.targetKind } : {}) };
}

export type ReplyIntentCheck =
  | { ok: true; intent: PublicationIntent }
  | { ok: false; reason: 'reply_intent_missing' | 'reply_intent_conflict' };



export function checkReplyPublishIntent(input: {
  binding: ComposerReplySource | null;
  payloadIntent: PublicationIntent | null;
}): ReplyIntentCheck {
  if (!input.binding) {
    return { ok: true, intent: input.payloadIntent ?? { kind: 'standalone' } };
  }
  if (!input.payloadIntent || input.payloadIntent.kind !== 'reply') {
    return { ok: false, reason: 'reply_intent_missing' };
  }
  if (input.payloadIntent.targetPostId !== input.binding.targetPostId) {
    return { ok: false, reason: 'reply_intent_conflict' };
  }
  if ((input.payloadIntent.targetKind ?? 'inbox') !== (input.binding.targetKind ?? 'inbox')) {
    return { ok: false, reason: 'reply_intent_conflict' };
  }
  return { ok: true, intent: input.payloadIntent };
}
