'use client';

import { createBrowserSupabase } from '@/lib/services/supabase';
import { postImageErrorMessage } from '@/lib/post-images';

export const POST_IMAGES_CHANGED = 'composer:images-changed';
export async function requestPostImages<T>(body: Record<string, unknown>): Promise<T> {
  const response = await fetch('/api/composer/images', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message ?? postImageErrorMessage(result.error));
  return result as T;
}
export function notifyPostImages(projectId: string, conversationId: string) {
  window.dispatchEvent(new CustomEvent(POST_IMAGES_CHANGED, { detail: { projectId, conversationId } }));
}



export async function uploadPostImageObject(
  file: Blob,
  target: { bucket: string; path: string },
  hooks: { onRequest?: (xhr: XMLHttpRequest) => void; onSettled?: () => void; onProgress?: (percent: number) => void } = {},
): Promise<void> {
  const { data: { session } } = await createBrowserSupabase().auth.getSession();
  if (!session) throw new Error('Your session is unavailable. Try again.');
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const xhr = new XMLHttpRequest();
  hooks.onRequest?.(xhr);
  xhr.open('POST', `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/${encodeURIComponent(target.bucket)}/${target.path.split('/').map(encodeURIComponent).join('/')}`);
  xhr.setRequestHeader('Authorization', `Bearer ${session.access_token}`);
  xhr.setRequestHeader('apikey', process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!);
  xhr.setRequestHeader('Content-Type', file.type);
  xhr.setRequestHeader('x-upsert', 'false');
  xhr.upload.onprogress = (event) => { if (event.lengthComputable) hooks.onProgress?.(Math.round(event.loaded / event.total * 100)); };
  xhr.onload = () => {
    hooks.onSettled?.();
    if (xhr.status >= 200 && xhr.status < 300 || xhr.status === 409) resolve();
    else reject(new Error('The photo upload failed. Try again.'));
  };
  xhr.onerror = () => { hooks.onSettled?.(); reject(new Error('The photo upload was interrupted. Try again.')); };
  xhr.onabort = () => { hooks.onSettled?.(); reject(new Error('The photo upload was removed.')); };
  xhr.send(file);
  await promise;
}



export type PostImageReadMode = 'pinned' | 'current';


