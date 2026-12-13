


import type { XRepliesRawMedia,
XRepliesRawTweet,
XRepliesRawUser, } from '@/lib/x-gateway/types';

export interface NormalizedXPostMetrics {
  views: number | null;
  likes: number | null;
  replies: number | null;
  saved: number | null;
  reposts: number | null;
  quotes: number | null;
}

export interface NormalizedXPostMedia {
  type: string;
  url: string | null;
  previewImageUrl: string | null;
  altText: string | null;
}

 
export interface NormalizedXPostUrlEntity {
  /** The t.co shortener exactly as it appears in the post text. */
  url: string;
  /** The provider-unwrapped destination the display layer prefers over the raw t.co. */
  expandedUrl: string;
  /** The provider display form, kept verbatim (the display layer still renders href == label). */
  displayUrl: string;
}

export interface NormalizedXPost {
  xPostId: string;
  authorId: string;
  /** Display text (note_tweet body preferred, t.co media links stripped upstream by X text). */
  text: string;
  /** Verbatim long-form body when X carried a note_tweet. */
  noteText: string | null;
  createdAt: string | null;
  conversationId: string | null;
  immediateParentId: string | null;
  referencedPosts: Array<{ type: string; id: string }>;
  mentionUserIds: string[];
  inReplyToUserId: string | null;
  editHistoryTweetIds: string[];
  metrics: NormalizedXPostMetrics;
  replySettings: string | null;
  media: NormalizedXPostMedia[];
  

  urlEntities?: NormalizedXPostUrlEntity[];
  availability: 'available' | 'unavailable' | 'deleted' | 'protected';
}

export type NormalizeRejection =
  | 'missing_id'
  | 'missing_author'
  | 'missing_text'
  | 'declared_reply_missing_parent';

export type NormalizeOutcome =
  | { ok: true; post: NormalizedXPost }
  | { ok: false; reason: NormalizeRejection; xPostId: string | null };

export interface NormalizedAuthor {
  authorId: string;
  username: string | null;
  name: string | null;
  avatarUrl: string | null;
  followersCount: number | null;
  verified: boolean | null;
}

/** Merge duplicate/partial provider evidence without erasing any non-empty field. */
export function mergeAuthorFields(previous: NormalizedAuthor | undefined, incoming: NormalizedAuthor): NormalizedAuthor {
  return {
    authorId: incoming.authorId,
    username: incoming.username?.trim() ? incoming.username : previous?.username ?? null,
    name: incoming.name?.trim() ? incoming.name : previous?.name ?? null,
    avatarUrl: incoming.avatarUrl?.trim() ? incoming.avatarUrl : previous?.avatarUrl ?? null,
    followersCount: incoming.followersCount ?? previous?.followersCount ?? null,
    verified: incoming.verified ?? previous?.verified ?? null,
  };
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function nullableMetric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function normalizeMetrics(raw: unknown): NormalizedXPostMetrics {
  const metrics = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    views: nullableMetric(metrics.impression_count),
    likes: nullableMetric(metrics.like_count),
    replies: nullableMetric(metrics.reply_count),
    saved: nullableMetric(metrics.bookmark_count),
    reposts: nullableMetric(metrics.retweet_count),
    quotes: nullableMetric(metrics.quote_count),
  };
}

function normalizeMediaKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((key): key is string => typeof key === 'string' && key.length > 0);
}

function normalizeMedia(
  keys: string[],
  mediaByKey: Map<string, XRepliesRawMedia> | null,
): NormalizedXPostMedia[] {
  if (keys.length === 0) return [];
  const media: NormalizedXPostMedia[] = [];
  for (const key of keys) {
    const item = mediaByKey?.get(key);
    if (!item) continue;
    const type = optionalString(item.type);
    if (!type) continue;
    media.push({
      type,
      url: optionalString(item.url),
      previewImageUrl: optionalString(item.preview_image_url),
      altText: optionalString(item.alt_text),
    });
  }
  return media;
}



function normalizeUrlEntities(value: unknown): NormalizedXPostUrlEntity[] {
  if (!Array.isArray(value)) return [];
  const entities: NormalizedXPostUrlEntity[] = [];
  for (const entry of value) {
    const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
    if (!record) continue;
    const url = optionalString(record.url);
    const expandedUrl = optionalString(record.expanded_url);
    const displayUrl = optionalString(record.display_url);
    if (!url || !expandedUrl || !displayUrl) continue;
    entities.push({ url, expandedUrl, displayUrl });
  }
  return entities;
}

/**
 * Normalize ONE raw X post. Quarantine reasons are distinct so the sync lane can log a
 * quarantined declared reply (a relationship problem) apart from a broken envelope.
 */
export function normalizeXPost(
  tweet: XRepliesRawTweet,
  mediaByKey: Map<string, XRepliesRawMedia> | null = null,
): NormalizeOutcome {
  const xPostId = optionalString(tweet.id);
  if (!xPostId) return { ok: false, reason: 'missing_id', xPostId: null };
  const authorId = optionalString(tweet.author_id);
  if (!authorId) return { ok: false, reason: 'missing_author', xPostId };

  const rawText = typeof tweet.text === 'string' ? tweet.text : null;
  const noteText = optionalString(tweet.note_tweet?.text);
  if (rawText === null && noteText === null) {
    return { ok: false, reason: 'missing_text', xPostId };
  }
  const text = noteText ?? rawText!;

  const referenced: Array<{ type: string; id: string }> = [];
  let declaredReplyParent: string | null = null;
  let declaredReplyMalformed = false;
  if (Array.isArray(tweet.referenced_tweets)) {
    for (const reference of tweet.referenced_tweets) {
      const type = optionalString(reference?.type);
      const id = optionalString(reference?.id);
      if (type === 'replied_to') {
        if (!id) {
          declaredReplyMalformed = true;
          continue;
        }
        declaredReplyParent = id;
      }
      if (type && id) referenced.push({ type, id });
    }
  }
  if (declaredReplyMalformed && !declaredReplyParent) {
    return { ok: false, reason: 'declared_reply_missing_parent', xPostId };
  }

  const mentionUserIds = new Set<string>();
  const mentions = tweet.entities?.mentions;
  if (Array.isArray(mentions)) {
    for (const mention of mentions) {
      const id = optionalString(mention?.id);
      if (id) mentionUserIds.add(id);
    }
  }

  const editHistoryTweetIds = Array.isArray(tweet.edit_history_tweet_ids)
    ? tweet.edit_history_tweet_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];

  return {
    ok: true,
    post: {
      xPostId,
      authorId,
      text,
      noteText,
      createdAt: isoOrNull(tweet.created_at),
      conversationId: optionalString(tweet.conversation_id),
      immediateParentId: declaredReplyParent,
      referencedPosts: referenced,
      mentionUserIds: [...mentionUserIds],
      inReplyToUserId: optionalString(tweet.in_reply_to_user_id),
      editHistoryTweetIds,
      metrics: normalizeMetrics(tweet.public_metrics),
      replySettings: optionalString(tweet.reply_settings),
      media: normalizeMedia(normalizeMediaKeys(tweet.attachments?.media_keys), mediaByKey),
      urlEntities: normalizeUrlEntities(tweet.entities?.urls),
      availability: 'available',
    },
  };
}

/** Author display records from a page's includes.users (identity cache input). */
export function normalizeAuthors(users: readonly XRepliesRawUser[]): NormalizedAuthor[] {
  const authors = new Map<string, NormalizedAuthor>();
  for (const user of users) {
    const authorId = optionalString(user?.id);
    if (!authorId) continue;
    authors.set(authorId, mergeAuthorFields(authors.get(authorId), {
      authorId,
      username: optionalString(user.username),
      name: optionalString(user.name),
      avatarUrl: optionalString(user.profile_image_url),
      followersCount: nullableMetric(user.public_metrics?.followers_count),
      verified: user.verified === true || user.verified_type === 'blue'
        || user.verified_type === 'business' || user.verified_type === 'government'
        ? true
        : typeof user.verified === 'boolean' ? false : null,
    }));
  }
  return [...authors.values()];
}
