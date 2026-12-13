import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveRepliesAccount } from '@/lib/replies/server';
import type { ResolvedServerUser } from '@/lib/services/supabase-server';
import { selectInboxTargets, selectPostRows } from '@/lib/replies/store';
import { isSimulatedXPostId, isXSendDisabled } from '@/lib/services/x-publish-mode';
import { weightedLength } from '@/lib/platforms/weighted';
import { ensureReplyConversation } from './conversations';
import { resolveComposerXLength } from './x-length';
import { buildComposerPublishPreview } from './publish-preview';
import { publishComposerDraft } from './publish';
import { selectOwnReplyTargets } from './reply-conversation';

export interface InlineReplyInput {
  userId: string;
  workspaceId: string;
  projectId: string;
  targetPostId: string;
  text: string;
  imageUploadId?: string;
   
  gifUrl?: string | null;
  idempotencyKey: string;
}

const refusal = (error: string, status = 409) => Response.json({ error }, { status });

/** Replay is resolved before any fresh-send checks, preview, tier read or publication claim. */
async function existingReplyOutcome(admin: SupabaseClient, input: InlineReplyInput, postId: string): Promise<Response | null> {
  const { data: post, error: postError } = await admin.from('posts').select('id')
    .eq('id', postId).eq('author_id', input.userId).eq('workspace_id', input.workspaceId).eq('project_id', input.projectId).maybeSingle();
  if (postError) throw postError;
  if (!post) return refusal('draft_not_found', 404);
  const { data, error } = await admin.from('post_targets')
    .select('status,remote_post_id,permalink,dispatch_state,error_code').eq('post_id', post.id).eq('platform', 'x').maybeSingle();
  if (error) throw error;
  if (!data) return null;
  if (data.status === 'published') {
    if (!data.remote_post_id) return refusal('publish_outcome_unknown');
    return Response.json({ status: 'published', replyPostId: data.remote_post_id, permalink: data.permalink ?? null, simulated: isSimulatedXPostId(data.remote_post_id) });
  }
  if (data.dispatch_state || data.error_code === 'publish_outcome_unknown') return refusal('publish_outcome_unknown');
  if (data.status === 'queued' || data.status === 'publishing') return refusal('in_progress');
  return refusal(data.error_code || 'publish_failed');
}

export async function sendInlineReply(input: InlineReplyInput, verifiedUser?: ResolvedServerUser): Promise<Response> {
  if (isXSendDisabled()) return refusal('x_send_disabled');
  const admin = createAdminSupabase();
  const { data: existing, error: readError } = await admin.from('project_chat_turns')
    .select('id,post_id,workspace_id,project_id,user_reply_abandoned_at').eq('user_id', input.userId)
    .eq('user_reply_idempotency_key', input.idempotencyKey).maybeSingle();
  if (readError) throw readError;
  if (existing) {
    if (existing.workspace_id !== input.workspaceId || existing.project_id !== input.projectId) return refusal('invalid_body', 400);
    if (existing.user_reply_abandoned_at) return refusal('reply_abandoned');
    const replay = await existingReplyOutcome(admin, input, existing.post_id);
    if (replay) return replay;
  }

  let turnId: string;
  let postId: string;
  if (existing) {
    turnId = existing.id;
    postId = existing.post_id;
  } else {
    const resolution = await resolveRepliesAccount(verifiedUser);
    if (resolution.kind !== 'connected' || resolution.account.userId !== input.userId || resolution.account.workspaceId !== input.workspaceId) {
      return refusal('reply_account_unavailable');
    }
    const [targets, posts] = await Promise.all([
      selectInboxTargets(admin, resolution.account, ['mine', 'other', 'unresolved'], [input.targetPostId]),
      selectPostRows(admin, resolution.account, [input.targetPostId]),
    ]);
    const target = targets.find((row) => row.x_post_id === input.targetPostId);
    if (target) {
      if (posts.get(input.targetPostId)?.availability !== 'available') return refusal('reply_target_unavailable');
      if (target.eligibility !== 'allowed') return refusal('reply_target_blocked');
    } else {
      try {
        const own = await selectOwnReplyTargets(admin, resolution.account, [input.targetPostId]);
        if (!own.has(input.targetPostId)) return refusal('reply_target_unavailable');
      } catch { return refusal('reply_target_unavailable'); }
    }
    const length = await resolveComposerXLength(input.workspaceId);
    if (!length.connected) return refusal('reply_account_unavailable');
    if (weightedLength('x', input.text) > length.charLimit) return refusal('text_too_long', 413);
    const conversation = await ensureReplyConversation({ ...input, verifiedUser }, input.targetPostId);
    const { data: draft, error } = await admin.rpc('create_user_reply_draft', {
      p_user_id: input.userId, p_workspace_id: input.workspaceId, p_project_id: input.projectId,
      p_conversation_id: conversation.conversationId, p_text: input.text,
      p_image_asset_id: input.imageUploadId ?? null, p_reply_idempotency_key: input.idempotencyKey,
      p_gif_url: input.gifUrl ?? null,
    });
    if (error) {
      if (error.message.includes('invalid_image')) return refusal('invalid_image', 400);
      if (error.message.includes('invalid_gif')) return refusal('invalid_gif', 400);
      if (error.message.includes('reply_send_in_flight')) return refusal('reply_send_in_flight');
      if (error.message.includes('reply_already_answered')) return refusal('reply_already_answered');
      throw error;
    }
    turnId = draft.turnId;
    postId = draft.postId;
    // The RPC serializes same-key creation. A concurrent caller may already have claimed it.
    const replay = await existingReplyOutcome(admin, input, postId);
    if (replay) return replay;
  }
  const preview = await buildComposerPublishPreview({ ...input, turnId, verifiedUser });
  if (!preview.ok) {
    const replay = await existingReplyOutcome(admin, input, postId);
    return replay ?? preview;
  }
  const body = await preview.json() as { previewId: string };
  const result = await publishComposerDraft({ ...input, turnId, previewId: body.previewId, verifiedUser });
  // A racing same-key caller may have completed after our pre-claim read.
  const outcome = await existingReplyOutcome(admin, input, postId);
  if (outcome) return outcome;
  return refusal(result.status === 'failed' ? result.error : result.status === 'published' ? 'publish_outcome_unknown' : result.status);
}
