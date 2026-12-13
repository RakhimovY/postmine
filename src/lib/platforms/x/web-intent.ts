


export const X_INTENT_BASE = 'https://x.com/intent/tweet';
export const X_REPLY_INTENT_BASE = 'https://x.com/intent/post';

/** Build a pre-filled X compose URL. `text` is the post body; `url` (optional) the project link. */
export function xWebIntentUrl(text: string, url?: string): string {
  const params = new URLSearchParams();
  params.set('text', text ?? '');
  if (url && url.trim().length > 0) params.set('url', url.trim());
  return `${X_INTENT_BASE}?${params.toString()}`;
}



export function xReplyIntentUrl(tweetId: string | null, text: string, url?: string): string {
  const params = new URLSearchParams();
  params.set('text', text ?? '');
  if (tweetId && tweetId.trim().length > 0) params.set('in_reply_to', tweetId.trim());
  if (url && url.trim().length > 0) params.set('url', url.trim());
  return `${X_REPLY_INTENT_BASE}?${params.toString()}`;
}

/**
 * Resolve the numeric tweet id we reply to. We persist it directly (the dedup key /
 * source_external_id), so prefer that; otherwise parse it from a status permalink
 * `https://x.com/<handle>/status/<id>` (also twitter.com). Returns null when neither
 * yields a plain numeric id - never a fabricated value.
 */
export function resolveTweetId(externalId: string | null, url: string | null): string | null {
  if (externalId && /^\d+$/.test(externalId.trim())) return externalId.trim();
  if (url) {
    const m = url.match(/(?:twitter|x)\.com\/[^/]+\/status(?:es)?\/(\d+)/i);
    if (m) return m[1];
  }
  return null;
}
