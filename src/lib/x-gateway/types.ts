import { createHash } from 'node:crypto';
import type {
  NormalizedAuthor, NormalizedXPost, NormalizedXPostUrlEntity, NormalizeRejection,
} from '@/lib/replies/normalize';
import { normalizeAuthors, normalizeXPost } from '@/lib/replies/normalize';
/** Existing provider per-request timeout; gateway retries retain this wire bound. */
export const X_WIRE_TIMEOUT_MS = 30_000;
/** Existing 24h profile-cache lifetime; shared by bounded incomplete identity refresh. */
export const X_PROFILE_CACHE_TTL_SECONDS = 86_400;


/** Pure cache key helper; no credentials or I/O. */
export function hashCacheKey(prefix: string, parts: string[]): string {
  return `${prefix}${createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32)}`;
}

export interface RedisLike {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, opts?: { ex?: number }): Promise<unknown>;
  incrby(key: string, by: number): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
}

export interface EvalRedisLike extends RedisLike {
  eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown>;
}

export type XBudgetCaller = 'customer_research' | 'opportunity' | 'opportunity_demo'
  | 'opportunity_reddit' | 'opportunity_threads' | 'winner_mining' | 'trends'
  | 'author_tone' | 'composer_attachment' | 'replies';
export function toXTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ─── shapes ──────────────────────────────────────────────────────────────────

export interface XPostMetrics {
  like_count?: number;
  retweet_count?: number;
  reply_count?: number;
  quote_count?: number;
  /** "views" - present in public_metrics when X returns it; omitted (not 0) when absent. */
  impression_count?: number;
}

export interface XPostMedia {
  type: string;
  url: string | null;
  previewImageUrl: string | null;
  altText: string | null;
}

export interface XPostUrlEntity {
  url: string | null;
  expandedUrl: string | null;
  mediaKey: string | null;
}

export interface XPost {
  id: string;
  text: string;
  /** Full-archive only: verbatim note_tweet body (or tweet body) for deterministic queue gates. */
  fullText?: string;
  /** Immutable X author id from tweet.author_id. Null only for non-X normalized sources. */
  authorId?: string | null;
  /** "@username" when resolved via expansions, else "id:<author_id>". */
  author: string;
  /** Bare username (no @) when resolved, else null. */
  authorUsername: string | null;
  /** Author display name (user.fields=name), or null when unresolved. NEVER fabricated. */
  name: string | null;
  /** Author profile image URL (user.fields=profile_image_url), or null. NEVER fabricated. */
  avatarUrl: string | null;
  /** Author verified flag (user.fields=verified); false when absent/unresolved. */
  verified: boolean;
  /** https://x.com/<username>/status/<id> when resolved, else null (NEVER fabricated). */
  url: string | null;
  metrics: XPostMetrics;
  created_at: string | null;
  /** Full-archive only: reference kinds reported by referenced_tweets. */
  referencedTypes?: string[];
  /** Full-archive only: conversation root id, or null when X omitted it. */
  conversationId?: string | null;
  /** Full-archive only: reply target author id, or null when X omitted it. */
  inReplyToUserId?: string | null;
  /** Full-archive only: true only when the tweet carries an article object. */
  isArticle?: boolean;
  /** Full-archive only: attachment media resolved through includes.media. */
  media?: XPostMedia[];
  /** Full-archive only: followers_count from the resolved author expansion. */
  authorFollowersCount?: number | null;
  /** Full-archive only: X sensitive-content flag, false when absent. */
  possiblySensitive?: boolean;
  /** Full-archive only: URL entities from the short tweet body. */
  urlEntities?: XPostUrlEntity[];
  /** Full-archive only: URL entities from note_tweet. */
  noteTweetUrlEntities?: XPostUrlEntity[];
  

  subreddit?: string | null;
  

  commentContext?: { parentTitle: string; parentUrl: string | null } | null;
}

export interface XSearchPlanResult {
  posts: XPost[];
  source: 'live' | 'cache' | 'budget_fallback' | 'no_creds' | 'error' | 'no_signal';
  degraded: boolean;
  reads: number;
  costUsd: number;
}

export interface XSearchResult {
  query: string;
  /** meta.result_count (returned posts) - the billed unit. */
  count: number;
  costUsd: number;
  posts: XPost[];
  /** null on success; a short message (never a secret) on failure. */
  error: string | null;
  /**
   * The HTTP status of the X response when one arrived; null when no HTTP response was received
   * (network error / timeout / missing token). The guardrails read this to classify a failure:
   * a 400 while a since_id was sent is the deterministic "cursor rejected" case that self-heals,
   * a 429 is respected (no immediate retry), a 5xx is transient.
   */
  status: number | null;
  /**
   * True when a failure is worth exactly ONE retry within the run: a 5xx, a network error, or a
   * timeout. False for a success, a 429 (respect the rate window), any other deterministic 4xx
   * (retrying an invalid request just re-fails), and a missing-token config error.
   */
  retriable: boolean;
  /** IDs explicitly reported unavailable by a successful multi-post lookup. */
  missingIds?: string[];
}
export interface XRepliesRawEntityMention {
  id?: unknown;
  username?: unknown;
}

export interface XRepliesRawEntities {
  mentions?: XRepliesRawEntityMention[];
  urls?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface XRepliesRawTweet {
  id?: unknown;
  text?: unknown;
  author_id?: unknown;
  created_at?: unknown;
  conversation_id?: unknown;
  in_reply_to_user_id?: unknown;
  reply_settings?: unknown;
  note_tweet?: { text?: unknown; entities?: XRepliesRawEntities } | null;
  entities?: XRepliesRawEntities | null;
  referenced_tweets?: Array<{ type?: unknown; id?: unknown }> | null;
  edit_history_tweet_ids?: unknown;
  public_metrics?: Record<string, unknown> | null;
  attachments?: { media_keys?: unknown } | null;
  /** Additive provider fields land here and are ignored. */
  [key: string]: unknown;
}

export interface XRepliesRawUser {
  id?: unknown;
  username?: unknown;
  name?: unknown;
  profile_image_url?: unknown;
  public_metrics?: Record<string, unknown> | null;
  verified?: unknown;
  verified_type?: unknown;
  [key: string]: unknown;
}

export interface XRepliesRawMedia {
  media_key?: unknown;
  type?: unknown;
  url?: unknown;
  preview_image_url?: unknown;
  alt_text?: unknown;
  [key: string]: unknown;
}



export interface XRepliesRequestFailure {
  status: number | null;
  error: string;
  retriable: boolean;
}

export interface XRepliesPostPage {
  tweets: XRepliesRawTweet[];
  users: XRepliesRawUser[];
  media: XRepliesRawMedia[];
  /** meta.result_count when present (the billed unit), else posts.length. */
  count: number;
  nextToken: string | null;
  failure: XRepliesRequestFailure | null;
}

export interface XRepliesUsersPage {
  users: Array<{ id: string; username: string | null; name: string | null; profileImageUrl: string | null; followersCount: number | null; verified: boolean | null }>;
  /** IDs X explicitly reported unavailable (deleted/suspended/protected). */
  unavailableIds: string[];
  failure: XRepliesRequestFailure | null;
}

/** Missing public ids are ambiguous unavailable; TAPI supplies no problem URI. */
export interface XRepliesPostsLookupPage extends XRepliesPostPage {
  unavailableIds: string[];
}
// ─── raw wire shapes (loose: additive unknown provider fields must never break ingestion) ───

export interface TwitterApiRawAuthor {
  id?: unknown;
  userName?: unknown;
  name?: unknown;
  profilePicture?: unknown;
  [key: string]: unknown;
}



export interface TwitterApiRawTweet {
  id?: unknown;
  text?: unknown;
  createdAt?: unknown;
  conversationId?: unknown;
  inReplyToId?: unknown;
  inReplyToUserId?: unknown;
  isReply?: unknown;
  author?: TwitterApiRawAuthor | null;
  entities?: {
    urls?: unknown;
    user_mentions?: unknown;
    [key: string]: unknown;
  } | null;
  extendedEntities?: { media?: unknown; [key: string]: unknown } | null;
  /** Nested references, never parents (pilot: "quoted_tweet and retweeted_tweet are separate"). */
  quoted_tweet?: TwitterApiRawTweet | null;
  retweeted_tweet?: TwitterApiRawTweet | null;
  viewCount?: unknown;
  likeCount?: unknown;
  replyCount?: unknown;
  quoteCount?: unknown;
  retweetCount?: unknown;
  bookmarkCount?: unknown;
  [key: string]: unknown;
}

 

export type TwitterApiFailureReason =
  | 'missing_key'
  | 'invalid_request'
  | 'network_error'
  | 'http_error'
  | 'provider_error'
  | 'invalid_envelope';



export type TwitterApiVendorUnavailable =
  /** No response existed (network/timeout), so there was no body to read. */
  | 'no_response'
  /** A response arrived with an empty or unreadable body. */
  | 'no_body'
  /** The body exceeded the byte budget, or was not JSON. */
  | 'unparseable_body'
  /** The body parsed but named neither a code nor a parameter. */
  | 'no_detail_in_body'
  /** The body named detail, but NONE of it was a known code or a parameter we send. */
  | 'unrecognized_detail'
  /** A failure raised with no body in hand (today: the missing-key refusal). */
  | 'not_captured';

export interface TwitterApiVendorDetail {
  /** `detail` only when the body named something KNOWN; never inferred from the status. */
  kind: 'detail' | 'unavailable';
  /** Why nothing was retained. Null exactly when `kind` is `detail`. */
  unavailableReason: TwitterApiVendorUnavailable | null;
  /** A member of `TWITTERAPI_KNOWN_VENDOR_CODES`, or null. Never the vendor's own string. */
  code: string | null;
  /** Members of `TWITTERAPI_REQUEST_PARAMETER_NAMES` only. Never a parameter's value. */
  parameters: string[];
  /**
   * How much detail the vendor supplied that we deliberately did NOT echo. Counts only - the
   * unrecognized values themselves are discarded at this boundary and exist nowhere after it.
   * A non-zero count is the signal to go and add the code to the known set (see below).
   */
  unrecognizedCodes: number;
  unrecognizedParameters: number;
}

export interface TwitterApiFailure {
  ok: false;
  reason: TwitterApiFailureReason;
  /** HTTP status when a response arrived; 200 marks the provider's HTTP-200 error bodies. */
  httpStatus: number | null;
  /** Never contains the provider key or a raw response body. */
  message: string;
  retriable: boolean;
   
  vendorDetail: TwitterApiVendorDetail;
  

  retryAfterMs?: number;
}



export type TwitterApiProfileFailureReason = TwitterApiFailureReason | 'not_found' | 'suspended';

export interface TwitterApiProfileFailure extends Omit<TwitterApiFailure, 'reason'> {
  reason: TwitterApiProfileFailureReason;
}

/** A successful PAGE: `tweets: []` is the only empty-but-successful shape. */
export interface TwitterApiPage {
  ok: true;
  tweets: TwitterApiRawTweet[];
  hasMore: boolean;
  nextCursor: string | null;
}

/** A successful non-paged read (missing-ID hydration). Requested ids may be absent. */
export interface TwitterApiTweetSet {
  ok: true;
  tweets: TwitterApiRawTweet[];
}

 
 

/** One consumed provider operation, reported once per HTTP call. */
export type TwitterApiOperation =
  | 'advanced_search'
  | 'tweet_replies'
  | 'tweets_by_ids'
  | 'user_tweet_timeline'
  | 'user_info'
  | 'user_search'
  | 'user_mentions'
  | 'users_by_ids'
  | 'user_followers'
  | 'user_followers_preview'
  | 'user_followings'
  | 'list_members';

export type UsageEstimateBasis = 'documented' | 'pilot_observed' | 'unknown';



export interface ProviderUsageEntry {
  op: TwitterApiOperation;
  outcome: 'ok' | 'failed';
  /** Real HTTP status; null when no response arrived (timeout/network). */
  httpStatus: number | null;
  requestId?: string;
  rowsReturned: number;
  estimatedCredits: number;
  estimateBasis: UsageEstimateBasis;
  basisRef: string;
}

export interface ProviderUsageSink {
  record(entry: ProviderUsageEntry): void;
}

/** A successful batch user read. Requested ids may be absent (unknown or unavailable users). */
export interface TwitterApiUserSet {
  ok: true;
  users: TwitterApiRawAuthor[];
}
 
export interface TwitterApiUserPage {
  ok: true;
  users: TwitterApiRawAuthor[];
  hasMore: boolean;
  nextCursor: string | null;
}
export type TwitterApiProfileAvailability = 'available' | 'suspended' | 'protected';



export interface TwitterApiUserProfile {
  ok: true;
  id: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  coverUrl: string | null;
  bio: string | null;
  

  bioUrlEntities?: NormalizedXPostUrlEntity[];
  location: string | null;
  /** The provider's value as-is: no parsing, no timezone or format interpretation. */
  joinedAt: string | null;
  /** The documented verification boolean (isBlueVerified), taken without interpretation. */
  verified: boolean | null;
  followers: number | null;
  following: number | null;
  tweets: number | null;
  availability: TwitterApiProfileAvailability;
}
export interface TwitterApiMediaMapping {
  mediaByKey: Map<string, XRepliesRawMedia>;
  mediaKeys: string[];
}
export interface NormalizedTwitterApiPage {
  posts: NormalizedXPost[];
  authors: NormalizedAuthor[];
  quarantined: Array<{ reason: NormalizeRejection; xPostId: string | null }>;
}
export interface XTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
}

/** The verified X identity returned by GET /2/users/me. */
export interface XProfile {
  id: string;
  username: string;
  name?: string;
  // X subscription tier of the authenticated user, e.g. "Premium" / "PremiumPlus"
  // for paid accounts or "Basic" for free ones (absent on older accounts). Only
  // returned for the user's own /me when user.fields requests it. Drives the
  // 25K long-post limit downstream (see lib/platforms/types.ts isXPremium).
  subscription_type?: string;
  // URL of the account's profile image (the `_normal` 48x48 variant). Only returned
  // when user.fields requests profile_image_url. We store it RAW in meta.avatarUrl
  // and upsize to _400x400 at render (see platforms/x/avatar.ts) so the reply
  // composer shows the founder's own avatar. Doc: docs.x.com GET /2/users/me
  // supports profile_image_url as a user.fields value (verified 2026-07-03).
  profile_image_url?: string;
}

export interface XOwnProfile {
  xUserId: string;
  subscription_type?: string;
  avatar?: string;
}
export const X_OAUTH_ERROR_CODES = [
  'invalid_grant',
  'invalid_request',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_client',
  'access_denied',
] as const;

export type XOAuthErrorCode = (typeof X_OAUTH_ERROR_CODES)[number];

/** The mapped provider code, or `unmapped` when the body carried nothing we may name. */
export type XOAuthErrorSignal = XOAuthErrorCode | 'unmapped';



export function parseXOAuthErrorCode(body: string): XOAuthErrorSignal {
  if (!body) return 'unmapped';
  let candidate: string | null = null;
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed?.error === 'string') candidate = parsed.error;
  } catch {
    // Not JSON: fall through to the form-encoded shape below.
  }
  if (candidate === null) candidate = new URLSearchParams(body).get('error');
  // Some fixtures (and observed provider behaviour) send the bare code as the whole body.
  if (candidate === null) {
    const bare = body.trim();
    if (/^[a-z_]+$/.test(bare)) candidate = bare;
  }
  return (X_OAUTH_ERROR_CODES as readonly string[]).includes(candidate ?? '')
    ? (candidate as XOAuthErrorCode)
    : 'unmapped';
}


export const TWITTERAPI_NO_VENDOR_DETAIL: TwitterApiVendorDetail = Object.freeze({
  kind: 'unavailable',
  unavailableReason: 'not_captured',
  code: null,
  parameters: [],
  unrecognizedCodes: 0,
  unrecognizedParameters: 0,
});


export function parseRetryAfterMs(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  if (!/^[A-Za-z]{3}/.test(trimmed)) return null;
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - nowMs);
}
export function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
 

/** Documented media shapes; anything else stays unavailable instead of being invented. */
const KNOWN_TWITTERAPI_MEDIA_TYPES: Record<string, true> = {
  photo: true,
  video: true,
  animated_gif: true,
};


/**
 * Map one recorded media shape (extendedEntities.media, legacy-style fields) onto the raw
 * official-X media shape the canonical normalizer consumes. Unknown shapes are dropped, so
 * the normalized record carries no invented content.
 */
export function twitterApiMediaToRaw(tweet: TwitterApiRawTweet): TwitterApiMediaMapping | null {
  const media = tweet.extendedEntities && (tweet.extendedEntities !== null && typeof tweet.extendedEntities === 'object')
    ? (tweet.extendedEntities as { media?: unknown }).media
    : null;
  if (!Array.isArray(media)) return null;
  const mediaByKey = new Map<string, XRepliesRawMedia>();
  for (const item of media) {
    if (!(item !== null && typeof item === 'object')) continue;
    const type = optionalString(item.type);
    const key = optionalString(item.media_key);
    if (!type || !key || KNOWN_TWITTERAPI_MEDIA_TYPES[type] !== true) continue;
    const videoInfo = (item.video_info !== null && typeof item.video_info === 'object') ? item.video_info : null;
    // A video's display URL is its poster frame (media_url_https); playable variants have no
    // consumer in the normalized record.
    mediaByKey.set(key, {
      media_key: key,
      type,
      url: optionalString(item.media_url_https) ?? undefined,
      preview_image_url: optionalString(videoInfo?.preview_image_url) ?? undefined,
      alt_text: optionalString(item.ext_alt_text) ?? undefined,
    });
  }
  if (mediaByKey.size === 0) return null;
  return { mediaByKey, mediaKeys: [...mediaByKey.keys()] };
}

/**
 * Map one recorded tweet row onto the raw official-X shape normalizeXPost consumes.
 * Identity: author.id/userName/name/profilePicture; relationship: inReplyToId is the
 * immediate parent (quoted/retweeted stay referenced_posts, never parents).
 */
export function twitterApiTweetToRawX(
  tweet: TwitterApiRawTweet,
  mediaKeys: string[] = [],
): XRepliesRawTweet {
  const referenced: Array<{ type?: unknown; id?: unknown }> = [];
  const parentId = optionalString(tweet.inReplyToId);
  if (parentId) referenced.push({ type: 'replied_to', id: parentId });
  for (const [field, type] of [
    ['quoted_tweet', 'quoted'],
    ['retweeted_tweet', 'retweeted'],
  ] as const) {
    const nested = tweet[field];
    const nestedId = (nested !== null && typeof nested === 'object') ? optionalString(nested.id) : null;
    if (nestedId) referenced.push({ type, id: nestedId });
  }

  const mentions: Array<{ id?: unknown; username?: unknown }> = [];
  const rawMentions = (tweet.entities !== null && typeof tweet.entities === 'object') ? tweet.entities.user_mentions : null;
  if (Array.isArray(rawMentions)) {
    for (const mention of rawMentions) {
      if (!(mention !== null && typeof mention === 'object')) continue;
      const id = optionalString(mention.id_str) ?? optionalString(mention.id);
      if (id) mentions.push({ id, username: optionalString(mention.screen_name) ?? undefined });
    }
  }
  const entities = (tweet.entities !== null && typeof tweet.entities === 'object') ? tweet.entities : null;
  const rawUrls = entities && Array.isArray(entities.urls)
    ? (entities.urls as Array<Record<string, unknown>>)
    : undefined;

  const author = (tweet.author !== null && typeof tweet.author === 'object') ? tweet.author : null;
  return {
    id: tweet.id,
    text: tweet.text,
    author_id: author ? author.id : undefined,
    // Provider createdAt is the legacy "Sat Sep 19 16:30:13 +0000 2026" shape; the canonical
    // normalizer validates it into a UTC instant and quarantines unparseable values to null.
    created_at: tweet.createdAt ?? undefined,
    conversation_id: tweet.conversationId ?? undefined,
    in_reply_to_user_id: optionalString(tweet.inReplyToUserId) ?? undefined,
    referenced_tweets: referenced,
    entities: { mentions, urls: rawUrls },
    public_metrics: {
      impression_count: tweet.viewCount,
      like_count: tweet.likeCount,
      reply_count: tweet.replyCount,
      quote_count: tweet.quoteCount,
      retweet_count: tweet.retweetCount,
      bookmark_count: tweet.bookmarkCount,
    },
    attachments: { media_keys: mediaKeys },
    edit_history_tweet_ids: [],
  };
}

export function twitterApiAuthorToRawX(author: TwitterApiRawAuthor): XRepliesRawUser {
  return {
    id: author.id,
    username: author.userName,
    name: author.name,
    profile_image_url: author.profilePicture,
    public_metrics: { followers_count: author.followers },
    verified: typeof author.isBlueVerified === 'boolean' || typeof author.isVerified === 'boolean'
      ? author.isBlueVerified === true || author.isVerified === true : undefined,
  };
}


 
export function normalizeTwitterApiTweets(tweets: readonly TwitterApiRawTweet[]): NormalizedTwitterApiPage {
  const posts: NormalizedXPost[] = [];
  const quarantined: Array<{ reason: NormalizeRejection; xPostId: string | null }> = [];
  const authors: XRepliesRawUser[] = [];
  for (const tweet of tweets) {
    if (!(tweet !== null && typeof tweet === 'object')) continue;
    const media = twitterApiMediaToRaw(tweet);
    const raw = twitterApiTweetToRawX(tweet, media ? media.mediaKeys : []);
    const outcome = normalizeXPost(raw, media ? media.mediaByKey : null);
    if (outcome.ok) posts.push(outcome.post);
    else quarantined.push({ reason: outcome.reason, xPostId: outcome.xPostId });
    if ((tweet.author !== null && typeof tweet.author === 'object')) authors.push(twitterApiAuthorToRawX(tweet.author));
  }
  return { posts, authors: normalizeAuthors(authors), quarantined };
}

/** Canonical post projection shared by search and the operator's id hydration. */
export function twitterApiPosts(tweets: readonly TwitterApiRawTweet[]): XPost[] {
  const normalized = normalizeTwitterApiTweets(tweets);
  const authors = new Map(normalized.authors.map((author) => [author.authorId, author]));
  return normalized.posts.map((post) => {
    const author = authors.get(post.authorId);
    return {
      id: post.xPostId, text: post.noteText ?? post.text, fullText: post.noteText ?? post.text,
      authorId: post.authorId, author: author?.username ? `@${author.username}` : `id:${post.authorId}`,
      authorUsername: author?.username ?? null, name: author?.name ?? null, avatarUrl: author?.avatarUrl ?? null,
      verified: author?.verified === true, url: author?.username ? `https://x.com/${author.username}/status/${post.xPostId}` : null,
      metrics: { like_count: post.metrics.likes ?? undefined, retweet_count: post.metrics.reposts ?? undefined,
        reply_count: post.metrics.replies ?? undefined, quote_count: post.metrics.quotes ?? undefined,
        impression_count: post.metrics.views ?? undefined },
      created_at: post.createdAt, referencedTypes: post.referencedPosts.map((reference) => reference.type),
      conversationId: post.conversationId, inReplyToUserId: post.inReplyToUserId, media: post.media,
      authorFollowersCount: author?.followersCount ?? null,
      // Preserve the donor projection's existing false-when-absent policy, not a vendor safety assertion.
      possiblySensitive: false, isArticle: false,
      urlEntities: (post.urlEntities ?? []).map((entity) => ({ url: entity.url, expandedUrl: entity.expandedUrl, mediaKey: null })),
    };
  });
}

export interface XBatchTweets {
  ok: true;
  tweets: TwitterApiRawTweet[];
  estimatedCredits: number;
  reads: number;
  wireCalls: number;
}
export interface XSearchPosts {
  ok: true;
  posts: XPost[];
  count: number;
  estimatedCredits: number;
  wireCalls: number;
}
