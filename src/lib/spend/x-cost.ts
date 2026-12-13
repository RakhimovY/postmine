import { detectUrls } from '@/lib/platforms/x/links';
import { lookupPrice, priceRefText } from './prices';

export interface XFinalFacts {
  provider: 'twitterapi' | 'official';
  op: string;
  outcome: 'ok' | 'failed';
  rowsReturned: number;
  estimatedCredits: number;
  /** The text the gateway actually sent in a post create (the request body), if any. */
  postText?: string;
}



export function priceXFinalize(facts: XFinalFacts, at: Date): { costUsd: number | null; priceRef: string | null } {
  if (facts.provider === 'twitterapi') {
    const entry = lookupPrice('twitterapi', facts.op, 'credit', at);
    if (!entry) return { costUsd: null, priceRef: null };
    return { costUsd: facts.estimatedCredits * entry.usd, priceRef: priceRefText(entry) };
  }
  const read = facts.op === 'users_me' ? 'user_read' : null;
  if (read) {
    const entry = lookupPrice('official', facts.op, read, at);
    if (!entry) return { costUsd: null, priceRef: null };
    return { costUsd: facts.rowsReturned * entry.usd, priceRef: priceRefText(entry) };
  }
  if (facts.op === 'tweet_create' || facts.op === 'media_metadata') {
    if (facts.outcome !== 'ok') return { costUsd: null, priceRef: null };
    const withUrl = facts.op === 'tweet_create' && detectUrls(facts.postText ?? '').length > 0;
    const entry = lookupPrice('official', facts.op, withUrl ? 'request_with_url' : 'request', at);
    if (!entry) return { costUsd: null, priceRef: null };
    return { costUsd: entry.usd, priceRef: priceRefText(entry) };
  }
  return { costUsd: null, priceRef: null };
}
