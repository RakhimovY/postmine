import { z } from 'zod';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { resolveActiveProject } from '@/lib/projects/active-server';
import { POST_IMAGE_BYTES, POST_IMAGE_INPUT_MIMES, postImageSelectionSchema, postImageErrorMessage } from '@/lib/post-images';
import { allocateComposerPartImages, allocatePostImages, cleanupPostImages, finalizePostImage, readComposerPartImages, readPostImages, replaceComposerPartImage, replacePostImages, retryComposerPartImage, retryPostImage } from '@/lib/services/post-images';
import { PostImageError } from '@/lib/services/post-image-decoder';
import { ComposerDraftError, finalizeComposerPhoto } from '@/lib/composer-drafts/service';

const address = z.object({ projectId: z.string().uuid(), conversationId: z.string().uuid(), postId: z.string().uuid().optional(), revision: z.number().int().nonnegative().optional() });
const upload = z.object({ uploadId: z.string().uuid(), mime: z.enum(POST_IMAGE_INPUT_MIMES), bytes: z.number().int().min(1).max(POST_IMAGE_BYTES) }).strict();
const requestSchema = z.discriminatedUnion('action', [
  

  address.extend({ action: z.literal('read'), unpinned: z.literal(true).optional() }).strict(),
  address.extend({ action: z.literal('allocate'), mediaRevision: z.number().int().nonnegative().optional(), uploads: z.array(upload).min(1).max(4) }).strict(),
  z.object({ action: z.enum(['finalize', 'retry']), projectId: z.string().uuid(), uploadId: z.string().uuid() }).strict(),
  address.extend({ action: z.literal('replace'), mediaRevision: z.number().int().nonnegative(), images: postImageSelectionSchema }).strict(),
]);



const part = { draftId: z.string().uuid(), partId: z.string().uuid() };
const composerRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('read'), ...part }).strict(),
  z.object({ action: z.literal('allocate'), ...part, uploads: z.array(upload).min(1).max(4) }).strict(),
  z.object({ action: z.literal('replace'), ...part, assetId: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), upload }).strict(),
  z.object({ action: z.enum(['finalize', 'retry']), ...part, uploadId: z.string().uuid() }).strict(),
]);

/** Media exclusivity refusals are the caller's request, not a conflict with a moved snapshot. */
const BAD_REQUEST_CODES: Readonly<Record<string, true>> = { photos_with_gif: true, photos_with_poll: true };
const COMPOSER_MESSAGES: Readonly<Record<string, string>> = {
  photos_with_gif: "A post with a GIF can't include other media.",
  photos_with_poll: "A post with a poll can't include media.",
  // A scheduled entry's re-freeze failed: the upload was cancelled, the original kept (409).
  image_not_applied: "The photo wasn't applied. Try again.",
};

const INVALID = { error: 'invalid_image_request', message: 'Choose up to 4 JPEG, PNG or WebP photos, each at most 5 MB.' };

function imageErrorResponse(error: unknown): Response {
  const code = error instanceof PostImageError ? error.code : 'image_storage_unavailable';
  const notFound = error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError || /not_found$/.test(code);
  const unavailable = code === 'image_storage_unavailable' || code === 'image_decoder_unavailable';
  const status = notFound ? 404 : BAD_REQUEST_CODES[code] ? 400 : unavailable ? 503 : 409;
  return Response.json({ error: notFound ? 'image_not_found' : code, message: COMPOSER_MESSAGES[code] ?? postImageErrorMessage(code) }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

/** Only small metadata crosses Vercel; input and scoped preview bytes travel directly through private Storage. */
export async function POST(request: Request) {
  const { user, response: authResponse } = await resolveExtensionRequestAuth(request);
  if (authResponse) return authResponse;
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const raw: unknown = await request.json().catch(() => null);
  if (raw && typeof raw === 'object' && 'draftId' in raw) {
    const composer = composerRequestSchema.safeParse(raw);
    if (!composer.success) return Response.json(INVALID, { status: 400 });
    const body = composer.data;
    try {
      const scope = { ...await resolveActiveProject(user.id), userId: user.id };
      const owner = { postId: body.draftId, partId: body.partId };
      let result: unknown;
      switch (body.action) {
        case 'allocate': result = await allocateComposerPartImages(scope, owner, body.uploads); break;
        case 'replace': result = await replaceComposerPartImage(scope, owner, body.assetId, body.expectedRevision, body.upload); break;
        case 'read': result = await readComposerPartImages(scope, owner); break;
        case 'finalize':
          await finalizeComposerPhoto(scope, owner, body.uploadId);
          result = await readComposerPartImages(scope, owner);
          break;
        case 'retry': result = await retryComposerPartImage(scope, owner, body.uploadId); break;
      }
      return Response.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) {
      if (error instanceof ComposerDraftError) return Response.json({ error: error.code, ...error.body }, { status: error.status, headers: { 'Cache-Control': 'private, no-store' } });
      return imageErrorResponse(error);
    }
  }
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return Response.json(INVALID, { status: 400 });
  const body = parsed.data;
  // A post read/write must carry its revision unless it explicitly asks for the unpinned read.
  const unpinnedRead = body.action === 'read' && body.unpinned === true;
  if ('revision' in body && body.postId && body.revision === undefined && !unpinnedRead) return Response.json({ error: 'image_snapshot_changed', message: postImageErrorMessage('image_snapshot_changed') }, { status: 409 });
  try {
    const scope = { ...await resolveProject(user.id, body.projectId), userId: user.id, verifiedUser: user };
    let result: unknown;
    switch (body.action) {
      case 'allocate': result = { uploads: await allocatePostImages(scope, body, body.uploads) }; break;
      case 'read': if (!unpinnedRead) await cleanupPostImages(scope); result = await readPostImages(scope, body); break;
      case 'replace': result = await replacePostImages(scope, body, body.mediaRevision, body.images); break;
      case 'finalize': await finalizePostImage(scope, body.uploadId); result = { ok: true }; break;
      case 'retry': result = await retryPostImage(scope, body.uploadId); break;
    }
    return Response.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return imageErrorResponse(error);
  }
}
