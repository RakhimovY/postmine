


import { inspectAuthorFacts } from '@/lib/post-analysis';
import { twitterApiMediaToRaw, type TwitterApiRawTweet } from '@/lib/x-gateway/types';

export interface FeedAuthor {
  id: string | null;
  username: string | null;
  name: string | null;
  profile_image_url: string | null;
  description: string | null;
  followers_count: number | null;
  friends_count: number | null;
  is_blue_verified: boolean;
}

export interface FeedPublicMetrics {
  reply_count: number | null;
  retweet_count: number | null;
  like_count: number | null;
  bookmark_count: number | null;
  impression_count: number | null;
}

export interface FeedMedia {
  media_key: string;
  type: string;
  url: string | null;
  preview_image_url: string | null;
  alt_text: string | null;
}

export interface FeedEntities {
  hashtags: string[];
  cashtags: string[];
  urls: Array<{ url: string | null; expanded_url: string | null; display_url: string | null }>;
  mentions: Array<{ id: string | null; username: string | null }>;
}

export interface FeedQuotedTweet {
  id: string;
  text: string;
  created_at: string | null;
  author: FeedAuthor;
  public_metrics: Record<keyof FeedPublicMetrics, number>;
  media: FeedMedia[];
  entities: FeedEntities | null;
}

export interface FeedPost extends Omit<FeedQuotedTweet, 'public_metrics'> {
  created_at: string;
  public_metrics: FeedPublicMetrics;
  quoted_tweet: FeedQuotedTweet | null;
  /** Cosine relevance to the topic keywords; null for people-feed posts (no relevance stage). */
  relevance: number | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function mapAuthor(raw: unknown): FeedAuthor {
  const author = record(raw);
  return {
    id: text(author?.id),
    username: text(author?.userName),
    name: text(author?.name),
    profile_image_url: text(author?.profilePicture),
    // Captured provider shape carries the bio under author.profile_bio.description (the capture
    // also repeats it as author.description, read only when profile_bio is absent).
    description: text(record(author?.profile_bio)?.description) ?? text(author?.description),
    followers_count: count(author?.followers),
    friends_count: count(author?.following),
    is_blue_verified: author?.isBlueVerified === true,
  };
}

function mapMetrics<T extends 0 | null>(tweet: TwitterApiRawTweet, missing: T): Record<keyof FeedPublicMetrics, number | T> {
  return {
    reply_count: count(tweet.replyCount) ?? missing,
    retweet_count: count(tweet.retweetCount) ?? missing,
    like_count: count(tweet.likeCount) ?? missing,
    bookmark_count: count(tweet.bookmarkCount) ?? missing,
    impression_count: count(tweet.viewCount) ?? missing,
  };
}

function mapMedia(tweet: TwitterApiRawTweet): FeedMedia[] {
  const mapping = twitterApiMediaToRaw(tweet);
  if (!mapping) return [];
  return [...mapping.mediaByKey.values()].map((item) => ({
    media_key: String(item.media_key),
    type: String(item.type),
    url: text(item.url),
    preview_image_url: text(item.preview_image_url),
    alt_text: text(item.alt_text),
  }));
}

/** Tag texts from provider entities (`[{text}]`), falling back to the post text itself. */
function tags(entityList: unknown, body: string, pattern: RegExp): string[] {
  const fromEntities = Array.isArray(entityList)
    ? entityList.flatMap((entry) => {
      const tag = text(record(entry)?.text);
      return tag ? [tag] : [];
    })
    : [];
  const fromText = [...body.matchAll(pattern)].map((match) => match[1]);
  return [...new Set([...fromEntities, ...fromText].map((tag) => tag.toLowerCase()))];
}

const HASHTAG_IN_TEXT = /(?:^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]+)/gu;
const CASHTAG_IN_TEXT = /(?:^|[^\p{L}\p{N}_])\$([A-Za-z][A-Za-z0-9]{0,9})(?![\p{L}\p{N}_])/gu;

export function mapEntities(tweet: TwitterApiRawTweet): FeedEntities | null {
  const entities = record(tweet.entities);
  const body = typeof tweet.text === 'string' ? tweet.text : '';
  if (!entities && !body) return null;
  const urls = Array.isArray(entities?.urls)
    ? entities.urls.flatMap((entry) => {
      const url = record(entry);
      return url ? [{ url: text(url.url), expanded_url: text(url.expanded_url), display_url: text(url.display_url) }] : [];
    })
    : [];
  const mentions = Array.isArray(entities?.user_mentions)
    ? entities.user_mentions.flatMap((entry) => {
      const mention = record(entry);
      return mention
        ? [{ id: text(mention.id_str) ?? text(mention.id), username: text(mention.screen_name) }]
        : [];
    })
    : [];
  return {
    hashtags: tags(entities?.hashtags, body, HASHTAG_IN_TEXT),
    cashtags: tags(entities?.symbols, body, CASHTAG_IN_TEXT),
    urls,
    mentions,
  };
}

function mapQuoted(raw: unknown): FeedQuotedTweet | null {
  const tweet = record(raw) as TwitterApiRawTweet | null;
  const id = text(tweet?.id);
  if (!tweet || !id || inspectAuthorFacts(tweet.author).protected) return null;
  return {
    id,
    text: typeof tweet.text === 'string' ? tweet.text : '',
    created_at: createdAtIso(tweet),
    author: mapAuthor(tweet.author),
    public_metrics: mapMetrics(tweet, 0),
    media: mapMedia(tweet),
    entities: mapEntities(tweet),
  };
}

/** Provider createdAt ("Sat Sep 19 16:30:13 +0000 2026") as epoch ms; null when unparseable. */
export function createdAtMs(tweet: TwitterApiRawTweet): number | null {
  const ms = typeof tweet.createdAt === 'string' ? Date.parse(tweet.createdAt) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
}

function createdAtIso(tweet: TwitterApiRawTweet): string | null {
  const ms = createdAtMs(tweet);
  return ms === null ? null : new Date(ms).toISOString();
}

/** Callers pass only rows the filter stage accepted (id, text and createdAt present). */
export function toFeedPost(tweet: TwitterApiRawTweet, relevance: number | null): FeedPost {
  return {
    id: String(tweet.id),
    text: String(tweet.text),
    created_at: createdAtIso(tweet) ?? '',
    author: mapAuthor(tweet.author),
    public_metrics: mapMetrics(tweet, null),
    media: mapMedia(tweet),
    quoted_tweet: mapQuoted(tweet.quoted_tweet),
    entities: mapEntities(tweet),
    relevance,
  };
}
