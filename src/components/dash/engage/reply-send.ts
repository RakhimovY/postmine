import { requestPostImages, uploadPostImageObject } from '../posts-workspace/chat/use-post-images';
import type { PostImageSnapshot } from '@/lib/post-images';

export interface NativeReplyRequest { projectId: string; targetPostId: string; text: string; idempotencyKey: string; imageUploadId?: string; gifUrl?: string }
export type NativeReplyResult = { status: 'published'; replyPostId: string; permalink: string | null; simulated: boolean };
export class ReplySendError extends Error {
  constructor(readonly code: string, readonly status = 0) { super(code); }
  get ambiguous(): boolean {
    return this.status >= 500 || this.code === 'reply_send_in_flight' || this.code === 'publish_outcome_unknown' || this.code === 'in_progress';
  }
}

/** Uses the existing private Post-image allocator/upload/finalizer for this target's binding. */
export async function uploadReplyImage(projectId: string, targetPostId: string, blob: Blob): Promise<string> {
  const response = await fetch('/api/composer/conversations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, replyTargetPostId: targetPostId, forPublish: true }) });
  const identity = await response.json();
  if (!response.ok || typeof identity.conversationId !== 'string') throw new ReplySendError(identity.error ?? 'reply_send_unavailable');
  const conversationId: string = identity.conversationId;
  const snapshot = await requestPostImages<PostImageSnapshot>({ action: 'read', projectId, conversationId });
  const uploadId = crypto.randomUUID();
  const allocated = await requestPostImages<{ uploads: Array<{ uploadId: string; state: string; bucket: string; path: string }> }>({ action: 'allocate', projectId, conversationId, mediaRevision: snapshot.revision, uploads: [{ uploadId, mime: blob.type, bytes: blob.size }] });
  const upload = allocated.uploads.find((item) => item.uploadId === uploadId);
  if (!upload) throw new ReplySendError('invalid_image');
  await uploadPostImageObject(blob, upload);
  const finalized = await requestPostImages<PostImageSnapshot>({ action: 'finalize', projectId, uploadId });
  const ready = finalized.images.find((image) => image.uploadId === uploadId);
  if (ready?.state !== 'ready') throw new ReplySendError(ready?.error ?? 'invalid_image');
  return uploadId;
}

export async function sendNativeReply(body: NativeReplyRequest): Promise<NativeReplyResult> {
  const response = await fetch('/api/replies/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const payload = await response.json();
  if (!response.ok || payload.status !== 'published' || typeof payload.replyPostId !== 'string') throw new ReplySendError(payload.error ?? 'reply_send_unavailable', response.status);
  return payload as NativeReplyResult;
}
