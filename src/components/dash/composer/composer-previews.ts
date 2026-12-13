'use client';

import { useEffect, useState } from 'react';
import type { ComposerEntry, ComposerPart } from './composer-client';
import type { FeedMedia } from '@/lib/feeds/post';

/** The signed URL and the asset's own size (the placeholder reserves the box from it). */
export type ComposerPreview = { url: string; width: number | null; height: number | null };

/** The server signs for an hour; the client drops a URL a few minutes before it expires. */
const REFRESH_MARGIN_MS = 5 * 60_000;

/** Page lifetime: a signed URL the client holds, and the ids the server has answered (absent from `cache` = not previewable). */
const cache = new Map<string, { preview: ComposerPreview; expiresAt: number }>();
const answered = new Set<string>();
const inFlight = new Set<string>();

export function composerPhotoAssetIds(entries: readonly ComposerEntry[]): string[] {
  return [...new Set(entries.flatMap((entry) => entry.parts.flatMap((part) => part.photos.map((photo) => photo.assetId))))];
}

function fresh(id: string, now: number): ComposerPreview | null {
  const hit = cache.get(id);
  if (!hit || hit.expiresAt - REFRESH_MARGIN_MS <= now) return null;
  return hit.preview;
}

/**
 * The previews for a list page's photos, and whether any id is still waiting for its answer. One POST per page for the ids the
 * page has not asked for; an error answers them as not previewable (no media) rather than leaving a placeholder forever.
 */
export function useComposerPreviews(assetIds: readonly string[]): { previews: ReadonlyMap<string, ComposerPreview>; pendingIds: ReadonlySet<string> } {
  const key = assetIds.join(',');
  const [clock, setClock] = useState(() => Date.now());
  const [, setVersion] = useState(0);
  useEffect(() => {
    const missing = key === '' ? [] : key.split(',').filter((id) => !inFlight.has(id) && (cache.has(id) ? fresh(id, Date.now()) === null : !answered.has(id)));
    if (missing.length === 0) return;
    missing.forEach((id) => inFlight.add(id));
    let mounted = true;
    void fetch('/api/composer/previews', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assetIds: missing }) })
      .then((response) => (response.ok ? response.json() as Promise<{ previews: Record<string, ComposerPreview> }> : null))
      .then((body) => {
        const now = Date.now();
        for (const id of missing) {
          inFlight.delete(id);
          answered.add(id);
          const preview = body?.previews[id];
          if (preview) cache.set(id, { preview, expiresAt: now + 60 * 60_000 });
        }
        if (mounted) { setClock(now); setVersion((version) => version + 1); }
      })
      .catch(() => {
        for (const id of missing) { inFlight.delete(id); answered.add(id); }
        if (mounted) { setClock(Date.now()); setVersion((version) => version + 1); }
      });
    return () => { mounted = false; };
  }, [key]);
  const now = clock;
  const previews = new Map<string, ComposerPreview>();
  for (const id of assetIds) {
    const preview = fresh(id, now);
    if (preview) previews.set(id, preview);
  }
  const pendingIds = new Set(assetIds.filter((id) => !answered.has(id) && !previews.has(id)));
  return { previews, pendingIds };
}

/** Photos as feed-card media, once their previews land. A photo with no preview yet (or not previewable) is absent. */
export function photoMedia(photos: ComposerPart['photos'], previews: ReadonlyMap<string, ComposerPreview>): FeedMedia[] {
  return photos.flatMap((photo) => {
    const preview = previews.get(photo.assetId);
    return preview ? [{ media_key: photo.assetId, type: 'photo', url: preview.url, preview_image_url: null, alt_text: photo.alt || null }] : [];
  });
}

/** One part's own media: its photos (once their previews land) and its GIF. Another part's media never appears here. */
export function partMedia(part: ComposerPart, previews: ReadonlyMap<string, ComposerPreview>): FeedMedia[] {
  return [
    // A photo with no preview yet (or not previewable) is absent here; the card reserves its box while the previews are pending.
    ...photoMedia(part.photos, previews),
    ...(part.gif ? [{ media_key: part.gif.id, type: 'animated_gif', url: part.gif.url, preview_image_url: part.gif.previewUrl, alt_text: null }] : []),
  ];
}
