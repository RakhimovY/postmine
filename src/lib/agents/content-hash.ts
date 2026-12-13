


import { createHash } from 'node:crypto';

/**
 * Normalize text for dedup comparison: lower-case, strip URLs (a different
 * shortlink must not defeat dedup), collapse all whitespace to single spaces,
 * drop surrounding punctuation noise, trim. NOT a security boundary - just a
 * stable canonical form for "is this the same post".
 */
export function normalizeForHash(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ') // drop URLs
    .replace(/[^\p{L}\p{N}\s]/gu, ' ') // drop punctuation/emoji, keep letters+digits
    .replace(/\s+/g, ' ')
    .trim();
}

/** The dedup hash of a post's text (sha256 hex of the normalized form). */
export function contentHash(text: string): string {
  return createHash('sha256').update(normalizeForHash(text), 'utf8').digest('hex');
}
