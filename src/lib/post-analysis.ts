import 'server-only';

import { createHash } from 'node:crypto';
import type { TwitterApiRawAuthor, TwitterApiRawTweet } from '@/lib/x-gateway/types';

/** Structural observations only. Admission and its rule order belong to each scenario. */
export function inspectAuthorFacts(raw: TwitterApiRawAuthor | null | undefined) {
  return {
    present: raw !== null && typeof raw === 'object',
    id: typeof raw?.id === 'string' ? raw.id : null,
    unavailable: raw?.unavailable === true,
    protected: raw?.protected === true,
    automated: raw?.isAutomated === true,
    sensitive: raw?.possiblySensitive === true,
  };
}

export function inspectPostFacts(raw: TwitterApiRawTweet) {
  const media = raw.extendedEntities?.media;
  const urls = raw.entities?.urls;
  return {
    id: typeof raw.id === 'string' ? raw.id : null,
    text: typeof raw.text === 'string' ? raw.text : null,
    likes: typeof raw.likeCount === 'number' ? raw.likeCount : null,
    isReply: raw.isReply === true,
    replyId: Boolean(raw.inReplyToId),
    stringReplyId: typeof raw.inReplyToId === 'string' && raw.inReplyToId.length > 0,
    replyUserId: Boolean(raw.inReplyToUserId),
    isRetweet: raw.isRetweet === true,
    retweetReference: Boolean(raw.retweeted_tweet),
    objectRetweetReference: raw.retweeted_tweet !== null && typeof raw.retweeted_tweet === 'object',
    quoteReference: Boolean(raw.quoted_tweet),
    conversationFragment: Boolean(raw.conversationId && raw.conversationId !== raw.id),
    media: Boolean(media && (!Array.isArray(media) || media.length > 0)),
    urls: Boolean(urls && (!Array.isArray(urls) || urls.length > 0)),
    unavailable: raw.unavailable === true,
    sensitive: raw.possiblySensitive === true,
    ad: raw.isAd === true,
    promoted: raw.promoted === true,
    author: inspectAuthorFacts(raw.author),
  };
}

export const FEEDS_SEMANTIC_RULES_VERSION = 'feeds-cosine-v1';
export const FEEDS_SEMANTIC_PURPOSE = 'feeds-topic-relevance';

/** Closed server-resolved identity; pagination, metrics and provider accounting never enter it. */
export interface FeedsSemanticParameters {
  query: string;
  source: 'topic-network-first';
  mode: 'top' | 'latest';
  excludeTopics: readonly string[];
  includeReplied: boolean;
  relevanceFloor: number;
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function semanticOwnerHash(scope: { userId: string; workspaceId: string; xAccountId: string }): string {
  return hash(['postmine:feeds-semantic-owner:v1', scope.userId, scope.workspaceId, scope.xAccountId]);
}

export function feedsSemanticKey(input: {
  text: string;
  displayQuery: string;
  model: string;
  purpose: string;
  rulesVersion: string;
  parameters: FeedsSemanticParameters;
}): string {
  const p = input.parameters;
  return hash(['postmine:feeds-semantic-analysis:v1', {
    text: input.text,
    displayQuery: input.displayQuery,
    model: input.model,
    purpose: input.purpose,
    rulesVersion: input.rulesVersion,
    parameters: {
      query: p.query, source: p.source, mode: p.mode,
      excludeTopics: [...new Set(p.excludeTopics)].sort(),
      includeReplied: p.includeReplied, relevanceFloor: p.relevanceFloor,
    },
  }]);
}
