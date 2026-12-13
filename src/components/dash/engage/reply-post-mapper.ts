import type { EngagePost } from './engage-post-card';
import type { ReplyAuthorView, ReplyMessageView, ReplyMetricsView } from '../posts/replies/view-types';

/** Factual presentation only: no identity loading, eligibility or action state. */
export type ReplyPostPresentation = Pick<ReplyMessageView, 'id' | 'text' | 'createdAt' | 'metrics' | 'media' | 'urlEntities'> & {
  author: Omit<ReplyAuthorView, 'id' | 'identityState'> & { id: string | null };
};

/** The stored reply counters in the card's metric shape; an absent counter stays null (unknown), never 0. */
export function replyPublicMetrics(metrics: ReplyMetricsView | null): EngagePost['public_metrics'] {
  return { like_count: metrics?.likes ?? null, retweet_count: metrics?.reposts ?? null, reply_count: metrics?.replies ?? null, bookmark_count: metrics?.saved ?? null, impression_count: metrics?.views ?? null };
}

/** Preserve absent metrics/identity, provider entities and stable per-post media keys. */
export function replyPost(message: ReplyPostPresentation): EngagePost {
  return {
    id: message.id, text: message.text ?? '', created_at: message.createdAt, relevance: null, quoted_tweet: null,
    author: { id: message.author.id, username: message.author.handle, name: message.author.name, profile_image_url: message.author.avatarUrl, description: null, followers_count: message.author.followersCount, friends_count: null, is_blue_verified: message.author.verified === true },
    public_metrics: replyPublicMetrics(message.metrics),
    entities: message.urlEntities ? { hashtags: [], cashtags: [], mentions: [], urls: message.urlEntities.map((url) => ({ url: url.url, expanded_url: url.expandedUrl, display_url: url.displayUrl })) } : null,
    media: (message.media ?? []).map((item, index) => ({ media_key: `${message.id}:${index}`, type: item.type, url: item.url, preview_image_url: item.previewImageUrl, alt_text: item.altText })),
  };
}
