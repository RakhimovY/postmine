import type { EngagePost } from '@/components/dash/engage/engage-post-card';
import type { OwnPost } from '@/lib/x-analytics/types';

/**
 * Our own stored post as the shared post card's data. Only what we stored is mapped: the text, the date,
 * the latest counters (views, likes, reposts, replies, bookmarks; quotes have no card slot). The author is the
 * session's own account (name and handle, as the sidebar shows them; `identity.handle` carries an `@`, stripped
 * here). The stored image URLs (CHANGE 68) are the photos. Not stored, so absent: the author avatar here (the
 * caller passes it). No X call.
 */
export function ownPostAsEngagePost(post: OwnPost, identity: { name: string; handle: string } | null, media: readonly string[] = []): EngagePost {
  const latest = post.latest;
  const handle = identity?.handle.replace(/^@/, '') || null;
  return {
    id: post.postId,
    text: post.text,
    created_at: post.createdAt,
    author: {
      id: null, username: handle, name: identity?.name || null, profile_image_url: null,
      description: null, followers_count: null, friends_count: null, is_blue_verified: false,
    },
    public_metrics: {
      impression_count: latest?.views ?? null,
      like_count: latest?.likes ?? null,
      retweet_count: latest?.reposts ?? null,
      reply_count: latest?.replies ?? null,
      bookmark_count: latest?.bookmarks ?? null,
    },
    media: media.map((url, index) => ({ media_key: `${post.postId}-${index}`, type: 'photo', url, preview_image_url: url, alt_text: null })),
    entities: null,
    quoted_tweet: null,
    relevance: null,
  };
}
