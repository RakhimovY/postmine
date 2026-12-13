import 'server-only';
import type { PostImageScope } from '@/lib/post-images';
import { createAdminSupabase } from '@/lib/services/supabase';
import { ensureComposerConversation } from '@/lib/composer/conversations';
import { copyPhotoIntoMedia, cleanupPostImages, discardUnreferencedPhoto, readOwnedPhoto } from '@/lib/services/post-images';
import { PostImageError } from '@/lib/services/post-image-decoder';
import { CHAT_ATTACHMENT_MEDIA, isOwnAttachmentPath, readAttachmentBytes } from '@/lib/chat/attachments';
import { photoIdsByPost } from './posts';




/** Where an attached photo comes from: a photo the user attached in this chat (its storage path), or a photo already in their media. */
export type ReviewPhotoSource = { kind: 'chat'; path: string } | { kind: 'media'; assetId: string };

const RPC_REFUSAL = /\b(post_not_found|post_not_in_review|image_not_found|image_limit)\b/;

function rpcError(message: string): PostImageError {
  return new PostImageError(RPC_REFUSAL.exec(message)?.[1] ?? 'image_storage_unavailable');
}

/** A chat attachment, read only when its path is the owner's (the chat's own check). Anything else is `image_not_found`. */
async function chatPhoto(userId: string, path: string): Promise<{ bytes: Buffer; mime: string }> {
  const mime = CHAT_ATTACHMENT_MEDIA.find((media) => isOwnAttachmentPath(userId, path, media));
  if (!mime) throw new PostImageError('image_not_found');
  try {
    return { bytes: await readAttachmentBytes(path), mime };
  } catch {
    throw new PostImageError('image_upload_incomplete');
  }
}

/** The photo an attach copies, read and checked (the owner's, and usable). A preview runs the same read, so it refuses what the attach would. */
export function reviewPhotoOf(scope: PostImageScope, source: ReviewPhotoSource): Promise<{ bytes: Buffer; mime: string }> {
  return source.kind === 'chat' ? chatPhoto(scope.userId, source.path) : readOwnedPhoto(scope, source.assetId);
}

/** Attaches one photo to a Review post and returns its copy's id and the post's photos in order. */
export async function attachReviewPhoto(scope: PostImageScope, postId: string, source: ReviewPhotoSource): Promise<{ assetId: string; imageAssetIds: string[] }> {
  const { bytes, mime } = await reviewPhotoOf(scope, source);
  const conversation = await ensureComposerConversation(scope);
  const assetId = await copyPhotoIntoMedia(scope, conversation.conversationId, bytes, mime);
  const { error } = await createAdminSupabase().rpc('studio_post_image_attach', { p_user: scope.userId, p_post: postId, p_asset: assetId });
  if (error) {
    await discardUnreferencedPhoto(scope, assetId);
    throw rpcError(error.message);
  }
  return { assetId, imageAssetIds: (await photoIdsByPost([postId], createAdminSupabase())).get(postId) ?? [] };
}

/** Detaches one photo from a Review post and returns the post's photos in order. The copy is cancelled once nothing holds it. */
export async function detachReviewPhoto(scope: PostImageScope, postId: string, assetId: string): Promise<string[]> {
  const admin = createAdminSupabase();
  const { error } = await admin.rpc('studio_post_image_detach', { p_user: scope.userId, p_post: postId, p_asset: assetId });
  if (error) throw rpcError(error.message);
  await cleanupPostImages(scope);
  return (await photoIdsByPost([postId], admin)).get(postId) ?? [];
}
