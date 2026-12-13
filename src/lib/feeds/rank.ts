


import type { FeedPost } from './post';
import type { FeedsMode } from './query';

/** Engagement-only order shared with Mentions; absent counters carry no score. */
export function engagementScore(metrics: { like_count: number | null; retweet_count: number | null; reply_count: number | null }): number {
  return Math.log(1 + (metrics.like_count ?? 0) + 2 * (metrics.retweet_count ?? 0) + 1.5 * (metrics.reply_count ?? 0));
}

export function rankFeedPosts(mode: FeedsMode, posts: readonly FeedPost[]): FeedPost[] {
  const byRecency = (a: FeedPost, b: FeedPost) => Date.parse(b.created_at) - Date.parse(a.created_at);
  if (mode === 'latest') return [...posts].sort(byRecency);
  const emax = Math.max(0, ...posts.map((post) => engagementScore(post.public_metrics)));
  const score = new Map(posts.map((post) => [
    post.id,
    0.5 * (post.relevance ?? 0) + (emax > 0 ? 0.5 * engagementScore(post.public_metrics) / emax : 0),
  ]));
  return [...posts].sort((a, b) => (score.get(b.id) as number) - (score.get(a.id) as number) || byRecency(a, b));
}
