import 'server-only';




import { logEvent, logWarn } from '@/lib/log';
import type { XGateway } from '@/lib/x-gateway';
import type { XScope } from '@/lib/x-gateway/ledger';
import { optionalString, twitterApiTweetToRawX, type TwitterApiRawTweet } from '@/lib/x-gateway/types';
import { expandShortUrls } from '@/lib/replies/post-presentation';
import type { ReplyAiMedia, ReplyAiNode, ReplyAiQuote } from './reply-context';

/** Ancestors fetched at most. After this many, a parent still present stops the walk (chain `truncated`). */
export const X_POST_CHAIN_DEPTH_CAP = 10;

 
const MEDIA_ONLY_TARGET_TEXT = '[post without text, media only]';

export type XPostChainError = 'target_lookup_unavailable' | 'reply_target_unavailable' | 'reply_chain_invalid';

/** `complete`: the root was reached. `partial`: a parent was missing or not found. `truncated`: the depth cap stopped the walk. */
export type XPostChainStatus = 'complete' | 'partial' | 'truncated';

export type XPostChain = {
  target: ReplyAiNode;
  /** Root-first; the target is excluded. */
  ancestors: ReplyAiNode[];
  chain: XPostChainStatus;
};

type Lookup = { kind: 'found'; tweet: TwitterApiRawTweet } | { kind: 'missing' } | { kind: 'unavailable' };

async function lookup(gateway: Pick<XGateway, 'tweetsByIds'>, scope: XScope, id: string): Promise<Lookup> {
  const result = await gateway.tweetsByIds({ ids: [id], scope });
  if (!result.ok) {
    // Pause and failure both refuse the request; an invalid request is a defect here (ids are validated), so it is logged.
    if (result.reason === 'invalid_request') logWarn('x-post-generate', 'lookup_invalid_request', { op: 'tweets_by_ids', feature: scope.feature });
    return { kind: 'unavailable' };
  }
  const tweet = result.tweets.find((candidate) => optionalString(candidate.id) === id);
  return tweet ? { kind: 'found', tweet } : { kind: 'missing' };
}

/** The immediate parent through the canonical mapper: `replied_to` only, present only when non-empty. */
function parentIdOf(tweet: TwitterApiRawTweet): string | null {
  const parent = (twitterApiTweetToRawX(tweet).referenced_tweets ?? []).find((reference) => reference.type === 'replied_to');
  return parent ? optionalString(parent.id) : null;
}

/** The tweet's t.co links as `expandShortUrls` entities; the provider's `expanded_url` is the destination. */
function shortUrlsOf(tweet: TwitterApiRawTweet): Array<{ url: string; expandedUrl: string }> {
  const urls = tweet.entities?.urls;
  if (!Array.isArray(urls)) return [];
  return urls.flatMap((entry: unknown) => {
    const link = entry as { url?: unknown; expanded_url?: unknown } | null;
    const url = optionalString(link?.url);
    const expandedUrl = optionalString(link?.expanded_url);
    return url && expandedUrl ? [{ url, expandedUrl }] : [];
  });
}

/** A tweet's own content: its text with each t.co link replaced by the expanded URL (null when blank), and its attached media. */
function contentOf(tweet: TwitterApiRawTweet): { text: string | null; media: ReplyAiMedia[] } {
  const text = typeof tweet.text === 'string' && tweet.text.trim() ? expandShortUrls(tweet.text, shortUrlsOf(tweet)) : null;
  // Every recognized photo, video or GIF, with or without a provider media_key; a video or GIF image is its poster frame.
  const extended = tweet.extendedEntities?.media;
  const media = (Array.isArray(extended) ? extended : []).flatMap((entry: unknown) => {
    const item = entry as { type?: unknown; ext_alt_text?: unknown; media_url_https?: unknown; video_info?: { preview_image_url?: unknown } | null } | null;
    const type = item?.type;
    if (type !== 'photo' && type !== 'video' && type !== 'animated_gif') return [];
    return [{ type: type as ReplyAiMedia['type'], altText: optionalString(item?.ext_alt_text), url: optionalString(item?.media_url_https) ?? optionalString(item?.video_info?.preview_image_url) }];
  });
  return { text, media };
}

function nodeOf(tweet: TwitterApiRawTweet, xAccountId: string): ReplyAiNode {
  const author = tweet.author ?? null;
  const { text, media } = contentOf(tweet);
  return {
    id: optionalString(tweet.id) ?? '',
    text,
    authorHandle: optionalString(author?.userName),
    authorName: optionalString(author?.name),
    speakerRole: optionalString(author?.id) === xAccountId ? 'self' : 'other',
    quoted: quotedOfTweet(tweet.quoted_tweet),
    ...(media.length > 0 ? { media } : {}),
  };
}

/** The quoted post inline on a tweet (`quoted_tweet`): text, author handle and media; null when it has neither text nor media (deleted or protected quote). */
function quotedOfTweet(tweet: TwitterApiRawTweet | null | undefined): ReplyAiQuote | null {
  if (!tweet) return null;
  const { text, media } = contentOf(tweet);
  if (text === null && media.length === 0) return null;
  return { text, authorHandle: optionalString(tweet.author?.userName), ...(media.length > 0 ? { media } : {}) };
}

/**
 * Walks the chain of `postId` upward. Returns the target and root-first ancestors, or the refusal for the whole request.
 * Any gateway failure or pause, on the target or any ancestor, refuses the request: no partial generation is built
 * from a failed lookup. A missing or not-found parent yields the fetched prefix (`partial`).
 */
export async function walkXPostChain(gateway: Pick<XGateway, 'tweetsByIds'>, scope: XScope, postId: string,
  xAccountId: string): Promise<{ ok: true; value: XPostChain } | { ok: false; error: XPostChainError }> {
  const first = await lookup(gateway, scope, postId);
  if (first.kind === 'unavailable') return { ok: false, error: 'target_lookup_unavailable' };
  if (first.kind === 'missing') return { ok: false, error: 'reply_target_unavailable' };
  const author = first.tweet.author;
  const profileBio = author?.profile_bio as { description?: unknown } | null | undefined;
  // Log only (`textOnlyLink`): the raw text is only t.co links, before expansion.
  const shortLinkOnly = typeof first.tweet.text === 'string' && /^(https:\/\/t\.co\/\S+\s*)+$/.test(first.tweet.text.trim());
  const target: ReplyAiNode = { ...nodeOf(first.tweet, xAccountId), authorBio: optionalString(author?.description) ?? optionalString(profileBio?.description), shortLinkOnly };
   
  if (target.text === null) {
    if (!target.media) return { ok: false, error: 'reply_target_unavailable' };
    target.text = MEDIA_ONLY_TARGET_TEXT;
  }

  const ancestors: ReplyAiNode[] = []; // nearest first while walking
  const seen = new Set([postId]);
  let parentId = parentIdOf(first.tweet);
  let chain: XPostChainStatus = 'complete';
  while (parentId !== null) {
    // A parent that is not digits, repeats an id in the chain (a cycle, or the current node) is refused before any lookup.
    if (!/^\d+$/.test(parentId) || seen.has(parentId)) return { ok: false, error: 'reply_chain_invalid' };
    if (ancestors.length === X_POST_CHAIN_DEPTH_CAP) { chain = 'truncated'; break; }
    const parent = await lookup(gateway, scope, parentId);
    if (parent.kind === 'unavailable') return { ok: false, error: 'target_lookup_unavailable' };
    if (parent.kind === 'missing') { chain = 'partial'; break; }
    seen.add(parentId);
    ancestors.push(nodeOf(parent.tweet, xAccountId));
    parentId = parentIdOf(parent.tweet);
  }
  if (chain !== 'complete') {
    // Server-side provenance only: never shown in reply text, panel or toast.
    logEvent('x-post-generate', 'chain', { chain, ancestors: ancestors.length, scopeId: scope.scopeId });
  }
  return { ok: true, value: { target, ancestors: ancestors.reverse(), chain } };
}
