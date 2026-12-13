'use client';

import { Crop, GripVertical, LoaderCircle, RotateCw, X } from 'lucide-react';
import { AI_ICONS } from '../ai/ai-icons';
import { useTranslations } from 'next-intl';
import { useRef, useState, type DragEvent } from 'react';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { POST_IMAGE_ACCEPT } from '@/lib/post-images';
import { notify } from '@/lib/toast';
import { CropDialog, type CropSource } from './crop-dialog';
import type { PartPhotos, PhotoTile } from './use-part-photos';
import composerStyles from '../composer.module.css';
import styles from './media.module.css';
import { Skeleton } from '@/components/ui/skeleton';

const PHOTO_DRAG_TYPE = 'application/x-postmine-photo';

 
export function MediaButton({ photos }: { photos: PartPhotos }) {
  const t = useTranslations('dashboard.composer');
  const input = useRef<HTMLInputElement | null>(null);
  const blocked = photos.blockedReason;
  return (
    <Hint label={blocked ?? t('toolbar.media')}>
      <span className={composerStyles.toolWrap}>
        <Button
          type="button"
          variant="tool"
          aria-label={t('toolbar.media')}
          aria-disabled={blocked !== null || undefined}
          data-active={photos.tiles.length > 0 || undefined}
          data-composer-tool="media"
          onClick={() => { if (!blocked) input.current?.click(); }}
        >
          <AI_ICONS.media />
        </Button>
        <input
          ref={input}
          type="file"
          accept={POST_IMAGE_ACCEPT}
          multiple
          hidden
          data-composer-media-input
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = '';
            void photos.add(files);
          }}
        />
      </span>
    </Hint>
  );
}

function TileStatus({ tile, onRetry }: { tile: PhotoTile; onRetry: () => void }) {
  const t = useTranslations('dashboard.composer.media');
  if (tile.status === 'error') {
    return (
      <span className={styles.tileError} data-composer-photo-error>
        {tile.assetId ? (
          <Button variant="secondary" size="S" onClick={onRetry} data-composer-photo-retry>
            <RotateCw size={14} aria-hidden="true" />
            {t('retry')}
          </Button>
        ) : null}
      </span>
    );
  }
  if (tile.status === 'ready') return null;
  return (
    <span className={styles.tileBusy} aria-busy="true">
      <LoaderCircle size={22} className={composerStyles.spin} aria-hidden="true" />
    </span>
  );
}



export function PartPhotoGrid({ photos, readOnly }: { photos: PartPhotos; readOnly: boolean }) {
  const t = useTranslations('dashboard.composer.media');
  const cropCopy = useTranslations('dashboard.composer.crop');
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const [crop, setCrop] = useState<{ assetId: string; source: CropSource; renewed: boolean } | null>(null);
  const tiles = photos.tiles;
  if (tiles.length === 0) return null;
  const movable = !readOnly && tiles.length > 1 && tiles.every((tile) => tile.assetId);

  const dragProps = (index: number) => (movable ? {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      event.stopPropagation();
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(PHOTO_DRAG_TYPE, String(index));
      setDragFrom(index);
    },
    onDragOver: (event: DragEvent) => {
      if (dragFrom === null) return;
      event.preventDefault();
      event.stopPropagation();
      setDropAt(index);
    },
    onDrop: (event: DragEvent) => {
      if (dragFrom === null) return;
      event.preventDefault();
      event.stopPropagation();
      photos.reorder(dragFrom, index);
      setDragFrom(null);
      setDropAt(null);
    },
    onDragEnd: () => { setDragFrom(null); setDropAt(null); },
  } : {});

  /** Crop reads a fresh preview first (signed URLs expire within a minute); the original is never touched. */
  const openCrop = async (assetId: string) => {
    const { source, errorAnnounced } = await photos.openCropSource(assetId);
    if (source) setCrop({ assetId, source, renewed: false });
    else if (!errorAnnounced) notify({ type: 'error', title: cropCopy('loadFailed') });
  };

  return (
    <>
      <div className={styles.grid} data-count={tiles.length} data-composer-photos={tiles.length}>
        {tiles.map((tile, index) => (
          <div
            key={tile.key}
            className={styles.tile}
            data-dragging={dragFrom === index || undefined}
            data-drop-target={dropAt === index && dragFrom !== index || undefined}
            data-status={tile.status}
            data-composer-photo={index + 1}
            {...dragProps(index)}
          >
            {tile.src ? (
              <img src={tile.src} alt={tile.alt} className={styles.tileImage} draggable={false} onError={() => void photos.refresh()} />
            ) : <Skeleton className={styles.tileSkeleton} />}
            {movable ? <span className={styles.grip} aria-hidden="true"><GripVertical size={16} /></span> : null}
            {readOnly ? null : (
              <span className={styles.tileActions}>
                {tile.assetId && tile.status === 'ready' ? (
                  <Hint label={t('crop')}>
                    <button type="button" className={styles.tileButton} aria-label={t('crop')} data-composer-photo-crop
                      onClick={() => void openCrop(tile.assetId!)}>
                      <Crop size={15} aria-hidden="true" />
                    </button>
                  </Hint>
                ) : null}
                {tile.assetId ? (
                  <Hint label={t('remove')}>
                    <button type="button" className={styles.tileButton} aria-label={t('remove')} data-composer-photo-remove
                      onClick={() => photos.remove(tile.assetId!)}>
                      <X size={15} aria-hidden="true" />
                    </button>
                  </Hint>
                ) : null}
              </span>
            )}
            <TileStatus tile={tile} onRetry={() => { if (tile.assetId) void photos.retry(tile.assetId); }} />
          </div>
        ))}
      </div>
      <CropDialog
        source={crop?.source ?? null}
        onClose={() => setCrop(null)}
        onLoadFailed={async () => {
          // A source object alone is not renewal: the dialog loads by URL and MIME.
          if (!crop || crop.renewed) return false;
          const { assetId } = crop;
          const { source, errorAnnounced } = await photos.openCropSource(assetId);
          if (source) setCrop((current) => (current?.assetId === assetId ? { assetId, source, renewed: true } : current));
          return errorAnnounced || (source !== null && (source.url !== crop.source.url || source.mime !== crop.source.mime));
        }}
        onApply={(blob) => {
          const assetId = crop?.assetId;
          setCrop(null);
          if (assetId) void photos.crop(assetId, blob);
        }}
      />
    </>
  );
}
