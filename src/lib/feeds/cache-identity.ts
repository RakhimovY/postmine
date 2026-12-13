import 'server-only';

import { createHash } from 'node:crypto';
import { FEEDS_RESULT_PROTOCOL, type FeedCacheIdentity } from '@/components/dash/feeds/feeds-api';
import type { MemberSource } from './members';
import { EXCLUDE_TOPICS, FEED_PRESETS, type ExcludeTopic } from './presets';
import { FEEDS_RELEVANCE_FLOOR } from './relevance';
import type { Feed, FeedScope } from './store';

export interface FeedProducerSnapshot {
  feedId: string | null;
  kind: 'topic' | 'people';
  presetSlug: string | null;
  keywords: readonly string[];
  excludeTopics: readonly ExcludeTopic[];
  relevanceFloor: number | null;
  source: MemberSource | null;
  mode: 'top' | 'latest';
  includeReplied: boolean;
   
  relevanceAnchor?: string;
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function feedCacheScope(scope: FeedScope): string {
  return hash(['feeds-reader-owner-v1', scope.workspaceId, scope.userId, scope.xAccountId]);
}

/** Called BEFORE producer dispatch, from the exact owned values used for that dispatch. */
export function feedCacheIdentity(scope: FeedScope, input: FeedProducerSnapshot): FeedCacheIdentity {
  return {
    scope: feedCacheScope(scope),
    protocol: FEEDS_RESULT_PROTOCOL,
    feedId: input.feedId,
    mode: input.mode,
    includeReplied: input.includeReplied,
    config: hash(['feeds-reader-input-v1', {
      ...input,
      keywords: [...input.keywords],
      excludeTopics: EXCLUDE_TOPICS.filter((topic) => input.excludeTopics.includes(topic)),
      source: input.source === null ? null : { ...input.source },
    }]),
  };
}

export function resolvedFeedProducer(feed: Feed, username: string, mode: 'top' | 'latest', includeReplied: boolean, relevanceAnchor?: string): FeedProducerSnapshot {
  const source: MemberSource | null = feed.kind === 'topic' ? null
    : feed.peopleSource === 'x_list' ? { key: `list:${feed.xListId}`, listId: feed.xListId as string }
      : feed.peopleSource === 'engaged' ? { key: 'engaged' }
        : { key: feed.peopleSource as 'followers' | 'following', userName: username };
  return {
    feedId: feed.id,
    kind: feed.kind,
    presetSlug: feed.presetSlug,
    keywords: [...feed.keywords],
    excludeTopics: [...feed.excludeTopics],
    relevanceFloor: feed.kind === 'topic'
      ? FEED_PRESETS.find((preset) => preset.slug === feed.presetSlug)?.relevanceFloor ?? FEEDS_RELEVANCE_FLOOR : null,
    source,
    mode: feed.kind === 'people' ? 'latest' : mode,
    includeReplied,
    relevanceAnchor,
  };
}

export function feedCacheVariants(scope: FeedScope, feed: Feed, username: string, relevanceAnchor?: string): FeedCacheIdentity[] {
  return (feed.kind === 'topic' ? ['top', 'latest'] as const : ['latest'] as const)
    .flatMap((mode) => [false, true].map((includeReplied) =>
      feedCacheIdentity(scope, resolvedFeedProducer(feed, username, mode, includeReplied, relevanceAnchor))));
}
