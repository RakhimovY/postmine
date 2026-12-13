


/** The stored provider url entity shape, as it rides to the view (`replies_posts.url_entities`). */
export type SourceTextEntity = {
  url: string;
  expandedUrl: string;
  displayUrl?: string | null;
};



export type SourceLinkPreview = {
  url: string;
  title: string | null;
  description: string | null;
  imageUrl: string | null;
  siteName: string | null;
};



const MEDIA_ENTITY_URL = /^https:\/\/(?:x|twitter)\.com\/[^/]+\/status\/(\d+)\/(?:photo|video)\/\d+$/;

/** True when the entity provably points at a photo/video of the post `postId` identifies. */
export function isMediaDuplicateEntity(
  entity: SourceTextEntity | null | undefined,
  postId: string | null | undefined,
): boolean {
  if (!entity?.expandedUrl || !postId) return false;
  const match = MEDIA_ENTITY_URL.exec(entity.expandedUrl);
  return match !== null && match[1] === postId;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');



export function stripMediaDuplicateUrls(
  text: string | null | undefined,
  urlEntities: readonly SourceTextEntity[] | null | undefined,
  postId: string | null | undefined,
  rendersMedia: boolean,
): string {
  const value = text ?? '';
  if (!value || !rendersMedia) return value;
  const duplicates = (urlEntities ?? []).filter((entity) => isMediaDuplicateEntity(entity, postId));
  if (duplicates.length === 0) return value;
  let projected = value;
  for (const entity of duplicates) {
    if (!entity.url) continue;
    // The horizontal run before the link goes with it, so "... learn more. https://t.co/x" leaves
    // no dangling space; a newline is structure the author wrote and survives.
    projected = projected.replace(
      new RegExp(`[ \\t]*${escapeRegExp(entity.url)}(?![A-Za-z0-9])`, 'g'),
      '',
    );
  }
  return projected.replace(/[ \t]+$/gm, '').trimEnd();
}

const LEADING_MENTION = /^@([A-Za-z0-9_]{1,15})\s+/;



export function stripLeadingAddressMention(
  value: string | null,
  addressedHandles: readonly (string | null | undefined)[],
): string | null {
  if (value === null) return null;
  const handles = new Set(
    addressedHandles
      .filter((handle): handle is string => typeof handle === 'string' && handle.length > 0)
      .map((handle) => handle.replace(/^@/, '').toLowerCase()),
  );
  if (handles.size === 0) return value;
  let projected = value;
  for (;;) {
    const match = LEADING_MENTION.exec(projected);
    if (!match || !handles.has(match[1].toLowerCase())) return projected;
    projected = projected.slice(match[0].length).trimStart();
  }
}



export type SourceTextSegment =
  | { kind: 'text'; value: string }
  | { kind: 'link'; href: string; label: string };



export function toSourceTextSegments(
  text: string | null | undefined,
  urlEntities: readonly SourceTextEntity[] | null | undefined,
): SourceTextSegment[] {
  const value = text ?? '';
  if (!value) return [];
  const entities = (urlEntities ?? []).filter((entity) => entity?.url && entity.expandedUrl);
  if (entities.length === 0) return [{ kind: 'text', value }];

  const hits: { start: number; end: number; entity: SourceTextEntity }[] = [];
  for (const entity of entities) {
    let from = 0;
    for (;;) {
      const index = value.indexOf(entity.url, from);
      if (index === -1) break;
      const next = value[index + entity.url.length];
      // A longer t.co slug is a DIFFERENT link; only a whole-token match belongs to this entity.
      if (next === undefined || !/[A-Za-z0-9]/.test(next)) {
        hits.push({ start: index, end: index + entity.url.length, entity });
      }
      from = index + entity.url.length;
    }
  }
  hits.sort((left, right) => left.start - right.start || right.end - left.end);

  const segments: SourceTextSegment[] = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start < cursor) continue;
    if (hit.start > cursor) segments.push({ kind: 'text', value: value.slice(cursor, hit.start) });
    segments.push({
      kind: 'link',
      href: hit.entity.expandedUrl,
      label: hit.entity.displayUrl || hit.entity.expandedUrl,
    });
    cursor = hit.end;
  }
  if (cursor < value.length) segments.push({ kind: 'text', value: value.slice(cursor) });
  return segments;
}
