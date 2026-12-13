import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { createAdminSupabase } from './supabase';
import { normalizePostImage, PostImageError } from './post-image-decoder';
import { ensureComposerConversation } from '@/lib/composer/conversations';
import { POST_IMAGE_BUCKET, POST_IMAGE_BYTES, POST_IMAGE_INPUT_MIMES, type FrozenPostImage, type PostImage, type PostImageAddress, type PostImageScope, type PostImageSelection, type PostImageSnapshot } from '@/lib/post-images';

type Asset = { id: string; user_id: string; workspace_id: string; project_id: string; conversation_id: string; input_mime: string; input_bytes: number; state: 'pending' | 'normalizing' | 'error' | 'ready' | 'cancelled'; error_code: string | null; mime: FrozenPostImage['mime'] | null; byte_size: number | null; width: number | null; height: number | null; sha256: string | null; cleanup_pending: boolean };
const pathOf = (a: Pick<Asset, 'user_id' | 'project_id' | 'conversation_id' | 'id'>, variant: 'input' | 'normalized') => `${a.user_id}/${a.project_id}/${a.conversation_id}/${a.id}/${variant}`;
const scopedAssets = (scope: PostImageScope) => createAdminSupabase().from('post_image_assets').select('*').eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId);
async function assetOf(scope: PostImageScope, id: string): Promise<Asset> {
  const { data, error } = await scopedAssets(scope).eq('id', id).maybeSingle();
  if (error) throw new PostImageError('image_storage_unavailable');
  if (!data) throw new PostImageError('image_not_found');
  return data as Asset;
}
const rpcScope = (scope: PostImageScope) => ({ p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId });
function rpcError(error: { message: string } | null) {
  if (!error) return;
  const code = /\b(image_[a-z_]+|photos_with_(?:gif|poll)|composer_(?:stale_revision|not_editable)|schedule_(?:claimed|outcome_unknown|revision_conflict|asset_not_ready)|post_not_found|conversation_not_found)\b/.exec(error.message)?.[1];
  throw new PostImageError(code ?? 'image_storage_unavailable');
}

export async function allocatePostImages(scope: PostImageScope, address: PostImageAddress & { mediaRevision?: number }, uploads: Array<{ uploadId: string; mime: string; bytes: number }>) {
  const { error } = await createAdminSupabase().rpc('allocate_post_images', { ...rpcScope(scope), p_conversation_id: address.conversationId, p_uploads: uploads, p_post_id: address.postId ?? null, p_post_revision: address.revision ?? null, p_media_revision: address.mediaRevision ?? null });
  rpcError(error);
  return Promise.all(uploads.map(async ({ uploadId }) => {
    const asset = await assetOf(scope, uploadId);
    return { uploadId, state: asset.state, bucket: POST_IMAGE_BUCKET, path: pathOf(asset, 'input') };
  }));
}

type Normalized = { asset: Asset; token: string; result: { mime: FrozenPostImage['mime']; bytes: number; width: number; height: number; sha256: string } };

/** A failed normalization keeps the immutable input for retry; the live reference owns partial bytes until cancellation. */
async function failNormalization(scope: PostImageScope, asset: Asset, token: string, error: unknown): Promise<never> {
  const code = error instanceof PostImageError ? error.code : 'image_storage_unavailable';
  await createAdminSupabase().from('post_image_assets').update({ state: 'error', normalization_token: null, error_code: code, updated_at: new Date().toISOString() })
    .eq('id', asset.id).eq('state', 'normalizing').eq('normalization_token', token);
  await cleanupPostImages(scope);
  throw new PostImageError(code);
}

/** Input is staging, never a published/previewed object. Retain cleanup metadata on API failure. */
async function removeInput(asset: Asset) {
  const admin = createAdminSupabase();
  const removed = await admin.storage.from(POST_IMAGE_BUCKET).remove([pathOf(asset, 'input')]);
  if (removed.error) await admin.from('post_image_assets').update({ cleanup_pending: true }).eq('id', asset.id);
}

/**
 * Claims the upload's normalization generation and writes its normalized bytes. Resolves null
 * when the asset is already ready (a concurrent finalizer won); the caller commits `ready`.
 */
async function normalizeUpload(scope: PostImageScope, uploadId: string): Promise<Normalized | null> {
  const admin = createAdminSupabase();
  let asset = await assetOf(scope, uploadId);
  if (asset.state === 'cancelled') throw new PostImageError('image_cancelled');
  if (asset.state === 'ready') return null;
  // A retry takes generation ownership without a new object or retention timer.
  const token = randomUUID();
  const { data: claimed, error: claimError } = await admin.from('post_image_assets').update({ state: 'normalizing', normalization_token: token, error_code: null, updated_at: new Date().toISOString() })
    .eq('id', asset.id).neq('state', 'cancelled').neq('state', 'ready').select('id');
  if (claimError) throw new PostImageError('image_storage_unavailable');
  if (!claimed?.length) { asset = await assetOf(scope, uploadId); if (asset.state === 'ready') return null; throw new PostImageError('image_cancelled'); }
  try {
    const { data: source, error } = await admin.storage.from(POST_IMAGE_BUCKET).download(pathOf(asset, 'input'));
    if (error || !source) throw new PostImageError('image_upload_incomplete');
    if (source.size !== asset.input_bytes) throw new PostImageError('image_invalid');
    const normalized = await normalizePostImage(Buffer.from(await source.arrayBuffer()), asset.input_mime);
    const stored = await admin.storage.from(POST_IMAGE_BUCKET).upload(pathOf(asset, 'normalized'), normalized.data, { contentType: normalized.mime, upsert: true, cacheControl: '0' });
    if (stored.error) throw new PostImageError('image_storage_unavailable');
    return { asset, token, result: { mime: normalized.mime, bytes: normalized.bytes, width: normalized.width, height: normalized.height, sha256: normalized.sha256 } };
  } catch (error) {
    // A concurrent finalizer may already have committed the same immutable input.
    if ((await assetOf(scope, uploadId)).state === 'ready') return null;
    return failNormalization(scope, asset, token, error);
  }
}

export async function finalizePostImage(scope: PostImageScope, uploadId: string) {
  const normalized = await normalizeUpload(scope, uploadId);
  if (!normalized) return;
  const { asset, token, result } = normalized;
  try {
    const { data, error: readyError } = await createAdminSupabase().from('post_image_assets').update({ state: 'ready', normalization_token: null, error_code: null, mime: result.mime, byte_size: result.bytes, width: result.width, height: result.height, sha256: result.sha256, updated_at: new Date().toISOString() })
      .eq('id', asset.id).eq('state', 'normalizing').eq('normalization_token', token).select('id');
    if (readyError) throw new PostImageError('image_storage_unavailable');
    if (!data?.length) {
      const winner = await assetOf(scope, uploadId);
      if (winner.state !== 'ready') throw new PostImageError(winner.state === 'cancelled' ? 'image_cancelled' : 'image_not_ready');
    }
  } catch (error) {
    if ((await assetOf(scope, uploadId)).state === 'ready') return;
    await failNormalization(scope, asset, token, error);
  }
  await removeInput(asset);
}

export async function retryPostImage(scope: PostImageScope, id: string) {
  const asset = await assetOf(scope, id);
  if (asset.state === 'cancelled') throw new PostImageError('image_cancelled');
  if (asset.state === 'ready') return { ready: true, bucket: POST_IMAGE_BUCKET, path: pathOf(asset, 'input') };
  const admin = createAdminSupabase();
  const { data, error } = await admin.from('post_image_assets').update({ state: 'pending', error_code: null }).eq('id', id).eq('state', 'error').select('id');
  if (error || !data?.length) throw new PostImageError('image_not_ready');
  return { ready: false, bucket: POST_IMAGE_BUCKET, path: pathOf(asset, 'input') };
}

async function imageProjection(asset: Asset, alt: string): Promise<PostImage> {
  let previewUrl: string | null = null;
  if (asset.state === 'ready') {
    const { data, error } = await createAdminSupabase().storage.from(POST_IMAGE_BUCKET).createSignedUrl(pathOf(asset, 'normalized'), 60);
    if (error) throw new PostImageError('image_storage_unavailable');
    previewUrl = data.signedUrl;
  }
  return { assetId: asset.id, uploadId: asset.id, state: asset.state === 'ready' ? 'ready' : asset.state === 'error' ? 'error' : 'pending', error: asset.error_code, bytes: asset.byte_size ?? asset.input_bytes, width: asset.width, height: asset.height, alt, previewUrl };
}

export async function readPostImages(scope: PostImageScope, address: PostImageAddress): Promise<PostImageSnapshot> {
  const conversation = await ensureComposerConversation(scope, address.conversationId);
  const admin = createAdminSupabase();
  let revision: number;
  let writable = true;
  if (address.postId) {
    const { data, error } = await admin.from('posts').select('media_revision,draft_revision,status').eq('id', address.postId).eq('author_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId).eq('conversation_id', address.conversationId).maybeSingle();
    if (error) throw new PostImageError('image_storage_unavailable');
    if (!data) throw new PostImageError('post_not_found');
    if (address.revision !== undefined && data.draft_revision !== address.revision) throw new PostImageError('image_snapshot_changed');
    revision = data.media_revision;
    writable = data.status === 'draft';
  } else {
    const { data, error } = await admin.from('composer_conversations').select('image_revision').eq('id', conversation.conversationId).single();
    if (error) throw new PostImageError('image_storage_unavailable');
    revision = data.image_revision;
  }
  const query = admin.from('post_image_refs').select('asset_id,alt,ordinal').order('ordinal');
  const { data, error } = await (address.postId ? query.eq('post_id', address.postId) : query.eq('conversation_id', address.conversationId));
  if (error) throw new PostImageError('image_storage_unavailable');
  const images = await Promise.all((data ?? []).map(async (ref) => imageProjection(await assetOf(scope, ref.asset_id), ref.alt)));
  return { revision, images, writable };
}



export async function readPostImagePreviews(scope: PostImageScope, postId: string): Promise<PostImage[]> {
  const admin = createAdminSupabase();
  const { data: post, error: postError } = await admin.from('posts').select('id')
    .eq('id', postId).eq('author_id', scope.userId).eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId).maybeSingle();
  if (postError) throw new PostImageError('image_storage_unavailable');
  if (!post) throw new PostImageError('post_not_found');
  const { data, error } = await admin.from('post_image_refs').select('asset_id,alt,ordinal')
    .eq('post_id', postId).order('ordinal');
  if (error) throw new PostImageError('image_storage_unavailable');
  return Promise.all((data ?? []).map(async (ref) => imageProjection(await assetOf(scope, ref.asset_id), ref.alt)));
}

/**
 * F1b: the composer list's photo previews, one batch per list page. Each id is owner-scoped (`assetOf`: user, workspace and
 * project); an id the caller does not own is omitted, never signed, and so is an asset that is not ready. The URLs are
 * private-bucket signed URLs valid for one hour (the list cache lives for the page). No X call and no new table.
 */
export const COMPOSER_PREVIEW_TTL_SECONDS = 3600;
export async function readComposerAssetPreviews(scope: PostImageScope, assetIds: readonly string[]): Promise<Record<string, { url: string; width: number | null; height: number | null }>> {
  if (assetIds.length === 0) return {};
  // One owner-scoped read for the whole page: unknown, foreign or not-ready ids simply do not come back.
  const { data, error } = await scopedAssets(scope).in('id', [...new Set(assetIds)]).eq('state', 'ready');
  if (error) throw new PostImageError('image_storage_unavailable');
  const ready = (data ?? []) as Asset[];
  if (ready.length === 0) return {};
  const signed = await createAdminSupabase().storage.from(POST_IMAGE_BUCKET).createSignedUrls(ready.map((asset) => pathOf(asset, 'normalized')), COMPOSER_PREVIEW_TTL_SECONDS);
  if (signed.error || !signed.data) throw new PostImageError('image_storage_unavailable');
  const out: Record<string, { url: string; width: number | null; height: number | null }> = {};
  signed.data.forEach((row, index) => {
    const asset = ready[index]!;
    if (row.signedUrl && !row.error) out[asset.id] = { url: row.signedUrl, width: asset.width ?? null, height: asset.height ?? null };
  });
  return out;
}

 
export async function listOwnedPhotos(scope: PostImageScope, offset: number, limit: number): Promise<{ assetId: string; createdAt: string }[]> {
  const { data, error } = await scopedAssets(scope).eq('state', 'ready')
    .order('created_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + limit);
  if (error) throw new PostImageError('image_storage_unavailable');
  return ((data ?? []) as unknown as { id: string; created_at: string }[]).map((row) => ({ assetId: row.id, createdAt: row.created_at }));
}

/** History owns its references; the current Post/input set is never a history fallback. */
export async function readComposerTurnImages(scope: PostImageScope, conversationId: string): Promise<Record<string, PostImage[]>> {
  const admin = createAdminSupabase();
  const { data: conversation, error: conversationError } = await admin.from('composer_conversations').select('id')
    .eq('id', conversationId).eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId).maybeSingle();
  if (conversationError) throw new PostImageError('image_storage_unavailable');
  if (!conversation) throw new PostImageError('conversation_not_found');
  const { data, error } = await admin.from('composer_turn_image_refs')
    .select('turn_id,alt,ordinal,project_chat_turns!inner(conversation_id,user_id,workspace_id,project_id),post_image_assets!inner(*)')
    .eq('project_chat_turns.conversation_id', conversationId).eq('project_chat_turns.user_id', scope.userId)
    .eq('project_chat_turns.workspace_id', scope.workspaceId).eq('project_chat_turns.project_id', scope.projectId)
    .eq('post_image_assets.user_id', scope.userId).eq('post_image_assets.workspace_id', scope.workspaceId)
    .eq('post_image_assets.project_id', scope.projectId).eq('post_image_assets.state', 'ready').order('ordinal');
  if (error) throw new PostImageError('image_storage_unavailable');
  const result: Record<string, PostImage[]> = {};
  for (const ref of data ?? []) {
    const asset = ref.post_image_assets as unknown as Asset;
    (result[ref.turn_id] ??= []).push(await imageProjection(asset, ref.alt));
  }
  return result;
}

export async function replacePostImages(scope: PostImageScope, address: PostImageAddress, revision: number, images: PostImageSelection) {
  if (address.postId && address.revision === undefined) throw new PostImageError('image_snapshot_changed');
  const { error } = await createAdminSupabase().rpc('replace_post_images', { ...rpcScope(scope), p_conversation_id: address.conversationId, p_post_id: address.postId ?? null, p_post_revision: address.revision ?? null, p_media_revision: revision, p_images: images });
  rpcError(error);
  await cleanupPostImages(scope);
  return readPostImages(scope, address);
}


 
export type ComposerPartAddress = { postId: string; partId: string };

/** The composer image snapshot also names the entry `revision` a following PATCH must carry. */
export type ComposerPartSnapshot = PostImageSnapshot & { entryRevision: number };

async function ownedComposerPost(scope: PostImageScope, postId: string): Promise<{ media_revision: number; draft_revision: number | null; status: string }> {
  const { data, error } = await createAdminSupabase().from('posts').select('media_revision,draft_revision,status')
    .eq('id', postId).eq('author_id', scope.userId).eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId).maybeSingle();
  if (error) throw new PostImageError('image_storage_unavailable');
  if (!data) throw new PostImageError('post_not_found');
  return data;
}

/** A typed refusal row of a composer photo RPC: the refused upload is already cancelled server-side. */
type ComposerRpcResult = { refused?: string | null; entryRevision?: number; apply?: ComposerApply | null; ready?: boolean };
/** A scheduled entry's photo joined its working revision; the caller re-freezes it with applyWorking. */
export type ComposerApply = { planId: string; planRevision: number; workingRevision: number; expectedRevision: number };

async function composerRpc(name: string, args: Record<string, unknown>): Promise<ComposerRpcResult> {
  const { data, error } = await createAdminSupabase().rpc(name, args);
  rpcError(error);
  const result = (data ?? {}) as ComposerRpcResult;
  if (result.refused) throw new PostImageError(result.refused);
  return result;
}

/**
 * Allocation into one part; the existing max-4 rule counts that part, and a part with a GIF or a
 * poll refuses (`photos_with_gif` / `photos_with_poll`). A draft attaches the upload at once and
 * moves the entry revision, which the response names.
 */
export async function allocateComposerPartImages(scope: PostImageScope, address: ComposerPartAddress, uploads: Array<{ uploadId: string; mime: string; bytes: number }>) {
  const { entryRevision } = await composerRpc('allocate_composer_part_images', { ...rpcScope(scope), p_post_id: address.postId, p_part_id: address.partId, p_uploads: uploads });
  const allocated = await Promise.all(uploads.map(async ({ uploadId }) => {
    const asset = await assetOf(scope, uploadId);
    return { uploadId, state: asset.state, bucket: POST_IMAGE_BUCKET, path: pathOf(asset, 'input') };
  }));
  return { uploads: allocated, entryRevision: entryRevision ?? 0 };
}

/**
 * The part's photos in ordinal order, with the Post's media revision. A draft and a scheduled
 * entry (unclaimed: the claim moves it to `publishing`) are writable; publishing/sent are not.
 */
export async function readComposerPartImages(scope: PostImageScope, address: ComposerPartAddress): Promise<ComposerPartSnapshot> {
  const post = await ownedComposerPost(scope, address.postId);
  const { data, error } = await createAdminSupabase().from('post_image_refs').select('asset_id,alt,ordinal')
    .eq('post_id', address.postId).eq('part_id', address.partId).order('ordinal');
  if (error) throw new PostImageError('image_storage_unavailable');
  const images = await Promise.all((data ?? []).map(async (ref) => imageProjection(await assetOf(scope, ref.asset_id), ref.alt)));
  return {
    revision: post.media_revision,
    images,
    writable: post.status === 'draft' || post.status === 'scheduled',
    entryRevision: post.draft_revision ?? 0,
  };
}

/**
 * Crop: a compare-and-swap on the photo it was cut from (`assetId` still at this part) and the
 * entry revision it saw, else `image_snapshot_changed`. The upload is STAGED: the original keeps
 * its place until finalize swaps the ready crop in, so a failed crop never loses the photo.
 */
export async function replaceComposerPartImage(
  scope: PostImageScope,
  address: ComposerPartAddress,
  assetId: string,
  expectedRevision: number,
  upload: { uploadId: string; mime: string; bytes: number },
) {
  await composerRpc('replace_composer_part_image', { ...rpcScope(scope), p_post_id: address.postId, p_part_id: address.partId, p_asset_id: assetId, p_expected_revision: expectedRevision, p_upload: upload });
  const asset = await assetOf(scope, upload.uploadId);
  return { upload: { uploadId: upload.uploadId, state: asset.state, bucket: POST_IMAGE_BUCKET, path: pathOf(asset, 'input') }, ...await readComposerPartImages(scope, address) };
}

/**
 * Owner-scoped proof before any work: the upload belongs to THIS part of THIS owned entry, as an
 * attached photo or a pending attachment. Anything else is `image_not_found`. The database
 * decision in finalize/retry re-checks it under the Post lock.
 */
async function assertComposerPartUpload(scope: PostImageScope, address: ComposerPartAddress, uploadId: string): Promise<void> {
  await ownedComposerPost(scope, address.postId);
  const admin = createAdminSupabase();
  const [attached, pending] = await Promise.all([
    admin.from('post_image_refs').select('asset_id').eq('post_id', address.postId).eq('part_id', address.partId).eq('asset_id', uploadId).limit(1),
    admin.from('composer_pending_photos').select('asset_id').eq('post_id', address.postId).eq('part_id', address.partId).eq('asset_id', uploadId).limit(1),
  ]);
  if (attached.error || pending.error) throw new PostImageError('image_storage_unavailable');
  if (!attached.data?.length && !pending.data?.length) throw new PostImageError('image_not_found');
}

/**
 * Finalize one part upload: normalize its bytes, then ONE database decision marks it ready and
 * attaches it (draft) or writes the scheduled entry's working revision (`apply` for the caller's
 * re-freeze). A part that took a GIF/poll or lost the upload's slot refuses with the named code;
 * the refused upload is cancelled and its bytes cleaned.
 */
export async function finalizeComposerPartImage(scope: PostImageScope, address: ComposerPartAddress, uploadId: string): Promise<{ apply: ComposerApply | null }> {
  await assertComposerPartUpload(scope, address, uploadId);
  const normalized = await normalizeUpload(scope, uploadId);
  let result: ComposerRpcResult;
  try {
    result = await composerRpc('finalize_composer_part_image', {
      ...rpcScope(scope), p_post_id: address.postId, p_part_id: address.partId, p_asset_id: uploadId,
      p_normalization_token: normalized?.token ?? null, p_normalized: normalized?.result ?? null,
    });
  } catch (error) {
    // A refusal already cancelled the upload (the token update is then a no-op); any other failure
    // leaves it retryable in `error` instead of a stuck normalization claim.
    if (normalized) await failNormalization(scope, normalized.asset, normalized.token, error);
    await cleanupPostImages(scope);
    throw error;
  }
  if (normalized) await removeInput(normalized.asset);
  return { apply: result.apply ?? null };
}

/** Retry one part upload: the same database decision, then the input path for new bytes (unless it is already ready). */
export async function retryComposerPartImage(scope: PostImageScope, address: ComposerPartAddress, uploadId: string) {
  const result = await composerRpc('retry_composer_part_image', { ...rpcScope(scope), p_post_id: address.postId, p_part_id: address.partId, p_asset_id: uploadId });
  const asset = await assetOf(scope, uploadId);
  return { ready: result.ready === true, bucket: POST_IMAGE_BUCKET, path: pathOf(asset, 'input'), entryRevision: result.entryRevision ?? 0 };
}

/**
 * A failed scheduled re-freeze: the still-pending upload is cancelled (pending row removed, bytes
 * cleaned) and the named `image_not_applied` failure is thrown; the original keeps its place. Resolves
 * only when the re-freeze did attach it after all (a lost answer).
 */
export async function cancelComposerPendingImage(scope: PostImageScope, address: ComposerPartAddress, uploadId: string, workingRevision: number): Promise<void> {
  try {
    await composerRpc('cancel_composer_pending_photo', { ...rpcScope(scope), p_post_id: address.postId, p_part_id: address.partId, p_asset_id: uploadId, p_working_revision: workingRevision });
  } finally {
    await cleanupPostImages(scope);
  }
}

/** Existing deletion/retention consumers drain durable tombstones; this never creates a retention policy. */
export async function cleanupPostImageTombstones(userId?: string, workspaceId?: string) {
  let query = createAdminSupabase().from('post_image_assets').select('*').eq('state', 'cancelled').eq('cleanup_pending', true);
  if (userId) query = query.eq('user_id', userId);
  if (workspaceId) query = query.eq('workspace_id', workspaceId);
  const { data, error } = await query;
  if (error) throw new PostImageError('image_storage_unavailable');
  await removeAssetObjects(data as Asset[]);
}

export async function cleanupPostImages(scope: PostImageScope) {
  const { data, error } = await scopedAssets(scope).eq('cleanup_pending', true);
  if (error) throw new PostImageError('image_storage_unavailable');
  await removeAssetObjects(data as Asset[]);
}

/** Native Storage owns rejected in-flight versions. Keep cancellation tombstones for native cleanup readback. */
async function removeAssetObjects(assets: Asset[]) {
  const admin = createAdminSupabase();
  for (const asset of assets) {
    const paths = asset.state === 'cancelled' || asset.state === 'error' ? [pathOf(asset, 'input'), pathOf(asset, 'normalized')] : [pathOf(asset, 'input')];
    const result = await admin.storage.from(POST_IMAGE_BUCKET).remove(paths);
    // A returned object entry means this API invocation completed physical deletion. Empty results do not.
    if (!result.error && result.data.length === paths.length && asset.state !== 'cancelled') {
      await admin.from('post_image_assets').update({ cleanup_pending: false }).eq('id', asset.id).eq('state', asset.state);
    }
  }
}



export async function copyPhotoIntoMedia(scope: PostImageScope, conversationId: string, bytes: Buffer, mime: string): Promise<string> {
  if (!(POST_IMAGE_INPUT_MIMES as readonly string[]).includes(mime)) throw new PostImageError('image_unsupported');
  if (bytes.length > POST_IMAGE_BYTES) throw new PostImageError('image_too_large');
  const admin = createAdminSupabase();
  const id = randomUUID();
  const { error } = await admin.from('post_image_assets').insert({ id, user_id: scope.userId, workspace_id: scope.workspaceId, project_id: scope.projectId,
    conversation_id: conversationId, input_mime: mime, input_bytes: bytes.length, state: 'pending' });
  if (error) throw new PostImageError('image_storage_unavailable');
  const asset = { id, user_id: scope.userId, project_id: scope.projectId, conversation_id: conversationId };
  try {
    const stored = await admin.storage.from(POST_IMAGE_BUCKET).upload(pathOf(asset, 'input'), bytes, { contentType: mime, upsert: false });
    if (stored.error) throw new PostImageError('image_storage_unavailable');
    await finalizePostImage(scope, id);
    return id;
  } catch (failure) {
    await discardUnreferencedPhoto(scope, id);
    throw failure;
  }
}

/** Cancels a photo nothing references (a failed copy or attach) and removes its bytes. */
export async function discardUnreferencedPhoto(scope: PostImageScope, assetId: string): Promise<void> {
  await createAdminSupabase().rpc('cancel_unreferenced_post_image', { p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId, p_asset_id: assetId, p_require_unreferenced: false });
  await cleanupPostImages(scope);
}

 
export async function readOwnedPhoto(scope: PostImageScope, assetId: string): Promise<{ bytes: Buffer; mime: string }> {
  const asset = await assetOf(scope, assetId);
  if (asset.state !== 'ready' || !asset.mime) throw new PostImageError('image_not_ready');
  const { data, error } = await createAdminSupabase().storage.from(POST_IMAGE_BUCKET).download(pathOf(asset, 'normalized'));
  if (error || !data) throw new PostImageError('image_storage_unavailable');
  return { bytes: Buffer.from(await data.arrayBuffer()), mime: asset.mime };
}

export async function readFrozenPostImage(scope: PostImageScope & { postId: string }, frozen: FrozenPostImage): Promise<Buffer> {
  const { data: post, error: postError } = await createAdminSupabase().from('posts').select('id')
    .eq('id', scope.postId).eq('author_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId).maybeSingle();
  if (postError) throw new PostImageError('image_storage_unavailable');
  if (!post) throw new PostImageError('post_not_found');
  const { data: references, error: referenceError } = await createAdminSupabase().from('post_image_plan_refs')
    .select('asset_id,post_targets!inner(post_id)').eq('asset_id', frozen.assetId).eq('post_targets.post_id', scope.postId).limit(1);
  if (referenceError) throw new PostImageError('image_storage_unavailable');
  if (!references?.length) throw new PostImageError('image_not_found');
  const asset = await assetOf(scope, frozen.assetId);
  if (asset.state !== 'ready' || asset.sha256 !== frozen.sha256 || asset.mime !== frozen.mime || asset.byte_size !== frozen.bytes) throw new PostImageError('image_snapshot_changed');
  const { data, error } = await createAdminSupabase().storage.from(POST_IMAGE_BUCKET).download(pathOf(asset, 'normalized'));
  if (error || !data) throw new PostImageError('image_storage_unavailable');
  const bytes = Buffer.from(await data.arrayBuffer());
  if (bytes.length !== frozen.bytes || createHash('sha256').update(bytes).digest('hex') !== frozen.sha256) throw new PostImageError('image_snapshot_changed');
  return bytes;
}
