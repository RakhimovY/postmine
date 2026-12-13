import { engagementScore } from '@/lib/feeds/rank';
import type { ReplyMessageView, ReplyRootGroupView } from './view-types';

export interface MentionFilters { minLikes: number; minRetweets: number; minViews: number; minFollowers: number; verifiedOnly: boolean }
export const DEFAULT_MENTION_FILTERS: MentionFilters = { minLikes: 0, minRetweets: 0, minViews: 0, minFollowers: 0, verifiedOnly: false };
export interface LoadedMention { target: ReplyMessageView; context: ReplyMessageView | null; /** The stored chain above the target, chronological: the root, then the ancestors (our replies included). */ chain: ReplyMessageView[]; rootId: string }

/** One card per incoming target, retaining only its stored immediate context. */
export function loadedMentions(roots: readonly ReplyRootGroupView[]): LoadedMention[] {
  const mentions = new Map<string, LoadedMention>();
  for (const group of roots) {
    if (group.rootIsTarget && group.root.isTarget) mentions.set(group.root.id, { target: group.root, context: null, chain: [], rootId: group.rootId });
    for (const branch of group.branches) {
      if (!branch.target.isTarget || branch.contextOnly) continue;
      const chain = [group.root, ...branch.ancestors].filter((message) => message.id !== branch.target.id);
      mentions.set(branch.target.id, { target: branch.target, context: branch.ancestors.at(-1) ?? group.root, chain, rootId: group.rootId });
    }
  }
  return [...mentions.values()];
}

export function filterMentions(mentions: readonly LoadedMention[], filters: MentionFilters, sort: 'top' | 'latest', hiddenAuthors: ReadonlySet<string>): LoadedMention[] {
  const matchesMinimum = (value: number | null | undefined, minimum: number) => minimum === 0 || (value != null && value >= minimum);
  const result = mentions.filter(({ target }) => !hiddenAuthors.has(target.author.id)
    && matchesMinimum(target.metrics?.likes, filters.minLikes)
    && matchesMinimum(target.metrics?.reposts, filters.minRetweets)
    && matchesMinimum(target.metrics?.views, filters.minViews)
    && matchesMinimum(target.author.followersCount, filters.minFollowers)
    && (!filters.verifiedOnly || target.author.verified === true));
  const score = ({ target }: LoadedMention) => engagementScore({ like_count: target.metrics?.likes ?? null, retweet_count: target.metrics?.reposts ?? null, reply_count: target.metrics?.replies ?? null });
  const created = ({ target }: LoadedMention) => target.createdAt ? Date.parse(target.createdAt) || 0 : 0;
  return result.sort((a, b) => (sort === 'top' ? score(b) - score(a) : 0) || created(b) - created(a));
}

