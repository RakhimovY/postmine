import { safeHomeImageUrl } from '@/lib/home/contract';
import type { TwitterApiRawTweet } from '@/lib/x-gateway/types';

/** The most image URLs kept per own post (a post carries at most four media items on X). */
export const OWN_POST_MEDIA_LIMIT = 4;

/**
 * CHANGE 68: the image URLs of a timeline tweet, in order: a photo's image, a video's poster frame
 * (`media_url_https`). Only https pbs.twimg.com URLs pass (safeHomeImageUrl); duplicates and items beyond
 * the limit are dropped. Read from the tweet the collector already fetched, so no X call is made.
 */
export function ownPostMediaUrls(raw: TwitterApiRawTweet): string[] {
  const media = raw.extendedEntities?.media;
  if (!Array.isArray(media)) return [];
  const urls: string[] = [];
  for (const item of media) {
    if (typeof item !== 'object' || item === null || !('media_url_https' in item)) continue;
    const url = safeHomeImageUrl(typeof item.media_url_https === 'string' ? item.media_url_https : null);
    if (url === undefined || urls.includes(url)) continue;
    urls.push(url);
    if (urls.length === OWN_POST_MEDIA_LIMIT) break;
  }
  return urls;
}
