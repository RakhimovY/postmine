


import type { XPostMedia } from '@/lib/x-gateway/types';

/**
 * How a card renders its shared parts. `source` is an inbound post somebody else wrote (the flat
 * source-card anatomy, media as a horizontal rail); `readonly` and `editable` are the user's OWN
 * output post, differing only in whether its text is a field. The variant is the ONLY switch the
 * parts accept - there is deliberately no page or surface name anywhere in this module.
 */
export type PostCardVariant = 'source' | 'readonly' | 'editable';



export type PostCardStatusKind = 'used' | 'scheduled' | 'publishing' | 'published';

/** One media tile, already carrying its own stable identity. */
export type PostCardMediaItem = {
  /** Stable identity: a real asset id where one exists, else the content key below. */
  key: string;
  url: string | null;
  alt?: string | null;
};

/** Medium date in the reader's locale, or null when the timestamp is absent or unparsable. */
export function formatPostCardDate(publishedAt: string | null | undefined, locale: string): string | null {
  if (!publishedAt || Number.isNaN(Date.parse(publishedAt))) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(publishedAt));
}

/** Exactly one leading `@`, whatever the stored handle carries. */
export function formatPostCardHandle(handle: string): string {
  return `@${handle.replace(/^@/, '')}`;
}

/** The locale-cased first grapheme of a display name, for an avatar fallback. */
export function postCardAuthorInitial(name: string, locale: string): string | null {
  return [...name.trim()][0]?.toLocaleUpperCase(locale) ?? null;
}

/** The platform's own wordmark text. `x` renders as a glyph, so its label is spoken, not drawn. */
export function postCardPlatformLabel(platform: string): string {
  return platform === 'x' ? 'X'
    : platform === 'hn' ? 'HN'
      : platform === 'threads' ? 'Threads'
        : platform === 'reddit' ? 'Reddit'
          : platform.toUpperCase();
}

/**
 * Source media carries no id of its own (`XPostMedia` is type/url/previewImageUrl/altText), so its
 * identity is the CONTENT: the composite of every field. Distinct tiles therefore keep their key
 * when the list is reordered, which an array index would not.
 *
 * LIMITATION, recorded rather than hidden: two tiles whose every field is identical are
 * indistinguishable, so the second one falls back to an occurrence suffix. That suffix IS
 * order-derived and is not an identity - it exists only to keep React keys unique for a payload
 * that carries no way to tell the duplicates apart.
 */
export function postCardMediaItems(media: readonly XPostMedia[]): readonly PostCardMediaItem[] {
  const seen = new Map<string, number>();
  return media.map((item) => {
    const content = `${item.type}|${item.url ?? ''}|${item.previewImageUrl ?? ''}|${item.altText ?? ''}`;
    const occurrence = (seen.get(content) ?? 0) + 1;
    seen.set(content, occurrence);
    return {
      key: occurrence === 1 ? content : `${content}#${occurrence}`,
      url: item.url ?? item.previewImageUrl,
      alt: item.altText,
    };
  });
}

/**
 * The unavailable tile's accessible name: the author's own alt text still describes what is
 * missing, so it leads, and the surface's "unavailable" sentence follows it.
 */
export function postCardMediaUnavailableLabel(alt: string | null | undefined, unavailableLabel: string | undefined): string | undefined {
  if (!alt) return unavailableLabel;
  return `${alt}. ${unavailableLabel ?? ''}`.trim();
}
