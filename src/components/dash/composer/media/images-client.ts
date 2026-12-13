


import type { PostImage } from '@/lib/post-images';

export type PartImagesSnapshot = { revision: number; images: PostImage[]; writable: boolean; entryRevision: number };
export type AllocatedUpload = { uploadId: string; state: string; bucket: string; path: string };
export type UploadTarget = { ready: boolean; bucket: string; path: string; entryRevision: number };
export type UploadDescriptor = { uploadId: string; mime: string; bytes: number };

export class ComposerImageError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'ComposerImageError';
  }
}

type Owner = { draftId: string; partId: string };
export type ComposerImagesRequest =
  | Owner & { action: 'read' }
  | Owner & { action: 'allocate'; uploads: UploadDescriptor[] }
  | Owner & { action: 'replace'; assetId: string; expectedRevision: number; upload: UploadDescriptor }
  | Owner & { action: 'finalize' | 'retry'; uploadId: string };

export type ComposerImagesResponse<R extends ComposerImagesRequest> =
  R extends { action: 'allocate' } ? { uploads: AllocatedUpload[]; entryRevision: number }
    : R extends { action: 'replace' } ? PartImagesSnapshot & { upload: AllocatedUpload }
      : R extends { action: 'retry' } ? UploadTarget
        : PartImagesSnapshot;

export type ComposerImagesFetch = (input: string, init: RequestInit) => Promise<Response>;

export async function requestComposerImages<R extends ComposerImagesRequest>(
  body: R,
  fetchImpl: ComposerImagesFetch = (input, init) => fetch(input, init),
): Promise<ComposerImagesResponse<R>> {
  const response = await fetchImpl('/api/composer/images', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json().catch(() => null);
  const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  if (!response.ok) {
    const code = typeof record.error === 'string' ? record.error : `http_${response.status}`;
    throw new ComposerImageError(response.status, code, typeof record.message === 'string' ? record.message : code);
  }
  return record as ComposerImagesResponse<R>;
}
