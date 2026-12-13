import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { isXSendDisabled } from '@/lib/services/x-publish-mode';
import { readPostImages } from '@/lib/services/post-images';
import type { ResolvedServerUser } from '@/lib/services/supabase-server';
import { postImageErrorMessage } from '@/lib/post-images';
import type { SocialAccountRow, TargetPayload } from '@/lib/platforms/types';
import { composeX } from '@/lib/platforms/x/links';
import { withProductLinkPolicy } from '@/lib/platforms/x/product-link';
import { productLinkEnabled } from '@/lib/dashboard-flags';
import { xAdapter } from '@/lib/platforms/x';
import { publicMediaUrl } from '@/lib/media';
import { clearDisabledProductLink } from '@/lib/services/post-link';
import {
  checkReplyPublishIntent,
  frozenReplyPublicationIntent,
  readComposerReplyBinding,
} from '@/lib/composer/reply-conversation';
import { frozenPublicationIntent } from '@/lib/posts/schedule-intent';

import { abandonNativeReply } from './native-reply-recovery';

export async function buildComposerPublishPreview(input: { userId: string; workspaceId: string; projectId: string; turnId: string; verifiedUser?: ResolvedServerUser }): Promise<Response> {
  if (isXSendDisabled()) return Response.json({ error: 'x_send_disabled' }, { status: 409 });
  const admin = createAdminSupabase();
  const { data, error } = await admin.from('project_chat_turns')
    .select('authored_by,user_reply_idempotency_key,user_reply_abandoned_at')
    .eq('id', input.turnId).eq('user_id', input.userId).eq('workspace_id', input.workspaceId)
    .eq('project_id', input.projectId).maybeSingle();
  if (error) throw error;
  if (data?.user_reply_abandoned_at) return Response.json({ error: 'reply_abandoned' }, { status: 409 });
  const response = await buildComposerPublishPreviewAttempt(input);
  if (!response.ok && response.status < 500 && data?.authored_by === 'user' && data.user_reply_idempotency_key) {
    await abandonNativeReply(input, admin);
  }
  return response;
}

async function buildComposerPublishPreviewAttempt(input: Parameters<typeof buildComposerPublishPreview>[0]): Promise<Response> {
  const project = { workspaceId: input.workspaceId, projectId: input.projectId };
     
    // whose project lost its URL still previews and publishes its main post.
    await clearDisabledProductLink({ ...project, userId: input.userId }, { sourceTurnId: input.turnId });
    const admin = createAdminSupabase();
    const { data, error } = await admin.rpc('preview_composer_publication', {
      p_user_id: input.userId, p_workspace_id: project.workspaceId, p_project_id: project.projectId,
      p_turn_id: input.turnId,
    }).single();
    if (error) {
      const code = ['not_connected', 'token_expired', 'image_not_ready', 'draft_snapshot_changed', 'project_url_missing', 'publish_preview_changed'].find((candidate) => error.message.includes(candidate));
      if (!code) throw error;
      const message = code === 'image_not_ready'
        ? postImageErrorMessage(code)
        : code === 'project_url_missing'
          ? 'Add a project URL or remove the link before publishing.'
          : 'The Post changed or cannot be published. Review the current Post.';
      return Response.json({ error: code, message }, { status: 409 });
    }
    const preview = data as { id: string; post_id: string; draft_revision: number; media_revision: number; account_id: string; payload: TargetPayload; product_link_revision: number; product_link_url: string | null };
    const { data: account, error: accountError } = await admin.from('social_accounts').select('*').eq('id', preview.account_id).eq('workspace_id', project.workspaceId).single();
    const { data: post, error: postError } = await admin.from('posts').select('conversation_id,reply_gif_url').eq('id', preview.post_id).eq('author_id', input.userId).eq('project_id', project.projectId).single();
    if (accountError || postError) throw accountError ?? postError;
    if (!post?.conversation_id) return Response.json({ error: 'publish_preview_changed' }, { status: 409 });
    

    const replyBinding = await readComposerReplyBinding(admin, {
      userId: input.userId,
      workspaceId: project.workspaceId,
      projectId: project.projectId,
      conversationId: post.conversation_id,
    });
    if (replyBinding) {
      const { data: existingTarget } = await admin.from('post_targets').select('id').eq('post_id', preview.post_id).limit(1).maybeSingle();
      if (existingTarget) {
        // Retry preview: the payload IS the frozen target payload. It is validated, never
        // rewritten - an absent or conflicting intent on a reply-owned target refuses.
        const check = checkReplyPublishIntent({ binding: replyBinding, payloadIntent: frozenPublicationIntent(preview.payload) });
        if (!check.ok) {
          return Response.json({ error: check.reason }, { status: 409 });
        }
      } else {
         
        const payload: TargetPayload = { ...preview.payload, publicationIntent: frozenReplyPublicationIntent(replyBinding),
          ...(post.reply_gif_url ? { gif: { url: post.reply_gif_url } } : {}) };
        const { data: injected } = await admin.from('composer_publish_previews')
          .update({ payload })
          .eq('id', preview.id)
          .eq('user_id', input.userId)
          .eq('workspace_id', project.workspaceId)
          .select('id');
        if (!injected || injected.length !== 1) return Response.json({ error: 'publish_preview_changed' }, { status: 409 });
        preview.payload = payload;
      }
    }
    const images = await readPostImages({ ...project, userId: input.userId, verifiedUser: input.verifiedUser }, { conversationId: post.conversation_id, postId: preview.post_id, revision: preview.draft_revision });
    if (images.revision !== preview.media_revision) return Response.json({ error: 'publish_preview_changed' }, { status: 409 });
     
    // no product-link reply, even when the frozen payload still carries one.
    const productLinkUrl = productLinkEnabled() ? preview.product_link_url : null;
    const plan = composeX(withProductLinkPolicy(preview.payload));
    return Response.json({ previewId: preview.id, postId: preview.post_id, revision: preview.draft_revision, mediaRevision: preview.media_revision, productLinkRevision: preview.product_link_revision, productLink: { included: productLinkUrl !== null, url: productLinkUrl }, account: account.account_ref, body: plan.bodyUnits, reply: plan.replyText, images: images.images, legacyMediaUrls: (preview.payload.mediaPaths ?? []).filter(Boolean).map(publicMediaUrl), blockers: xAdapter.validate(preview.payload, account as SocialAccountRow) }, { headers: { 'Cache-Control': 'private, no-store' } });

}
