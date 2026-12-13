import 'server-only';

import type { ReplyAuthor, ReplyMetrics } from './contract';
import type * as store from './store';

export function authorFrom(row: store.AuthorRow | undefined, authorId: string): ReplyAuthor {
  if (!row) {
    return { id: authorId, name: null, username: null, avatarUrl: null, identityState: 'loading', followersCount: null, verified: null };
  }
  return {
    id: authorId,
    name: row.name,
    username: row.username,
    avatarUrl: row.avatar_url,
    identityState: row.identity_state,
    followersCount: row.followers_count,
    verified: row.verified,
  };
}

export function metricsFrom(row: store.PostRow | undefined): ReplyMetrics | null {
  if (!row) return null;
  const raw = (row.metrics ?? {}) as Record<string, unknown>;
  const num = (key: string): number | null =>
    typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? (raw[key] as number) : null;
  return {
    views: num('views'),
    likes: num('likes'),
    replies: num('replies'),
    saved: num('saved'),
    reposts: num('reposts'),
    quotes: num('quotes'),
    fetchedAt: row.fetched_at,
  };
}

/** The persisted media entities of one post row (typed, never guessed). */
export function mediaFrom(row: store.PostRow): Array<{ type: string; url: string | null; previewImageUrl: string | null; altText: string | null }> | null {
  const raw = row.media;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const media: Array<{ type: string; url: string | null; previewImageUrl: string | null; altText: string | null }> = [];
  for (const item of raw) {
    const type = typeof item?.type === 'string' && item.type.length > 0 ? item.type : null;
    if (!type) continue;
    media.push({
      type,
      url: typeof item?.url === 'string' && item.url.length > 0 ? item.url : null,
      previewImageUrl: typeof item?.previewImageUrl === 'string' && item.previewImageUrl.length > 0 ? item.previewImageUrl : null,
      altText: typeof item?.altText === 'string' && item.altText.length > 0 ? item.altText : null,
    });
  }
  return media.length > 0 ? media : null;
}



export function urlEntitiesFrom(row: store.PostRow): Array<{ url: string; expandedUrl: string; displayUrl: string }> | null {
  const raw = row.url_entities;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const entities: Array<{ url: string; expandedUrl: string; displayUrl: string }> = [];
  for (const item of raw) {
    const url = typeof item?.url === 'string' && item.url.length > 0 ? item.url : null;
    const expandedUrl = typeof item?.expandedUrl === 'string' && item.expandedUrl.length > 0 ? item.expandedUrl : null;
    const displayUrl = typeof item?.displayUrl === 'string' && item.displayUrl.length > 0 ? item.displayUrl : null;
    if (!url || !expandedUrl || !displayUrl) continue;
    entities.push({ url, expandedUrl, displayUrl });
  }
  return entities.length > 0 ? entities : null;
}

/** The post text with each stored short link replaced by its expanded URL (from the stored entities; no fetch). */
export function expandShortUrls(text: string, entities: ReadonlyArray<{ url: string; expandedUrl: string }> | null | undefined): string {
  let expanded = text;
  for (const entity of entities ?? []) expanded = expanded.split(entity.url).join(entity.expandedUrl);
  return expanded;
}

export function textFrom(row: store.PostRow): string | null {
  return row.availability === 'available' ? row.note_text ?? row.text : row.text;
}

export function quotedPostIdFrom(row: store.PostRow): string | null {
  return (row.referenced_posts ?? []).find(
    (reference) => reference?.type === 'quoted' && typeof reference.id === 'string' && reference.id.length > 0,
  )?.id ?? null;
}
