'use client';




import { useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Plus, X } from 'lucide-react';
import { POST_IMAGE_LIMIT, type PostImage } from '@/lib/post-images';
import { postCardMediaUnavailableLabel, type PostCardMediaItem } from '../shared/post-card-format';
import { PostGalleryViewer, useMediaFailure } from './post-gallery-viewer';
import styles from './post-gallery.module.css';

/** Per-tile entrance step, the repo's list stagger (DESIGN.md). */
const STAGGER_STEP_MS = 60;

/**
 * An output post's photos as gallery items: the asset id is the identity, the signed preview is
 * the source, and the author's description is the alt text. A pending or failed upload carries no
 * preview yet, so it renders as the unavailable tile until one exists.
 */
export function postGalleryItems(images: readonly PostImage[]): readonly PostCardMediaItem[] {
  return images.map((image) => ({ key: image.assetId, url: image.previewUrl, alt: image.alt }));
}



export function usePostMediaReorder(keys: readonly string[], onReorder?: (from: number, to: number) => void) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const move = (from: number, to: number) => {
    if (!onReorder || from < 0 || to < 0 || from >= keys.length || to >= keys.length || from === to) return;
    onReorder(from, to);
    setAnnouncement(`Photo ${from + 1} moved to position ${to + 1}.`);
  };
  const tileProps = (index: number) => (onReorder ? {
    draggable: true,
    'data-drop-target': over === keys[index],
    'data-dragging': dragging === keys[index],
    onDragStart: (event: DragEvent) => {
      setDragging(keys[index]);
      event.dataTransfer.setData('text/plain', keys[index]);
      event.dataTransfer.effectAllowed = 'move';
    },
    onDragOver: (event: DragEvent) => {
      if (dragging === null) return;
      event.preventDefault();
      setOver(keys[index]);
    },
    onDrop: (event: DragEvent) => {
      // A file dropped ON a tile belongs to the container's upload target, not to this gesture.
      if (dragging === null || event.dataTransfer.files.length) return;
      event.preventDefault();
      event.stopPropagation();
      // The source is resolved NOW, against the list as it currently is; the destination is the
      // tile the pointer is over in that same list. A photo that vanished while the pointer was
      // down resolves to -1 and moves nothing.
      move(keys.indexOf(dragging), index);
      setDragging(null);
      setOver(null);
    },
    onDragEnd: () => {
      setDragging(null);
      setOver(null);
    },
  } : {});
  const onKey = (event: KeyboardEvent, index: number) => {
    const offset = event.key === 'ArrowLeft' || event.key === 'ArrowUp'
      ? -1
      : event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : 0;
    if (!offset || !onReorder) return;
    event.preventDefault();
    move(index, index + offset);
  };
  const live = <span className="sr-only" aria-live="polite">{announcement}</span>;
  return { move, tileProps, onKey, live };
}

export function PostGallery({
  items,
  readonly = false,
  onAdd,
  onRemove,
  onOpen,
  tileOverlay,
  onReorder,
  onDropFiles,
  onPreviewExpired,
  containerProps,
  moveLeftLabel = 'Move photo left',
  moveRightLabel = 'Move photo right',
  addLabel = 'Add photo',
  removeLabel = 'Remove photo',
  closeLabel = 'Close',
  unavailableLabel = 'Photo unavailable',
  className,
  pending = false,
}: {
  /** The ordered list to render. Nothing else decides what is shown. */
  items: readonly PostCardMediaItem[];
  /** A source post's photos: tiles open the viewer, and there is no add or remove. */
  readonly?: boolean;
   
  onAdd?: () => void;
  /** Receives the item key - the asset id for an output post's photos. */
  onRemove?: (id: string) => void;
  /** The viewer opened at this index. */
  onOpen?: (index: number) => void;
  

  tileOverlay?: (item: PostCardMediaItem, index: number) => ReactNode;
  

  onReorder?: (from: number, to: number) => void;
  /** Files dropped ONTO the card. Absent (a source card) leaves drops to whoever wraps it. */
  onDropFiles?: (files: readonly File[]) => void;
  /**
   * A preview that failed to load, which for an output post means its 60-second signed url died.
   * The owner re-signs; `useMediaFailure` remembers the failure per source, so the fresh url is
   * tried again instead of leaving the tile unavailable for the rest of the mount.
   */
  onPreviewExpired?: () => void;
  /**
   * The identity hooks of the card this gallery is the media part OF (`data-card-slot`,
   * `data-post-card-part`), the same escape hatch `PostCardMedia` already takes. Presentation
   * only: nothing here changes what the gallery does.
   */
  containerProps?: Record<string, string | undefined>;
  moveLeftLabel?: string;
  moveRightLabel?: string;
  addLabel?: string;
  removeLabel?: string;
  closeLabel?: string;
  unavailableLabel?: string;
  className?: string;
  

  pending?: boolean;
}) {
  const [requestedIndex, setRequestedIndex] = useState<number | null>(null);
  const { failed, onFailed } = useMediaFailure();
  // Source tiles have no stored dimensions. Once decoded, size the single tile by the image's
  // intrinsic ratio; keep the URL with the measurement so a changed preview cannot reuse it.
  const [sourceRatio, setSourceRatio] = useState<{ url: string; ratio: number } | null>(null);
  const measureSourceRatio = (image: HTMLImageElement, url: string) => {
    if (!readonly || items.length !== 1 || !image.naturalWidth || !image.naturalHeight) return;
    const ratio = image.naturalWidth / image.naturalHeight;
    setSourceRatio((previous) => previous?.url === url && previous.ratio === ratio
      ? previous : { url, ratio });
  };
  // The tile a viewer session started from, so closing returns focus to it rather than to the
  // document. Keyed by item, not by position: the list can change while the viewer is open.
  const thumbs = useRef(new Map<string, HTMLButtonElement | null>());
  const openedKey = useRef<string | null>(null);
  // One report per dead source: the owner re-signs once, not once per failed tile render.
  const expired = useRef<Record<string, string>>({});
  const reorder = usePostMediaReorder(items.map((item) => item.key), readonly ? undefined : onReorder);
  const canAdd = !readonly && !pending && Boolean(onAdd) && items.length < POST_IMAGE_LIMIT;
  const canReorder = !readonly && Boolean(onReorder) && items.length > 1;
  const canDropFiles = !readonly && Boolean(onDropFiles);

  // The caller owns the list, so the viewer's photo is DERIVED from it: an upload finishing or a
  // photo disappearing while the viewer is open shows the new last photo instead of addressing a
  // photo that is gone, and an empty list closes the viewer.
  const openIndex = requestedIndex === null || items.length === 0
    ? null
    : Math.min(requestedIndex, items.length - 1);

  const close = () => {
    setRequestedIndex(null);
    const origin = openedKey.current;
    openedKey.current = null;
    if (origin !== null) thumbs.current.get(origin)?.focus();
  };

  if (items.length === 0 && !canAdd && !pending) return null;

  return <>
    <div
      className={`${styles.gallery}${className ? ` ${className}` : ''}`}
      {...containerProps}
      data-post-gallery
      data-post-gallery-mode={readonly ? 'source' : 'output'}
      data-post-gallery-pending={pending || undefined}
      /* The card's own upload target: whoever wraps this gallery leaves a file dropped HERE to the
         Post it belongs to, instead of adopting it for some other owner (`data-post-photo-drop`). */
      data-post-photo-drop={canDropFiles ? true : undefined}
      onDragOver={canDropFiles ? (event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); } : undefined}
      onDrop={canDropFiles ? (event) => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        onDropFiles?.(Array.from(event.dataTransfer.files));
      } : undefined}
    >
      {readonly ? null : <p className={styles.counter} data-post-gallery-counter>
        <span aria-hidden="true">{`${items.length}/${POST_IMAGE_LIMIT}`}</span>
        <span className="sr-only">{`${items.length} of ${POST_IMAGE_LIMIT} photos`}</span>
      </p>}
      <ul className={styles.grid} aria-label="Photos">
        {items.map((item, index) => {
          const unavailable = failed(item);
          const position = `Photo ${index + 1} of ${items.length}`;
          return <li
            key={item.key}
            className={`${styles.tile} pm-appear`}
            style={{
              animationDelay: `${index * STAGGER_STEP_MS}ms`,
              ...(readonly && items.length === 1 && sourceRatio?.url === item.url
                ? { '--source-media-ratio': sourceRatio.ratio }
                : {}),
            } as CSSProperties}
            data-media-index={index}
            data-media-state={unavailable ? 'unavailable' : 'ready'}
            {...reorder.tileProps(index)}
            onKeyDown={canReorder ? (event) => reorder.onKey(event, index) : undefined}
          >
            <button
              type="button"
              ref={(node) => { thumbs.current.set(item.key, node); }}
              className={styles.open}
              aria-label={unavailable
                ? `${postCardMediaUnavailableLabel(item.alt, unavailableLabel) ?? unavailableLabel}. ${position}`
                : [item.alt, position].filter(Boolean).join('. ')}
              onClick={() => {
                openedKey.current = item.key;
                setRequestedIndex(index);
                onOpen?.(index);
              }}
            >
              {unavailable
                ? <span className={styles.unavailable} aria-hidden="true">{unavailableLabel}</span>
                // eslint-disable-next-line @next/next/no-img-element -- media stays on its own host, and a failed load must advance the local fallback synchronously.
                : <img
                  ref={(image) => {
                    if (image?.complete && item.url) measureSourceRatio(image, item.url);
                  }}
                  className={styles.image}
                  src={item.url ?? undefined}
                  alt=""
                  draggable={false}
                  onLoad={(event) => {
                    if (item.url) measureSourceRatio(event.currentTarget, item.url);
                  }}
                  onError={() => {
                    if (!item.url) return;
                    onFailed(item.key, item.url);
                    if (expired.current[item.key] === item.url) return;
                    expired.current[item.key] = item.url;
                    onPreviewExpired?.();
                  }}
                />}
            </button>
            {tileOverlay?.(item, index)}
            {readonly || !onRemove ? null : <button
              type="button"
              className={styles.remove}
              aria-label={`${removeLabel} ${index + 1}`}
              onClick={() => onRemove(item.key)}
            >
              <span className={styles.removeVisible}><X size={11} aria-hidden="true" /></span>
            </button>}
            {canReorder ? <span className={styles.reorder} data-post-gallery-reorder>
              <button
                type="button"
                className={styles.move}
                aria-label={`${moveLeftLabel} ${index + 1}`}
                disabled={index === 0}
                onClick={() => reorder.move(index, index - 1)}
              ><ChevronLeft size={12} aria-hidden="true" /></button>
              <button
                type="button"
                className={styles.move}
                aria-label={`${moveRightLabel} ${index + 1}`}
                disabled={index === items.length - 1}
                onClick={() => reorder.move(index, index + 1)}
              ><ChevronRight size={12} aria-hidden="true" /></button>
            </span> : null}
          </li>;
        })}
        {canAdd || pending ? <li className={styles.tile} data-post-gallery-add>
          <button type="button" className={styles.add} aria-label={addLabel} onClick={canAdd ? onAdd : undefined} disabled={!canAdd}>
            <Plus size={18} aria-hidden="true" />
          </button>
        </li> : null}
      </ul>
      {reorder.live}
    </div>
    {openIndex === null ? null : <PostGalleryViewer
      items={items}
      index={openIndex}
      onIndexChange={setRequestedIndex}
      onClose={close}
      closeLabel={closeLabel}
      unavailableLabel={unavailableLabel}
    />}
  </>;
}
