import type { MyReply } from '@/lib/replies/my-replies';
import type { OwnPostCounters } from '@/lib/x-analytics/types';
import type { EngagePost } from '../engage/engage-post-card';
import { replyPost, replyPublicMetrics } from '../engage/reply-post-mapper';

export type MyRepliesSort = 'recent' | 'views' | 'likes' | 'interactions';
export interface MyRepliesFilters { sort: MyRepliesSort; hasMedia: boolean; verifiedOnly: boolean; minViews: number; minLikes: number }
export const DEFAULT_MY_REPLIES_FILTERS: MyRepliesFilters = { sort: 'recent', hasMedia: false, verifiedOnly: false, minViews: 0, minLikes: 0 };

export function activeMyRepliesFilters(filters: MyRepliesFilters): number {
  return Number(filters.sort !== 'recent') + Number(filters.hasMedia) + Number(filters.verifiedOnly) + Number(filters.minViews > 0) + Number(filters.minLikes > 0);
}

/** Loaded-page filters only. Sort is server-owned; unknown is not a measured zero. */
export function filterMyReplies(replies: readonly MyReply[], filters: MyRepliesFilters): MyReply[] {
  return replies.filter((reply) => (!filters.hasMedia || reply.hasMedia)
    && (!filters.verifiedOnly || reply.parentAuthor?.verified === true)
    && (filters.minViews === 0 || (reply.metrics.views !== null && reply.metrics.views >= filters.minViews))
    && (filters.minLikes === 0 || (reply.metrics.likes !== null && reply.metrics.likes >= filters.minLikes)));
}

/** Our own reply's stored counters for its sent block; null when no snapshot is stored (every counter unknown), so no row renders. */
export function ownReplyMetrics(metrics: OwnPostCounters): EngagePost['public_metrics'] | null {
  if (Object.values(metrics).every((value) => value === null)) return null;
  return replyPublicMetrics({ ...metrics, saved: metrics.bookmarks });
}

export function myReplyPost(reply: MyReply, author: { name: string | null; handle: string | null; avatarUrl: string | null; verified: boolean }) {
  return replyPost({
    id: reply.postId, text: reply.text, createdAt: reply.createdAt,
    author: { id: null, ...author, followersCount: null },
    metrics: { ...reply.metrics, saved: reply.metrics.bookmarks },
    media: null, urlEntities: null,
  });
}
