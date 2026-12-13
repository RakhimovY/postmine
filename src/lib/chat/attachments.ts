import 'server-only';
import { randomUUID } from 'node:crypto';
import { createAdminSupabase } from '@/lib/services/supabase';
import { CHAT_ATTACHMENT_EXTENSIONS, type ChatAttachmentMedia } from './attachment-limits';

export { CHAT_ATTACHMENT_EXTENSIONS, CHAT_ATTACHMENT_MAX_BYTES, CHAT_ATTACHMENT_MEDIA, type ChatAttachmentMedia } from './attachment-limits';




/** The private bucket of chat attachments (migration 20261201090000_chat_attachments_bucket.sql). Never public. */
export const CHAT_ATTACHMENT_BUCKET = 'chat-attachments';
/** A model reads a signed URL while it answers; a stored message is signed again when it is read. */
export const CHAT_ATTACHMENT_TTL_SECONDS = 600;

/** Whether `path` is this user's own chat attachment for `mediaType`: their folder, the chat's subfolder, a uuid, the media's extension. */
export function isOwnAttachmentPath(userId: string, path: string, mediaType: ChatAttachmentMedia): boolean {
  const prefix = `${userId}/chat/`;
  if (!path.startsWith(prefix)) return false;
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|png|webp|gif)$/.exec(path.slice(prefix.length));
  return match !== null && match[2] === CHAT_ATTACHMENT_EXTENSIONS[mediaType];
}

/** A new object path for an upload by this user. */
export function newAttachmentPath(userId: string, mediaType: ChatAttachmentMedia): string {
  return `${userId}/chat/${randomUUID()}.${CHAT_ATTACHMENT_EXTENSIONS[mediaType]}`;
}

/** A signed upload URL for a new attachment: the browser PUTs the file to it, and the chat keeps only the path. */
export async function allocateAttachmentUpload(userId: string, mediaType: ChatAttachmentMedia): Promise<{ path: string; uploadUrl: string }> {
  const path = newAttachmentPath(userId, mediaType);
  const { data, error } = await createAdminSupabase().storage.from(CHAT_ATTACHMENT_BUCKET).createSignedUploadUrl(path);
  if (error || !data) throw new Error('chat_attachment_upload_unavailable');
  return { path, uploadUrl: data.signedUrl };
}

/** The stored bytes of one attachment. The caller checks the path's owner first (isOwnAttachmentPath). */
export async function readAttachmentBytes(path: string): Promise<Buffer> {
  const { data, error } = await createAdminSupabase().storage.from(CHAT_ATTACHMENT_BUCKET).download(path);
  if (error || !data) throw new Error('chat_attachment_read_failed');
  return Buffer.from(await data.arrayBuffer());
}

/** Short-lived read URLs for the given paths, in order. The caller checks every path's owner first. */
export async function signAttachmentUrls(paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const { data, error } = await createAdminSupabase().storage.from(CHAT_ATTACHMENT_BUCKET).createSignedUrls(paths, CHAT_ATTACHMENT_TTL_SECONDS);
  if (error || !data || data.some((entry) => !entry.signedUrl)) throw new Error('chat_attachment_sign_failed');
  return data.map((entry) => entry.signedUrl as string);
}
