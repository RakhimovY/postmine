


import type { Feed } from '@/lib/feeds/store';
import type { FeedPost } from '@/lib/feeds/post';
import type { ExcludeTopic } from '@/lib/feeds/presets';
import { z } from 'zod';

/** Bump together for incompatible post/cursor/ranking contracts on GET and BOTH page routes. */
export const FEEDS_RESULT_PROTOCOL = 'feeds-reader-v1';

export interface FeedCacheIdentity {
  scope: string;
  config: string;
  protocol: string;
  feedId: string | null;
  mode: 'top' | 'latest';
  includeReplied: boolean;
}

export interface FeedCacheAuthority {
  scope: string;
  protocol: string;
  identities: FeedCacheIdentity[];
}

export interface FeedRepliedProof {
  cacheIdentity: FeedCacheIdentity;
  cachedPostIds: string[];
  repliedPostIds: string[];
}

export type { Feed, FeedPost, ExcludeTopic };

/** Raw client invalidation only. The server's effective-input hash owns cache authority. */
export function feedProducerFields(feed: Feed): readonly unknown[] {
  return [feed.kind, feed.presetSlug, feed.keywords, feed.excludeTopics, feed.peopleSource, feed.xListId];
}

export interface FeedPresetOption {
  slug: string;
  name: string;
  keywords: readonly string[];
}

export interface FeedsListResponse {
  feeds: Feed[];
  presets: FeedPresetOption[];
  cacheAuthority: FeedCacheAuthority;
}

export interface FeedPostsResponse {
  posts: FeedPost[];
  hasMore: boolean;
  cursor: string | null;
  cacheIdentity: FeedCacheIdentity;
  /** Topic feeds only: the keywords joined by ", ". */
  query?: string;
  /** People feeds only. */
  coverage?: 'complete' | 'partial';
  /** People feeds only: members of the snapshot generation (feeds-map step 6). */
  memberCount?: number;
}

const nullableText = z.string().nullable();
const nonnegative = z.number().finite().nonnegative();
const authorSchema = z.object({
  id: nullableText, username: nullableText, name: nullableText, profile_image_url: nullableText,
  description: nullableText, followers_count: nonnegative.nullable(), friends_count: nonnegative.nullable(),
  is_blue_verified: z.boolean(),
});
const metricsSchema = <T extends z.ZodType>(count: T) => z.object({
  reply_count: count, retweet_count: count, like_count: count,
  bookmark_count: count, impression_count: count,
});
const mediaSchema = z.array(z.object({
  media_key: z.string(), type: z.string(), url: nullableText, preview_image_url: nullableText, alt_text: nullableText,
}));
const entitiesSchema = z.object({
  hashtags: z.array(z.string()), cashtags: z.array(z.string()),
  urls: z.array(z.object({ url: nullableText, expanded_url: nullableText, display_url: nullableText })),
  mentions: z.array(z.object({ id: nullableText, username: nullableText })),
}).nullable();
const quotedSchema = z.object({
  id: z.string().regex(/^\d{1,20}$/), text: z.string(), created_at: nullableText,
  author: authorSchema, public_metrics: metricsSchema(nonnegative), media: mediaSchema, entities: entitiesSchema,
});
export const feedPostSchema = quotedSchema.extend({
  created_at: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  public_metrics: metricsSchema(nonnegative.nullable()),
  quoted_tweet: quotedSchema.nullable(), relevance: z.number().finite().min(-1).max(1).nullable(),
});
export const feedCacheIdentitySchema = z.object({
  scope: z.string().regex(/^[a-f0-9]{64}$/), config: z.string().regex(/^[a-f0-9]{64}$/),
  protocol: z.string().min(1), feedId: z.string().nullable(),
  mode: z.enum(['top', 'latest']), includeReplied: z.boolean(),
});
export const feedCacheAuthoritySchema = z.object({
  scope: z.string().regex(/^[a-f0-9]{64}$/), protocol: z.string().min(1),
  identities: z.array(feedCacheIdentitySchema),
}).refine((authority) => authority.identities.every((identity) =>
  identity.scope === authority.scope && identity.protocol === authority.protocol));
export const feedPostsResponseSchema = z.object({
  posts: z.array(feedPostSchema), hasMore: z.boolean(),
  cursor: z.string().min(1).max(4096).nullable(), cacheIdentity: feedCacheIdentitySchema,
  query: z.string().optional(), coverage: z.enum(['complete', 'partial']).optional(),
  memberCount: z.number().int().nonnegative().optional(),
}).refine((page) => !page.hasMore || page.cursor !== null);

/** Version skew alone is live-readable, but cannot restore, persist or forward a cursor. */
export function sameFeedAuthority(a: FeedCacheIdentity, b: FeedCacheIdentity): boolean {
  return a.scope === b.scope && a.config === b.config && a.feedId === b.feedId
    && a.mode === b.mode && a.includeReplied === b.includeReplied;
}

/** `POST /api/feeds/post {url}` (feeds-map step 9). */
export interface FeedPostLookupResponse {
  post: FeedPost;
  replied: boolean;
}

export type FeedsMode = 'top' | 'latest';

export type NewFeedBody =
  | { presetSlugs: string[] }
  | { kind: 'topic'; name: string; keywords: string[]; productId?: string }
  | { kind: 'people'; name: string; source: 'followers' | 'following' | 'engaged' }
  | { kind: 'people'; name: string; source: 'x_list'; xListId: string };

export type FeedPatchBody = Partial<{ name: string; keywords: string[]; excludeTopics: ExcludeTopic[] }>;

/** The 403 kinds of the tenant resolution (feeds-map step 1). */
export type FeedsDisconnectKind = 'never_connected' | 'reconnect_required' | 'no_workspace';

/** A non-2xx answer (status + the route's `error` code) or a transport failure (status 0). */
export class FeedsRequestError extends Error {
  constructor(readonly status: number, readonly code: string | null) {
    super(code ?? `feeds_request_${status}`);
    this.name = 'FeedsRequestError';
  }
}

export function disconnectKindOf(error: unknown): FeedsDisconnectKind | null {
  if (!(error instanceof FeedsRequestError) || error.status !== 403) return null;
  return error.code === 'never_connected' || error.code === 'reconnect_required' || error.code === 'no_workspace'
    ? error.code
    : null;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

export async function feedsRequest<T>(
  url: string,
  init: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal },
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
      cache: 'no-store',
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new FeedsRequestError(0, null);
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new FeedsRequestError(response.status, typeof payload?.error === 'string' ? payload.error : null);
  }
  if (response.status === 204) return undefined as T;
  try {
    return await response.json() as T;
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new FeedsRequestError(response.status, 'invalid_json');
  }
}
