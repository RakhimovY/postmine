import { z } from 'zod';
import { attachReviewPhoto, detachReviewPhoto, reviewPhotoOf, type ReviewPhotoSource } from '@/lib/post-studio/review-media';
import { postImageErrorMessage } from '@/lib/post-images';
import { PostImageError } from '@/lib/services/post-image-decoder';
import { listOwnedPhotos, readComposerAssetPreviews } from '@/lib/services/post-images';
import { McpToolError } from './errors';
import { scopeOf } from './photos';
import { tool, type McpCall, type McpToolRegistration } from './tools';
import { writeTool } from './write-tools';




const postId = z.uuid().describe('Review post id from studio_posts_list.');

/** A refused photo write as its MCP error. An unknown storage failure keeps its code and says to try again. */
function refusal(error: unknown): unknown {
  if (!(error instanceof PostImageError)) return error;
  const code = error.code;
  if (code === 'post_not_found') return new McpToolError('not_found', 'That post does not exist or is not yours.', 'Pass a post id from studio_posts_list.');
  if (code === 'post_not_in_review') return new McpToolError('not_in_review', 'Only a post in Review can change its photos.', 'Pass a post id from studio_posts_list that is in review.');
  if (code === 'image_not_found') return new McpToolError('not_found', 'That photo is not one of yours.', 'Pass the path of a photo attached in this chat, or an assetId from studio_posts_list.');
  if (code === 'image_upload_incomplete') return new McpToolError('image_upload_incomplete', postImageErrorMessage(code), 'Attach the photo again in this chat, then retry.');
  if (code === 'image_storage_unavailable') return new McpToolError('unavailable', postImageErrorMessage(code), 'Try again in a minute.');
  return new McpToolError(code, postImageErrorMessage(code), code === 'image_limit' ? 'Remove one with media_detach, then retry.' : 'Use a JPEG, PNG or WebP photo of up to 5 MB.');
}

/** The photo's source: a chat path when given (a model that also sends an assetId means the chat photo), else a media asset id. */
export function photoSourceOf(args: { path?: unknown; assetId?: unknown }): ReviewPhotoSource {
  if (args.path !== undefined) return { kind: 'chat', path: String(args.path) };
  if (args.assetId !== undefined) return { kind: 'media', assetId: String(args.assetId) };
  throw new McpToolError('invalid_arguments', 'Send path (a photo attached in this chat) or assetId (a photo in your media).', 'Send one of them, then retry.');
}

/** The check a media_attach preview runs before its card: the same photo read the attach runs, so a preview refuses what the confirm would. */
export async function checkAttachSource(call: McpCall, args: Record<string, unknown>): Promise<void> {
  const source = photoSourceOf(args);
  await reviewPhotoOf(await scopeOf(call), source).catch((error: unknown) => {
    throw refusal(error);
  });
}

export function mcpMediaTools(call: McpCall): McpToolRegistration[] {
  return [
    tool('media_list', 'Your photos (media), newest first: the photos media_attach takes as assetId. Each has its assetId, createdAt and a short-lived previewUrl. Up to 50 (default 20); nextCursor is the next page. Reads stored data only.', {
      limit: z.number().int().min(1).max(50).default(20),
      cursor: z.string().regex(/^\d{1,6}$/).optional().describe('Cursor from the previous page nextCursor.'),
    }, async ({ limit, cursor }) => {
      const scope = await scopeOf(call);
      const offset = Number(cursor ?? 0);
      const rows = await listOwnedPhotos(scope, offset, limit);
      const page = rows.slice(0, limit);
      const previews = await readComposerAssetPreviews(scope, page.map((photo) => photo.assetId));
      return {
        photos: page.map((photo) => ({ assetId: photo.assetId, createdAt: photo.createdAt, previewUrl: previews[photo.assetId]?.url ?? null })),
        nextCursor: rows.length > limit ? String(offset + limit) : null,
      };
    }),

    writeTool(call, 'media_attach',
      'Attach one photo to a Review post by postId. Give path (a photo attached in this chat) or assetId (a photo in the user\'s media). The photo is copied into the user\'s media. JPEG, PNG or WebP, up to 5 MB; 4 per post. No AI credits.',
      {
        postId,
        path: z.string().min(1).max(512).optional().describe('The path of a photo attached in this chat, as the "Attached photo, path" line gives it. Takes precedence over assetId.'),
        assetId: z.uuid().optional().describe('The id of a photo already in the user\'s media, used only when path is not given.'),
      },
      async ({ postId: id, path, assetId }) => {
        const source = photoSourceOf({ path, assetId });
        const attached = await attachReviewPhoto(await scopeOf(call), id, source).catch((error: unknown) => {
          throw refusal(error);
        });
        return { response: { postId: id, assetId: attached.assetId, imageAssetIds: attached.imageAssetIds }, targetIds: [id] };
      },
      ({ postId: id }) => [id]),

    writeTool(call, 'media_detach',
      'Remove one photo from a Review post, by postId and assetId. No AI credits.',
      { postId, assetId: z.uuid() },
      async ({ postId: id, assetId }) => {
        const imageAssetIds = await detachReviewPhoto(await scopeOf(call), id, assetId).catch((error: unknown) => {
          throw refusal(error);
        });
        return { response: { postId: id, imageAssetIds }, targetIds: [id] };
      },
      ({ postId: id }) => [id]),
  ];
}
