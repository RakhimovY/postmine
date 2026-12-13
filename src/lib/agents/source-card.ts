import type { BookmarkRow } from '@/lib/sources/bookmarks/types';
import { normalizeDomain } from '@/lib/url';
import type { XPost, XPostMedia } from '@/lib/x-gateway/types';
import type { SourceTextEntity } from '@/lib/replies/display-text';
import type { AgentFeedItem } from './types';

/**
 * The display shape of a source post, shared by the surfaces that render one and by the server code
 * that resolves it. React-free on purpose: `SharedSourceCard` (a client component) and the composer
 * thread reader (server-only) both depend on this, and neither should depend on the other.
 */
export type SourceCardModel = {
  id: string;
  platform: 'x' | 'reddit' | 'hn' | 'threads';
  authorName: string | null;
  authorHandle: string | null;
  avatarUrl: string | null;
  verified: boolean;
  publishedAt: string | null;
  text: string;
  permalink: string | null;
  metrics: { views?: number | null; likes?: number | null; reposts?: number | null; replies?: number | null };
};

/** Source-card display plus the stable reference that Chat persists when the user chooses it. */
export type SharedSourceCardModel = SourceCardModel & {
  attachmentRef: string;
  kind?: 'bookmark';
  firstSeenAt?: string;
  sourceExternalId?: string;
  media?: XPostMedia[];
  

  urlEntities?: readonly SourceTextEntity[] | null;
  addressedHandles?: readonly (string | null | undefined)[];
};

/** A server-validated inventory reference plus its canonical presentation. */
export type ComposerRecommendationCard = {
  kind: 'donor_post' | 'opportunity';
  ref: string;
  card: SharedSourceCardModel;
};

type DonorCardInput = Pick<XPost,
  'id' | 'text' | 'name' | 'authorUsername' | 'avatarUrl' | 'verified' | 'created_at' | 'url' | 'metrics'>;

type OpportunityCardInput = Pick<AgentFeedItem,
  'id' | 'sourceExternalId' | 'source' | 'sourceThread' | 'authorName' | 'authorAvatarUrl'
  | 'authorVerified' | 'likeCount' | 'replyCount' | 'viewCount'>;

/** Find-only display facts carried through the opportunity projection, not the shared card anatomy. */
export type FindSourceCardMetadata = {
  matchedKeyword: string | null;
  subreddit: string | null;
  points: number | null;
};

type FindSourceCardModel = SharedSourceCardModel & { findMetadata: FindSourceCardMetadata };



const donorPermalink = (url: string | null): string | null => {
  if (!url) return null;
  return normalizeDomain(url) !== null && /^https?:\/\//i.test(url) ? url : null;
};

/** Canonical donor adapter shared by Posts, Chat inventory, and persisted conversation reads. */
export const sourceCardFromDonor = (item: DonorCardInput): SharedSourceCardModel => ({
  id: item.id,
  attachmentRef: item.id,
  platform: 'x',
  authorName: item.name,
  authorHandle: item.authorUsername,
  avatarUrl: item.avatarUrl,
  verified: item.verified,
  publishedAt: item.created_at,
  text: item.text,
  permalink: donorPermalink(item.url),
  metrics: {
    views: item.metrics.impression_count ?? null,
    likes: item.metrics.like_count ?? null,
    replies: item.metrics.reply_count ?? null,
  },
});

/** Canonical Find adapter shared by its active surface and Chat recommendations/history. */
export const sourceCardFromOpportunity = (item: OpportunityCardInput): FindSourceCardModel => ({
  id: item.sourceExternalId ?? item.id,
  attachmentRef: item.id,
  platform: item.source ?? 'x',
  authorName: item.authorName ?? null,
  authorHandle: item.sourceThread?.authorUsername ?? null,
  avatarUrl: item.source === 'x' || !item.source ? item.authorAvatarUrl ?? null : null,
  verified: (item.source === 'x' || !item.source) && item.authorVerified === true,
  publishedAt: item.sourceThread?.createdAt ?? null,
  text: item.sourceThread?.snippet ?? '',
  permalink: item.sourceThread?.url ?? null,
  findMetadata: {
    matchedKeyword: item.sourceThread?.matchedKeyword ?? null,
    subreddit: item.source === 'reddit' ? item.sourceThread?.subreddit ?? null : null,
    // HN's Algolia `points` is normalized into likeCount by the source adapter.
    points: item.source === 'hn' ? item.likeCount ?? null : null,
  },
  metrics: {
    views: item.source === 'x' || !item.source ? item.viewCount ?? null : null,
    likes: item.likeCount ?? null,
    replies: item.replyCount ?? null,
  },
});

/** Canonical private-bookmark adapter. Its row UUID is the Chat attachment identity. */
export const toBookmarkSourceCard = (row: BookmarkRow): SharedSourceCardModel => ({
  kind: 'bookmark',
  id: row.id,
  attachmentRef: row.id,
  platform: 'x',
  authorName: row.author_name,
  authorHandle: row.author_username,
  avatarUrl: row.author_avatar_url,
  verified: row.author_verified,
  publishedAt: row.posted_at,
  firstSeenAt: row.first_seen_at,
  text: row.text,
  

  urlEntities: row.url_entities,
  permalink: row.post_url,
  media: row.media.map((item) => ({
    type: item.type,
    url: item.url,
    previewImageUrl: item.preview_url,
    altText: item.alt,
  })),
  metrics: row.metrics,
  sourceExternalId: row.x_post_id,
});



export type ResolvedSourceCardModel = SourceCardModel & Partial<
  Omit<SharedSourceCardModel, keyof SourceCardModel>
>;

export type SourceCardResolution =
  | { state: 'ready'; card: ResolvedSourceCardModel }
  | { state: 'reference' }
  | { state: 'unavailable' };
