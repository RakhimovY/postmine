


import type { Product } from '@/lib/products/shared';

export const FEED_NAME_MAX = 40;
export const FEED_KEYWORD_MAX = 60;
export const FEED_KEYWORDS_MAX = 5;
/** The ids already shown that a next page sends back (feeds-map step 4: at most 1000). */
export const EXCLUDE_POST_IDS_MAX = 1000;

/** The reference card clamp: five lines, then 280 characters, then a `More »` expander. */
const CLAMP_LINES = 5;
const CLAMP_CHARS = 280;

/** Unicode code points, as the server's `char_length` bounds count them. */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** Name bounds of feeds-map step 1: 1..40 code points after trimming. */
export function nameValid(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && codePointLength(trimmed) <= FEED_NAME_MAX;
}

/** Adds the typed but uncommitted keyword text on submit, within the same bounds as the chips. */
export function withDraft(keywords: string[], draft: string): string[] {
  const next = [...keywords];
  const seen = new Set(next.map((keyword) => keyword.toLowerCase()));
  for (const part of draft.split(',')) {
    const keyword = part.trim();
    if (!keyword || seen.has(keyword.toLowerCase())) continue;
    seen.add(keyword.toLowerCase());
    next.push(keyword);
  }
  return next;
}

export function keywordsValid(keywords: string[]): boolean {
  return keywords.length >= 1 && keywords.length <= FEED_KEYWORDS_MAX
    && keywords.every((keyword) => codePointLength(keyword) <= FEED_KEYWORD_MAX);
}

 
export interface FeedProductOption { id: string; name: string; keywords: string[]; main: boolean; }

export function productFeedOptions(products: readonly Product[]): FeedProductOption[] {
  return products.flatMap((product) => {
    const name = product.name?.trim() ?? '';
    if (!name || product.feedKeywords.length === 0) return [];
    return [{ id: product.id, name: Array.from(name).slice(0, FEED_NAME_MAX).join(''), keywords: product.feedKeywords, main: product.main }];
  });
}

export function clampPostText(text: string, chars = CLAMP_CHARS, wordEllipsis = false): { text: string; clamped: boolean } {
  const lines = text.split('\n');
  let visible = lines.length > CLAMP_LINES ? lines.slice(0, CLAMP_LINES).join('\n') : text;
  const points = Array.from(visible);
  if (points.length > chars) {
    visible = points.slice(0, chars).join('');
    // The preview drops the cut word and marks the cut with an ellipsis; the card cuts at the count only.
    if (wordEllipsis) visible = `${visible.replace(/\s\S*$/, '').trimEnd()}…`;
  }
  return { text: visible, clamped: visible !== text };
}

export type ElapsedLabel =
  | { unit: 'now' }
  | { unit: 'minutes' | 'hours' | 'days'; count: number };

/** `35m ago` / `1h ago`: whole elapsed units, never a future time; null when unparseable. */
export function elapsedSince(iso: string | null, now: number): ElapsedLabel | null {
  const time = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(time)) return null;
  const minutes = Math.floor(Math.max(0, now - time) / 60_000);
  if (minutes < 1) return { unit: 'now' };
  if (minutes < 60) return { unit: 'minutes', count: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { unit: 'hours', count: hours };
  return { unit: 'days', count: Math.floor(hours / 24) };
}

/** Only an absolute http(s) URL may become a link or an image source. */
export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/** The post permalink on X; a missing handle keeps the id-only status path. */
export function xPostUrl(handle: string | null, id: string): string {
  return `https://x.com/${handle ? encodeURIComponent(handle.replace(/^@/, '')) : 'i'}/status/${encodeURIComponent(id)}`;
}

/** The author's profile on X (a leading @ is dropped); null without a handle, so "Open profile" is disabled. */
export function xProfileUrl(handle: string | null): string | null {
  return handle ? `https://x.com/${encodeURIComponent(handle.replace(/^@/, ''))}` : null;
}

/** A list id typed alone or inside an `x.com/i/lists/<id>` (or twitter.com) link. */
export function xListIdFrom(input: string): string | null {
  const value = input.trim();
  if (/^\d{1,20}$/.test(value)) return value;
  const match = value.match(/^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/i\/lists\/(\d{1,20})(?:[/?#].*)?$/i);
  return match ? match[1] : null;
}
