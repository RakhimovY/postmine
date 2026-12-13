


import { inspectPostFacts } from '@/lib/post-analysis';
import type { AdminClient, RepliesScope } from '@/lib/replies/store';
import type { TwitterApiRawTweet } from '@/lib/x-gateway/types';

import { matchExcludedTopics } from './exclude-topics';
import { createdAtMs, mapEntities } from './post';
import type { ExcludeTopic } from './presets';
import { FEEDS_WINDOW_HOURS } from './query';

export type FeedsDropReason =
  | 'excluded_id'
  | 'retweet_or_reply'
  | 'min_likes'
  | 'too_old'
  | 'empty_text'
  | 'author'
  | 'exclude_topic';

export interface FeedsFilterOptions {
  excludedIds: ReadonlySet<string>;
  excludeTopics: readonly ExcludeTopic[];
  minLikes: number;
  nowMs: number;
}

/** First failing rule, or null when the row passes every pre-relevance rule. */
export function feedsDropReason(tweet: TwitterApiRawTweet, options: FeedsFilterOptions): FeedsDropReason | null {
  const facts = inspectPostFacts(tweet);
  if (!facts.id || options.excludedIds.has(facts.id)) return 'excluded_id';
  if (facts.objectRetweetReference || facts.isRetweet || facts.isReply || facts.stringReplyId) {
    return 'retweet_or_reply';
  }
  if ((facts.likes ?? 0) < options.minLikes) return 'min_likes';
  const created = createdAtMs(tweet);
  if (created === null || options.nowMs - created > FEEDS_WINDOW_HOURS * 3_600_000) return 'too_old';
  if (facts.text === null || facts.text.trim().length === 0) return 'empty_text';
  if (!facts.author.present || !facts.author.id || facts.author.automated || facts.author.unavailable || facts.author.protected) return 'author';
  if (options.excludeTopics.length > 0) {
    const entities = mapEntities(tweet);
    const matched = matchExcludedTopics({
      text: facts.text,
      hashtags: entities?.hashtags ?? [],
      cashtags: entities?.cashtags ?? [],
      urls: (entities?.urls ?? []).flatMap((url) => url.expanded_url ?? url.url ?? []),
      // Captured provider shape: the sensitive flag rides on the author; a tweet-level flag counts too.
      possiblySensitive: facts.author.sensitive || facts.sensitive,
    });
    if (matched.some((topic) => options.excludeTopics.includes(topic))) return 'exclude_topic';
  }
  return null;
}

/**
 * Ids among `postIds` that this account already replied to: a replies_posts row of the same
 * tenant triple authored by the account itself, whose immediate parent is the post. An opened
 * X intent never lands there, so it never counts as a reply.
 */
export async function repliedPostIds(
  admin: AdminClient,
  scope: RepliesScope,
  postIds: readonly string[],
): Promise<Set<string>> {
  if (postIds.length === 0) return new Set();
  const { data, error } = await admin.from('replies_posts')
    .select('immediate_parent_id')
    .eq('workspace_id', scope.workspaceId)
    .eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId)
    .eq('author_id', scope.xAccountId)
    .in('immediate_parent_id', [...postIds]);
  if (error) throw new Error(`feeds replied lookup failed: ${error.message}`);
  return new Set((data ?? []).map((row: { immediate_parent_id: string }) => row.immediate_parent_id));
}
