import type { ResolvedServerUser } from '@/lib/services/supabase-server';
import { z } from 'zod';

export const POST_IMAGE_LIMIT = 4;
export const POST_IMAGE_BYTES = 5_000_000;
export const POST_IMAGE_PIXELS = 40_000_000;
export const POST_IMAGE_BUCKET = 'post-images';
export const POST_IMAGE_INPUT_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'] as const;
export const POST_IMAGE_ACCEPT = POST_IMAGE_INPUT_MIMES.join(',');
export const postImageAltSchema = z.string().refine((value) => [...value].length <= 1000, 'Image description must be at most 1000 characters.');
export const postImageSelectionSchema = z.array(z.object({ assetId: z.string().uuid(), alt: postImageAltSchema.default('') }).strict()).max(POST_IMAGE_LIMIT).refine((items) => new Set(items.map((item) => item.assetId)).size === items.length, 'Duplicate image.');
export type PostImageSelection = z.infer<typeof postImageSelectionSchema>;
 
export type PostImageScope = { userId: string; workspaceId: string; projectId: string; verifiedUser?: ResolvedServerUser };
export type PostImageAddress = { conversationId: string; postId?: string; revision?: number };
export type PostImage = {
  assetId: string;
  uploadId: string;
  state: 'pending' | 'error' | 'ready';
  error: string | null;
  bytes: number;
  width: number | null;
  height: number | null;
  alt: string;
  previewUrl: string | null;
};
export type PostImageSnapshot = { revision: number; images: PostImage[]; writable: boolean };
/** Durable, server-produced descriptors only. Never accepts a URL or a client object path. */
export type FrozenPostImage = {
  assetId: string;
  sha256: string;
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  bytes: number;
  alt: string;
};
const IMAGE_ERRORS: Record<string, string> = {
  image_limit: 'A Post can contain up to 4 photos.',
  image_too_large: 'Each photo must be at most 5 MB.',
  image_pixels: 'Choose a photo with at most 40 million pixels.',
  image_animated: 'Choose a still photo, not an animation or a multi-page image.',
  image_unsupported: 'Choose a JPEG, PNG or WebP photo. You can use the file picker to choose another format.',
  image_invalid: 'This file could not be read as a photo.',
  image_mime: 'The photo contents do not match its file type.',
  image_snapshot_changed: 'The photos changed. Try again with the current Post.',
  image_not_ready: 'Finish uploading or remove the unavailable photo before publishing.',
  image_referenced: 'This photo is still used in a Post or draft.',
  image_cancelled: 'This upload was removed.',
  image_alt: 'Image descriptions must be at most 1000 characters.',
  image_upload_incomplete: 'The photo upload was interrupted. Retry the upload or remove it.',
  image_decoder_unavailable: 'Photo processing is temporarily unavailable. Try again.',
};
export const postImageErrorMessage = (code: string): string => IMAGE_ERRORS[code] ?? 'The photo could not be saved. Try again.';
