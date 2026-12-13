import { uploadBlobOperation } from './upload-store';
import { extensionFetch } from './transport';
import { postImageErrorMessage } from '../../../src/lib/post-images';
import { z } from 'zod';
const uploadResultSchema = z.object({ id: z.uuid(), status: z.number().int().min(200).max(599) });

/** The shared composer photo request (`/api/composer/images`), sent through the extension's allowlisted transport. */
export async function requestPostImages<T>(body: Record<string, unknown>): Promise<T> {
  const response = await extensionFetch('/api/composer/images', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message ?? postImageErrorMessage(result.error));
  return result as T;
}

/** Native allocate/finalize/crop remain shared; only the original direct byte transport is replaced. */
export async function uploadPostImageObject(
  file: Blob,
  target: { bucket: string; path: string },
  hooks: { onRequest?: (xhr: XMLHttpRequest) => void; onSettled?: () => void; onProgress?: (percent: number) => void } = {},
): Promise<void> {
  const id = crypto.randomUUID();
  let cancelled = false;
  const port = chrome.runtime.connect({ name: 'upload' });
  const { promise, resolve } = Promise.withResolvers<Error | null>();
  const abort = () => {
    if (cancelled) return;
    cancelled = true;
    try { port.postMessage({ type: 'CANCEL', id }); } catch { /* A disconnected upload is already cancelled. */ }
    resolve(new DOMException('The photo upload was removed.', 'AbortError'));
  };
  // The native media hook consumes only this cancellation seam; no browser auth/XHR exists here.
  hooks.onRequest?.({ abort } as XMLHttpRequest);
  port.onDisconnect.addListener(() => resolve(new Error('The photo upload was interrupted. Try again.')));
  port.onMessage.addListener((message) => {
    const parsed = uploadResultSchema.safeParse(message);
    if (!parsed.success || parsed.data.id !== id) {
      resolve(new Error('The photo upload was interrupted. Try again.'));
      return;
    }
    const response = parsed.data;
    if (response.status >= 200 && response.status < 300 || response.status === 409) {
      hooks.onProgress?.(100);
      resolve(null);
    } else resolve(new Error('The photo upload failed. Try again.'));
  });
  try {
    await uploadBlobOperation('put', { id, blob: file, ...target });
    if (cancelled) throw new DOMException('Aborted', 'AbortError');
    port.postMessage({ type: 'UPLOAD', id });
    const error = await promise;
    if (error) throw error;
  } finally {
    port.disconnect();
    hooks.onSettled?.();
    await uploadBlobOperation('delete', id);
  }
}
