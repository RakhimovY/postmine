import { z } from 'zod';
const uploadBlobSchema = z.object({ id: z.uuid(), blob: z.instanceof(Blob), bucket: z.string(), path: z.string() });
export type UploadBlob = z.infer<typeof uploadBlobSchema>;

/** Extension-origin IndexedDB is unavailable to the X page/content origin. Blob structured clone, not base64. */
export async function uploadStore(): Promise<IDBDatabase> {
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open('postmine-extension-uploads', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('uploads', { keyPath: 'id' });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  return promise;
}
export async function uploadBlobOperation(action: 'put' | 'get' | 'delete' | 'clear', value?: UploadBlob | string): Promise<UploadBlob | undefined> {
  const database = await uploadStore();
  try {
    const { promise, resolve, reject } = Promise.withResolvers<UploadBlob | undefined>();
    const transaction = database.transaction('uploads', action === 'get' ? 'readonly' : 'readwrite');
    const store = transaction.objectStore('uploads');
    let request: IDBRequest;
    if (action === 'get' || action === 'delete') {
      if (typeof value !== 'string') throw new TypeError('upload_id_required');
      request = action === 'get' ? store.get(value) : store.delete(value);
    } else if (action === 'put') {
      if (!value || typeof value === 'string') throw new TypeError('upload_blob_required');
      request = store.put(value);
    } else request = store.clear();
    let result: UploadBlob | undefined;
    request.onsuccess = () => {
      if (action !== 'get' || request.result === undefined) return;
      const parsed = uploadBlobSchema.safeParse(request.result);
      if (parsed.success) result = parsed.data;
      else { transaction.abort(); reject(new Error('invalid_upload_handoff')); }
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
    return await promise;
  } finally { database.close(); }
}
