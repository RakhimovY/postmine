'use client';




import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { POST_IMAGE_BYTES, POST_IMAGE_INPUT_MIMES, POST_IMAGE_LIMIT, type PostImage } from '@/lib/post-images';
import { notify } from '@/lib/toast';
import { uploadPostImageObject } from '../../posts-workspace/chat/use-post-images';
import type { ComposerPart } from '../composer-client';
import type { ComposerController } from '../use-composer';
import { ComposerImageError, requestComposerImages, type AllocatedUpload, type PartImagesSnapshot } from './images-client';
import type { CropSource } from './crop-dialog';

export type PhotoTile = {
  /** The asset id once allocated; a pick still on its way to the server has a local key. */
  key: string;
  assetId: string | null;
  alt: string;
  src: string | null;
  status: 'uploading' | 'processing' | 'ready' | 'error';
  progress: number | null;
  error: string | null;
};

type LocalUpload = { objectUrl: string; file: Blob; status: 'uploading' | 'processing' | 'ready' | 'error'; progress: number | null; error: string | null };
type PendingPick = { key: string; objectUrl: string };

/** Finalize/retry answers that cancelled or never owned the upload: the part reloads from the server. */
const REFUSALS: Readonly<Record<string, true>> = {
  photos_with_gif: true, photos_with_poll: true, image_snapshot_changed: true, image_cancelled: true, image_not_found: true, image_not_applied: true,
};

export type PartPhotosDeps = {
  request: typeof requestComposerImages;
  upload: typeof uploadPostImageObject;
};

/** Source and actual notification ownership for one crop open or recovery call. */
export type CropSourceOutcome = { source: CropSource | null; errorAnnounced: boolean };

/** One part's photo controls, as the toolbar button and the tile grid consume them. */
export interface PartPhotos {
  tiles: PhotoTile[];
  /** Why Media cannot add now (GIF, poll or four photos), or null. */
  blockedReason: string | null;
  add(files: readonly File[]): Promise<void>;
  retry(assetId: string): Promise<void>;
  remove(assetId: string): void;
  reorder(from: number, to: number): void;
  crop(assetId: string, blob: Blob): Promise<void>;
  /** Fresh crop source and whether THIS call emitted the read-error toast (dedup is unannounced). */
  openCropSource(assetId: string): Promise<CropSourceOutcome>;
  refresh(): Promise<void>;
}

const ACCEPTED_TYPES: readonly string[] = POST_IMAGE_INPUT_MIMES;

export function usePartPhotos(composer: ComposerController, part: ComposerPart, overrides?: PartPhotosDeps): PartPhotos {
  // Resolved when the hook runs, never at module load: importing the composer must not evaluate
  // the storage/upload clients (a module that merely imports the editor stays cheap and mockable).
  const deps = useMemo<PartPhotosDeps>(() => overrides ?? { request: requestComposerImages, upload: uploadPostImageObject }, [overrides]);
  const t = useTranslations('dashboard.composer.media');
  const [locals, setLocals] = useState<Record<string, LocalUpload>>({});
  const [picks, setPicks] = useState<PendingPick[]>([]);
  const [server, setServer] = useState<Record<string, PostImage>>({});
  const [cropping, setCropping] = useState<Record<string, string>>({});
  /** The newest photos this hook knows of: the render's part, or what it just set before the re-render. */
  const photosRef = useRef(part.photos);
  const picksRef = useRef(picks);
  const localsRef = useRef(locals);
  const serverRef = useRef(server);
  const requestsRef = useRef(new Map<string, XMLHttpRequest>());
  const entryId = composer.draft.entryId;
  useLayoutEffect(() => {
    photosRef.current = part.photos;
    picksRef.current = picks;
    localsRef.current = locals;
    serverRef.current = server;
  });

  const setPhotos = useCallback((photos: ComposerPart['photos'], save = false) => {
    photosRef.current = photos;
    composer.setPartPhotos(part.id, photos, { save });
  }, [composer, part.id]);

  const patchLocal = useCallback((assetId: string, patch: Partial<LocalUpload>) => {
    setLocals((current) => (current[assetId] ? { ...current, [assetId]: { ...current[assetId], ...patch } } : current));
  }, []);

  const adoptSnapshot = useCallback((snapshot: PartImagesSnapshot) => {
    setServer((current) => {
      const next = { ...current };
      for (const image of snapshot.images) next[image.assetId] = image;
      return next;
    });
  }, []);

  /**
   * The owner-scoped read: previews are signed for a short time, so crop and a broken image read
   * again. A failed read marks the tiles it leaves unknown as errors with Retry; one toast per
   * failure episode, and the next successful read ends the episode.
   */
  const [readFailed, setReadFailed] = useState(false);
  const readEpisode = useRef(false);
  const read = useCallback(async (): Promise<{ snapshot: PartImagesSnapshot | null; errorAnnounced: boolean }> => {
    if (!entryId) return { snapshot: null, errorAnnounced: false };
    try {
      const snapshot = await deps.request({ action: 'read', draftId: entryId, partId: part.id });
      adoptSnapshot(snapshot);
      setReadFailed(false);
      readEpisode.current = false;
      return { snapshot, errorAnnounced: false };
    } catch {
      setReadFailed(true);
      const errorAnnounced = !readEpisode.current;
      if (errorAnnounced) notify({ id: `composer-photos-read:${part.id}`, type: 'error', title: t('readFailed') });
      readEpisode.current = true;
      return { snapshot: null, errorAnnounced };
    }
  }, [adoptSnapshot, deps, entryId, part.id, t]);

  /** The server's current photo set wins after a refusal: a cancelled upload leaves the part. */
  const reloadFromServer = useCallback(async (draftId: string) => {
    try {
      const snapshot = await deps.request({ action: 'read', draftId, partId: part.id });
      adoptSnapshot(snapshot);
      const alive = new Set(snapshot.images.map((image) => image.assetId));
      setPhotos(photosRef.current.filter((photo) => alive.has(photo.assetId)));
    } catch {
      // The toast already named the refusal; the next read retries.
    }
  }, [adoptSnapshot, deps, part.id, setPhotos]);

  const refusal = useCallback((error: unknown): string => {
    if (error instanceof ComposerImageError) {
      if (error.code === 'photos_with_gif') return t('withGif');
      if (error.code === 'photos_with_poll') return t('withPoll');
      return error.message;
    }
    return t('uploadFailed');
  }, [t]);

  /**
   * Upload bytes (unless already there), then finalize through the queue. Returns the snapshot, or
   * null when it failed: a pick shows a tile error with Retry, except a server refusal that
   * cancelled it, which reloads the part. (A crop has its own path, `finalizeCrop`.)
   */
  const deliver = useCallback(async (draftId: string, uploadId: string, target: Pick<AllocatedUpload, 'bucket' | 'path' | 'state'> | null) => {
    const local = localsRef.current[uploadId];
    try {
      if (target && target.state === 'pending' && local) {
        patchLocal(uploadId, { status: 'uploading', progress: 0, error: null });
        await deps.upload(local.file, target, {
          onRequest: (xhr) => requestsRef.current.set(uploadId, xhr),
          onSettled: () => requestsRef.current.delete(uploadId),
          onProgress: (progress) => patchLocal(uploadId, { progress }),
        });
      }
      patchLocal(uploadId, { status: 'processing', progress: null, error: null });
      const snapshot = await composer.runEntryMutation(async () => {
        const value = await deps.request({ action: 'finalize', draftId, partId: part.id, uploadId });
        return { entryRevision: value.entryRevision, value };
      });
      adoptSnapshot(snapshot);
      patchLocal(uploadId, { status: 'ready' });
      return snapshot;
    } catch (error) {
      // Removed while it was on the wire: nothing to report.
      if (!photosRef.current.some((photo) => photo.assetId === uploadId)) return null;
      const message = refusal(error);
      if (error instanceof ComposerImageError && REFUSALS[error.code]) {
        notify({ type: 'error', title: message });
        await reloadFromServer(draftId);
        return null;
      }
      patchLocal(uploadId, { status: 'error', progress: null, error: message });
      setServer((current) => (current[uploadId] ? { ...current, [uploadId]: { ...current[uploadId], state: 'error', error: message } } : current));
      notify({ type: 'error', title: message });
      return null;
    }
  }, [adoptSnapshot, composer, deps, part.id, patchLocal, refusal, reloadFromServer]);

  const blockedReason = composer.pollFor(part.id)
    ? t('withPoll')
    : part.gif
      ? t('withGif')
      : part.photos.length + picks.length >= POST_IMAGE_LIMIT
        ? t('limitReached', { limit: POST_IMAGE_LIMIT })
        : null;

  const add = useCallback(async (input: readonly File[]) => {
    if (input.length === 0) return;
    const attempt = `composer-photos:${crypto.randomUUID()}`;
    const room = POST_IMAGE_LIMIT - photosRef.current.length - picksRef.current.length;
    const unsupported = input.filter((file) => !ACCEPTED_TYPES.includes(file.type));
    const oversize = input.filter((file) => ACCEPTED_TYPES.includes(file.type) && file.size > POST_IMAGE_BYTES);
    const valid = input.filter((file) => ACCEPTED_TYPES.includes(file.type) && file.size <= POST_IMAGE_BYTES);
    const accepted = valid.slice(0, Math.max(0, room));
    const overLimit = valid.length - accepted.length;
    if (unsupported.length > 0) notify({ id: `${attempt}:type`, type: 'error', title: t('unsupported') });
    if (oversize.length > 0) notify({ id: `${attempt}:size`, type: 'error', title: t('tooLarge') });
    if (overLimit > 0) notify({ id: `${attempt}:limit`, type: 'error', title: t('limitRefused', { count: overLimit, limit: POST_IMAGE_LIMIT }) });
    if (accepted.length === 0) return;

    // UXR-4: the pick shows at once; the server settles it.
    const uploads = accepted.map((file) => ({ uploadId: crypto.randomUUID(), mime: file.type, bytes: file.size, file, objectUrl: URL.createObjectURL(file) }));
    const pending = uploads.map((upload) => ({ key: upload.uploadId, objectUrl: upload.objectUrl }));
    picksRef.current = [...picksRef.current, ...pending];
    setPicks(picksRef.current);
    const dropPicks = () => {
      const keys = new Set(pending.map((item) => item.key));
      picksRef.current = picksRef.current.filter((item) => !keys.has(item.key));
      setPicks(picksRef.current);
    };
    let draftId: string;
    let allocated: AllocatedUpload[];
    try {
      // Persistence owns its error toast; allocation owns only errors after that save succeeds.
      try {
        ({ draftId } = await composer.ensurePersistedDraft({ userAction: true }));
      } catch {
        dropPicks();
        for (const upload of uploads) URL.revokeObjectURL(upload.objectUrl);
        return;
      }
      allocated = await composer.runEntryMutation(async () => {
        const value = await deps.request({ action: 'allocate', draftId, partId: part.id, uploads: uploads.map(({ uploadId, mime, bytes }) => ({ uploadId, mime, bytes })) });
        return { entryRevision: value.entryRevision, value: value.uploads };
      });
    } catch (error) {
      dropPicks();
      for (const upload of uploads) URL.revokeObjectURL(upload.objectUrl);
      notify({ id: attempt, type: 'error', title: refusal(error) });
      return;
    }
    const nextLocals: Record<string, LocalUpload> = {};
    for (const upload of uploads) nextLocals[upload.uploadId] = { objectUrl: upload.objectUrl, file: upload.file, status: 'uploading', progress: 0, error: null };
    localsRef.current = { ...localsRef.current, ...nextLocals };
    setLocals(localsRef.current);
    dropPicks();
    setPhotos([...photosRef.current, ...uploads.map(({ uploadId }) => ({ assetId: uploadId, alt: '' }))]);
    await Promise.all(allocated.map((target) => deliver(draftId, target.uploadId, target)));
  }, [composer, deliver, deps, part.id, refusal, setPhotos, t]);

  const retry = useCallback(async (assetId: string) => {
    if (!entryId) return;
    const local = localsRef.current[assetId];
    if (!local && !serverRef.current[assetId]) {
      // The photo was never read (a failed read on reopen): read again.
      await read();
      return;
    }
    if (!local) {
      // A lost finalize answer after a reload: finalize reconciles without new bytes.
      await deliver(entryId, assetId, null);
      return;
    }
    try {
      const target = await composer.runEntryMutation(async () => {
        const value = await deps.request({ action: 'retry', draftId: entryId, partId: part.id, uploadId: assetId });
        return { entryRevision: value.entryRevision, value };
      });
      await deliver(entryId, assetId, target.ready ? null : { ...target, state: 'pending' });
    } catch (error) {
      patchLocal(assetId, { status: 'error', error: refusal(error) });
      notify({ type: 'error', title: refusal(error) });
    }
  }, [composer, deliver, deps, entryId, part.id, patchLocal, read, refusal]);

  const remove = useCallback((assetId: string) => {
    requestsRef.current.get(assetId)?.abort();
    setPhotos(photosRef.current.filter((photo) => photo.assetId !== assetId), true);
  }, [setPhotos]);

  const reorder = useCallback((from: number, to: number) => {
    const photos = [...photosRef.current];
    if (from === to || from < 0 || from >= photos.length) return;
    const [moved] = photos.splice(from, 1);
    photos.splice(Math.max(0, Math.min(to, photos.length)), 0, moved);
    setPhotos(photos, true);
  }, [setPhotos]);

  /**
   * Crop Apply: the cropped blob is staged in place of the original, uploaded and finalized. The
   * original stays visible and attached until the crop succeeds. A crop that fails is gone for
   * good - the server cancels its staged upload (a failed scheduled re-freeze included) - so the
   * tile keeps the original; the error is shown only in the toast. Trying again is a new Crop
   * (a fresh upload); nothing retries a stale upload.
   */
  const crop = useCallback(async (assetId: string, blob: Blob) => {
    if (!entryId) return;
    const uploadId = crypto.randomUUID();
    const objectUrl = URL.createObjectURL(blob);
    localsRef.current = { ...localsRef.current, [uploadId]: { objectUrl, file: blob, status: 'uploading', progress: 0, error: null } };
    setLocals(localsRef.current);
    setCropping((current) => ({ ...current, [assetId]: uploadId }));
    try {
      const replaced = await composer.runEntryMutation(async (revision) => {
        const value = await deps.request({
          action: 'replace', draftId: entryId, partId: part.id, assetId, expectedRevision: revision,
          upload: { uploadId, mime: blob.type, bytes: blob.size },
        });
        return { entryRevision: value.entryRevision, value };
      });
      if (replaced.upload.state === 'pending') {
        patchLocal(uploadId, { status: 'uploading', progress: 0 });
        await deps.upload(blob, replaced.upload, {
          onRequest: (xhr) => requestsRef.current.set(uploadId, xhr),
          onSettled: () => requestsRef.current.delete(uploadId),
          onProgress: (progress) => patchLocal(uploadId, { progress }),
        });
      }
      patchLocal(uploadId, { status: 'processing', progress: null });
      const snapshot = await composer.runEntryMutation(async () => {
        const value = await deps.request({ action: 'finalize', draftId: entryId, partId: part.id, uploadId });
        return { entryRevision: value.entryRevision, value };
      });
      adoptSnapshot(snapshot);
      if (!snapshot.images.some((image) => image.assetId === uploadId)) throw new ComposerImageError(409, 'image_snapshot_changed', t('cropNotApplied'));
      patchLocal(uploadId, { status: 'ready' });
      setPhotos(photosRef.current.map((photo) => (photo.assetId === assetId ? { assetId: uploadId, alt: photo.alt } : photo)));
    } catch (error) {
      notify({ type: 'error', title: t('cropNotApplied') });
      // The server's photo set wins (a refusal or a changed slot may have moved it).
      if (error instanceof ComposerImageError && REFUSALS[error.code]) await reloadFromServer(entryId);
    } finally {
      setCropping(({ [assetId]: _done, ...rest }) => { void _done; return rest; });
    }
  }, [adoptSnapshot, composer, deps, entryId, part.id, patchLocal, reloadFromServer, setPhotos, t]);

  // The stored photos' previews (signed, short-lived) for photos this session did not upload.
  const missing = part.photos.filter((photo) => !server[photo.assetId] && !locals[photo.assetId]).map((photo) => photo.assetId).join(',');
  const refresh = useCallback(async () => { await read(); }, [read]);
  useEffect(() => {
    if (!missing) return;
    const frame = requestAnimationFrame(() => void read());
    return () => cancelAnimationFrame(frame);
  }, [missing, read]);

  // Object URLs belong to this editor only.
  useEffect(() => () => {
    for (const local of Object.values(localsRef.current)) URL.revokeObjectURL(local.objectUrl);
    for (const item of picksRef.current) URL.revokeObjectURL(item.objectUrl);
  }, []);

  const tiles: PhotoTile[] = [
    ...part.photos.map((photo): PhotoTile => {
      const cropId = cropping[photo.assetId];
      const local = locals[photo.assetId];
      // A crop in flight shows its progress over the ORIGINAL pixels until it succeeds.
      const cropLocal = cropId ? locals[cropId] : undefined;
      const stored = server[photo.assetId];
      const unread = !local && !stored && readFailed;
      const own: PhotoTile['status'] = local?.status ?? (unread || stored?.state === 'error' ? 'error' : stored?.state === 'ready' ? 'ready' : 'processing');
      return {
        key: photo.assetId,
        assetId: photo.assetId,
        alt: photo.alt,
        status: cropLocal && cropLocal.status !== 'ready' && cropLocal.status !== 'error' ? cropLocal.status : own,
        // A browser cannot always draw a HEIC pick; its server-normalized preview can.
        src: (local && !/^image\/hei[cf]$/.test(local.file.type) ? local.objectUrl : null) ?? stored?.previewUrl ?? local?.objectUrl ?? null,
        progress: cropLocal?.progress ?? local?.progress ?? null,
        error: local?.error ?? stored?.error ?? (unread ? t('readFailed') : null),
      };
    }),
    ...picks.map((item): PhotoTile => ({ key: item.key, assetId: null, alt: '', src: item.objectUrl, status: 'uploading', progress: null, error: null })),
  ];

  /**
   * The crop source: this session's pick while it is drawable (an object URL never expires), else
   * the server's normalized preview read FRESH, since a signed preview URL lives only a minute.
   */
  const openCropSource = useCallback(async (assetId: string): Promise<CropSourceOutcome> => {
    const local = localsRef.current[assetId];
    if (local && !/^image\/hei[cf]$/.test(local.file.type)) {
      return { source: { url: local.objectUrl, mime: local.file.type }, errorAnnounced: false };
    }
    const { snapshot, errorAnnounced } = await read();
    const preview = snapshot?.images.find((image) => image.assetId === assetId)?.previewUrl;
    return { source: preview ? { url: preview, mime: null } : null, errorAnnounced };
  }, [read]);

  return { tiles, blockedReason, add, retry, remove, reorder, crop, openCropSource, refresh };
}
