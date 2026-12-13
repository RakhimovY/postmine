/**
 * platforms/weighted.ts
 *
 * The canonical, framework-free character counter for a platform variant. This is
 * the SINGLE source of truth for "how long is this text on platform P" so the
 * three consumers agree exactly:
 *   - the composer card counters (src/components/compose/counters.ts re-exports this),
 *   - the post-gen length enforcement in adaptRound (src/lib/adapt/index.ts),
 *   - the X publish-side validate (weighted) check.
 *
 * X uses twitter-text's weighted length (a URL always counts 23, CJK counts 2);
 * every other platform is plain string length. twitter-text resolves server-side
 * via its ESM default export (the X adapter imports it the same way).
 */

import twitterText from 'twitter-text';
import type { Platform } from './types';

const { parseTweet } = twitterText;

/** Weighted length for one piece of text on a given platform. */
export function weightedLength(platform: Platform, text: string): number {
  if (platform === 'x') {
    return parseTweet(text).weightedLength;
  }
  return text.length;
}
