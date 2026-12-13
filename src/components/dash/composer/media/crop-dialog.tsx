'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';
import {
  CROP_HANDLES, CROP_RATIOS, cropOutputMime, initialCrop, moveCrop, resizeCrop,
  type CropHandle, type CropRatio, type CropRect,
} from './crop-geometry';
import styles from './media.module.css';
import { Skeleton } from '@/components/ui/skeleton';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';

type Loaded = { url: string; mime: string; width: number; height: number; image: HTMLImageElement };
type Drag = { mode: 'move' | CropHandle; startX: number; startY: number; start: CropRect };

/** What to crop: a server preview (`mime` null, read from its bytes) or this session's local pick. */
export type CropSource = { url: string; mime: string | null };

async function decoded(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

/**
 * The crop's pixels from a same-origin URL so the canvas is never tainted: a local pick is already
 * an object URL; a server preview is read into one (its bytes also name the type to re-encode).
 */
async function loadSource(source: CropSource): Promise<Loaded & { owned: boolean }> {
  if (source.mime !== null) {
    const image = await decoded(source.url);
    return { url: source.url, mime: source.mime, width: image.naturalWidth, height: image.naturalHeight, image, owned: false };
  }
  const response = await fetch(source.url);
  if (!response.ok) throw new Error(`crop source ${response.status}`);
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = await decoded(objectUrl);
    return { url: objectUrl, mime: blob.type, width: image.naturalWidth, height: image.naturalHeight, image, owned: true };
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}

/** Renders `rect` of the image on a canvas and encodes it (same type; JPEG for what a canvas cannot write). */
function renderCrop(source: Loaded, rect: CropRect): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = rect.width;
  canvas.height = rect.height;
  const context = canvas.getContext('2d');
  if (!context) return Promise.reject(new Error('canvas unavailable'));
  context.drawImage(source.image, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
  const { promise, resolve, reject } = Promise.withResolvers<Blob>();
  canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('crop encode failed'))), cropOutputMime(source.mime), 0.92);
  return promise;
}



export function CropDialog({ source: input, onApply, onClose, onLoadFailed }: {
  /** The photo to crop, or null when the dialog is closed. */
  source: CropSource | null;
  onApply: (blob: Blob) => void;
  /** Return true when renewal (or its own failure toast) handles the failed preview. */
  onLoadFailed?: () => boolean | Promise<boolean>;
  onClose: () => void;
}) {
  const t = useTranslations('dashboard.composer.crop');
  const media = useTranslations('dashboard.composer.media');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [source, setSource] = useState<{ key: string; loaded: Loaded | null; failed: boolean } | null>(null);
  const [ratio, setRatio] = useState<CropRatio>('original');
  const [rect, setRect] = useState<CropRect | null>(null);
  const [applying, setApplying] = useState(false);
  const drag = useRef<Drag | null>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  const loadFailed = useRef(onLoadFailed);
  useLayoutEffect(() => { loadFailed.current = onLoadFailed; });
  const sourceUrl = input?.url ?? null;
  const sourceMime = input?.mime ?? null;
  const loaded = source?.key === sourceUrl ? source.loaded : null;
  const failed = source?.key === sourceUrl && source.failed;

  useEffect(() => {
    if (!sourceUrl) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    void loadSource({ url: sourceUrl, mime: sourceMime }).then((next) => {
      if (next.owned) objectUrl = next.url;
      if (cancelled) {
        if (next.owned) URL.revokeObjectURL(next.url);
        return;
      }
      setSource({ key: sourceUrl, loaded: next, failed: false });
      setRatio('original');
      setRect(initialCrop('original', next.width, next.height));
    }, async () => {
      if (cancelled) return;
      const handled = await loadFailed.current?.();
      if (cancelled) return;
      setSource({ key: sourceUrl, loaded: null, failed: true });
      if (!handled) notify({ type: 'error', title: t('loadFailed') });
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [loadAttempt, sourceMime, sourceUrl, t]);

  const scale = () => (loaded && stage.current ? stage.current.clientWidth / loaded.width : 1);

  /** A handle names itself in `data-handle`; the box itself moves. */
  const startDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (!rect) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const handle = event.currentTarget.dataset.handle as CropHandle | undefined;
    drag.current = { mode: handle ?? 'move', startX: event.clientX, startY: event.clientY, start: rect };
  };
  const onDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current || !loaded) return;
    const factor = scale();
    const dx = (event.clientX - current.startX) / factor;
    const dy = (event.clientY - current.startY) / factor;
    setRect(current.mode === 'move'
      ? moveCrop(current.start, dx, dy, loaded.width, loaded.height)
      : resizeCrop(current.start, current.mode, dx, dy, ratio, loaded.width, loaded.height));
  };
  const endDrag = () => { drag.current = null; };

  const choose = (next: CropRatio) => {
    setRatio(next);
    if (loaded) setRect(initialCrop(next, loaded.width, loaded.height));
  };

  const apply = async () => {
    if (!loaded || !rect) return;
    setApplying(true);
    try {
      onApply(await renderCrop(loaded, rect));
    } catch {
      notify({ type: 'error', title: media('cropNotApplied') });
    } finally {
      setApplying(false);
    }
  };

  const percent = (value: number, total: number) => `${(value / total) * 100}%`;
  const box = loaded && rect ? {
    left: percent(rect.x, loaded.width), top: percent(rect.y, loaded.height),
    width: percent(rect.width, loaded.width), height: percent(rect.height, loaded.height),
  } : null;

  return (
    <Modal
      open={sourceUrl !== null}
      title={t('title')}
      onClose={onClose}
      closeLabel={t('close')}
      size="lg"
      footer={<>
        <Button type="button" variant="ghostDanger" onClick={onClose} data-composer-crop="cancel">{t('cancel')}</Button>
        <Button type="button" loading={applying} disabled={!box || applying} onClick={() => void apply()} data-composer-crop="apply">{t('apply')}</Button>
      </>}
    >
      <SegmentedToggle
        size="M"
        className={styles.cropTabs}
        ariaLabel={t('ratios')}
        value={ratio}
        onChange={choose}
        options={CROP_RATIOS.map((option) => ({
          value: option,
          label: t(`ratio.${option === '1:1' ? 'square' : option === '16:9' ? 'wide' : option === '4:5' ? 'portrait' : option}`),
        }))}
      />
      <div className={styles.cropFrame}>
        {failed ? <Button variant="secondary" size="S" onClick={() => {
          setSource(null);
          setLoadAttempt((attempt) => attempt + 1);
        }}>{media('retry')}</Button> : null}
        {loaded && box ? (
          <div ref={stage} className={styles.cropStage} style={{ '--crop-ratio': loaded.width / loaded.height } as CSSProperties} data-composer-crop-stage>
            <img src={loaded.url} alt="" className={styles.cropImage} draggable={false} />
            <div
              className={styles.cropBox}
              style={box}
              onPointerDown={startDrag}
              onPointerMove={onDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              data-composer-crop-box
            >
              <span className={styles.cropGrid} aria-hidden="true" />
              {CROP_HANDLES.map((handle) => (
                <span
                  key={handle}
                  className={styles.cropHandle}
                  data-handle={handle}
                  onPointerDown={startDrag}
                  onPointerMove={onDrag}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                  aria-hidden="true"
                />
              ))}
            </div>
          </div>
        ) : failed ? null : <Skeleton className={styles.cropSkeleton} />}
      </div>
    </Modal>
  );
}
