import 'server-only';
import { randomUUID } from 'node:crypto';
import * as wire from '@/lib/services/twitterapi-replies';
import { EUploadMimeType } from 'twitter-api-v2';
import { createReadExecutor, gatewayFailure, providerConfigured, type GatewayDeps, type XResult } from './reads';
import { createOfficialGateway, officialSdkCall, type OfficialResult } from './official';
import { officialRead, type OfficialReadInput } from './official-reads';
import { localOfficialReadIdentity } from './read-choice';
import { REPLIES_FEATURES, type WireUsage, type XScope } from './ledger';
import { X_CREDIT_ESTIMATE_USD, X_OPERATIONS } from './operations';
import { buildXQuery, X_HANDLE, type XQueryInput } from './query';
import { twitterApiPosts, twitterApiMediaToRaw, twitterApiTweetToRawX, twitterApiAuthorToRawX, optionalString, X_PROFILE_CACHE_TTL_SECONDS } from './types';
import type { XBatchTweets, XSearchPosts, TwitterApiRawTweet, TwitterApiRawAuthor, TwitterApiUserProfile, TwitterApiProfileFailure, TwitterApiPage, TwitterApiUserPage, XPost, XRepliesPostsLookupPage, XRepliesUsersPage, XRepliesRawTweet, XRepliesRawMedia, XRepliesRawUser, XProfile, XOwnProfile, XTokenResponse, XSearchPlanResult } from './types';

export { providerConfigured };
export { scopedProviderConfigured } from './reads';
export { awaitXCapacity } from './rate-limit';

export interface TweetCreateInput {
  text: string; media_ids?: string[]; reply_to?: string;
  poll?: { options: string[]; duration_minutes: number };
  paid_partnership?: boolean; made_with_ai?: boolean;
}

/** Scoped operations are the only public external-X contract. */
export interface XGateway {
  readOfficial(input: OfficialReadInput & { scope: XScope }): ReturnType<typeof officialRead>;
  searchTweets(input: { query: XQueryInput; cursor?: string; queryType?: 'Latest' | 'Top'; scope: XScope }): Promise<XResult<TwitterApiPage>>;
  tweetsByIds(input: { ids: readonly string[]; scope: XScope }): Promise<XResult<XBatchTweets>>;
  usersByIds(input: { ids: readonly string[]; scope: XScope; timeoutMs?: number }): Promise<XResult<{ ok: true; users: TwitterApiRawAuthor[] }>>;
  userProfile(input: { username: string; scope: XScope; timeoutMs?: number; noCache?: boolean }): Promise<XResult<TwitterApiUserProfile, TwitterApiProfileFailure>>;
  userTimeline(input: { userId: string; cursor?: string; includeReplies?: boolean; timeoutMs?: number; scope: XScope }): Promise<XResult<TwitterApiPage>>;
  userMentions(input: { userName: string; sinceTime?: number; untilTime?: number; cursor?: string; timeoutMs?: number; scope: XScope }): Promise<XResult<TwitterApiPage>>;
  tweetReplies(input: { tweetId: string; cursor?: string; scope: XScope }): Promise<XResult<TwitterApiPage>>;
  userSearch(input: { query: string; timeoutMs?: number; scope: XScope }): Promise<XResult<TwitterApiUserPage>>;
  followers(input: { userName: string; cursor?: string; scope: XScope }): Promise<XResult<TwitterApiUserPage>>;
  followersPreview(input: { userName: string; scope: XScope }): Promise<XResult<TwitterApiUserPage>>;
  followings(input: { userName: string; cursor?: string; scope: XScope }): Promise<XResult<TwitterApiUserPage>>;
  listMembers(input: { listId: string; cursor?: string; scope: XScope }): Promise<XResult<TwitterApiUserPage>>;
  lookupPosts(input: { ids: readonly string[]; scope: XScope }): Promise<XRepliesPostsLookupPage>;
  lookupUsers(input: { ids: readonly string[]; scope: XScope }): Promise<XRepliesUsersPage>;
  searchPosts(input: { query: XQueryInput; scope: XScope; cap: number }): Promise<XResult<XSearchPosts>>;
  searchPlan(input: { queries: readonly XQueryInput[]; scope: XScope; cap: number; cache?: { key: string; ttlSec: number } }): Promise<XSearchPlanResult>;
  grantIdentity(input: { accessToken: string; scope: XScope; expiresAt?: string | null; timeoutMs?: number }): Promise<OfficialResult<XProfile>>;
  ownProfile(input: { accessToken: string; expiresAt: string | null; scope: XScope }): Promise<OfficialResult<XOwnProfile>>;
  oauthToken(input: { scope: XScope; grant: { code: string; redirectUri: string; codeVerifier: string } | { refreshToken: string } }): Promise<OfficialResult<XTokenResponse>>;
  revoke(input: { token: string; tokenType: 'access_token' | 'refresh_token'; scope: XScope }): Promise<OfficialResult<void>>;
  createTweet(input: { accessToken: string; args: TweetCreateInput; scope: XScope }): Promise<OfficialResult<{ id: string }>>;
  uploadMedia(input: { accessToken: string; bytes: Buffer; mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'; gif?: boolean; scope: XScope }): Promise<OfficialResult<string>>;
  setMediaMetadata(input: { accessToken: string; mediaId: string; alt: string; scope: XScope }): Promise<OfficialResult<{ data?: { id: string }; errors?: unknown[] }>>;
  deleteTweet(input: { accessToken: string; id: string; scope: XScope }): Promise<OfficialResult<boolean | undefined>>;
}

export function createXGateway(deps: GatewayDeps = {}): XGateway {
  const { execute, redis, now } = createReadExecutor(deps);
  const official = createOfficialGateway(deps);
  const tweetsByIds = async (input: { ids: readonly string[]; scope: XScope }): Promise<XResult<XBatchTweets>> => {
    const ids = [...new Set(input.ids)];
    const tweets: TwitterApiRawTweet[] = [];
    let estimatedCredits = 0;
    let reads = 0;
    let wireCalls = 0;
    for (let offset = 0; offset < ids.length; offset += 50) {
      const chunk = ids.slice(offset, offset + 50);
      const result = await execute('tweets_by_ids', input.scope,
        (usage) => wire.fetchTwitterApiTweetsByIds(chunk, usage), chunk.length * 15, (usage) => {
          estimatedCredits += usage.estimatedCredits; reads += usage.rowsReturned; wireCalls++;
        });
      if (!result.ok) return { ...result, estimatedCredits, reads, wireCalls };
      tweets.push(...result.tweets);
    }
    return { ok: true, tweets, estimatedCredits, reads, wireCalls };
  };
  const usersByIds = async (input: { ids: readonly string[]; scope: XScope; timeoutMs?: number }): Promise<XResult<{ ok: true; users: TwitterApiRawAuthor[] }>> => {
    const ids = [...new Set(input.ids)];
    const users: TwitterApiRawAuthor[] = [];
    for (let offset = 0; offset < ids.length; offset += 50) {
      const chunk = ids.slice(offset, offset + 50);
      const result = await execute('users_by_ids', input.scope, (usage) => wire.fetchTwitterApiUsersByIds(chunk, usage, { timeoutMs: input.timeoutMs }), chunk.length * 18);
      if (!result.ok) return result;
      users.push(...result.users);
    }
    return { ok: true, users };
  };
  const searchTweets = async (input: { query: XQueryInput; cursor?: string; queryType?: 'Latest' | 'Top'; scope: XScope }, onAttempt?: (usage: WireUsage) => void) => {
    const query = buildXQuery(input.query);
    if (!query.ok || !query.query) return gatewayFailure('invalid_request');
    return execute('advanced_search', input.scope, (usage) => wire.fetchTwitterApiSearchPage({ query: query.query, cursor: input.cursor, queryType: input.queryType, usage }), undefined, onAttempt);
  };
  const gateway: XGateway = {
    ...official,
    async readOfficial({ scope, ...input }) {
      const admin = deps.admin;
      const config = deps.official;
      const unavailable = { kind: 'unavailable' } as const;
      if (!admin || typeof config?.transport !== 'function' || !scope?.workspaceId || scope.admission
        || scope.runCreditCap != null || REPLIES_FEATURES[scope.feature] === true) return unavailable;
      const { feature, scopeId, signal, deadlineAtMs } = scope;
      const stopped = () => signal?.aborted || (deadlineAtMs !== undefined && now() >= deadlineAtMs);
      if (stopped()) return unavailable;
      const identity = await localOfficialReadIdentity(admin, scope, now, config.accountId);
      if (!identity || stopped()) return unavailable;
      let refusal: unknown;
      const result = await officialRead(input, config.transport, {
        ...config, admin, attemptId: randomUUID(), scope: { ...identity, feature, scopeId },
      }, async () => {
        if (!await localOfficialReadIdentity(admin, identity, now, config.accountId) || stopped()) return false;
        if (input.op === 'user_info' && config.beforeProfile) {
          try { await config.beforeProfile(); }
          catch (error) { refusal = error; return false; }
          return Boolean(await localOfficialReadIdentity(admin, identity, now, config.accountId));
        }
        return true;
      }, { signal, deadlineAtMs, now });
      if (refusal) throw refusal;
      return result;
    },
    searchTweets,
    tweetsByIds,
    usersByIds,
    async userProfile(input: { username: string; scope: XScope; timeoutMs?: number; noCache?: boolean }): Promise<XResult<TwitterApiUserProfile, TwitterApiProfileFailure>> {
      if (!X_HANDLE.test(input.username)) return gatewayFailure('invalid_request');
      // X Circle reads are uncached: no profile cache read and no write (noCache).
      const cacheable = input.noCache !== true;
      const key = `x-gateway:profile:${input.username.toLowerCase()}`;
      const cached = cacheable ? await redis?.get<TwitterApiUserProfile>(key).catch(() => null) : null;
      if (cached) return cached;
      const result = await execute('user_info', input.scope, (usage) => wire.fetchTwitterApiUserProfile({ username: input.username, timeoutMs: input.timeoutMs, usage }));
      if (cacheable && result.ok) await redis?.set(key, result, { ex: X_PROFILE_CACHE_TTL_SECONDS }).catch(() => undefined);
      return result;
    },
    userTimeline(input: { userId: string; cursor?: string; includeReplies?: boolean; timeoutMs?: number; scope: XScope }) {
      return execute('user_tweet_timeline', input.scope, (usage) => wire.fetchTwitterApiUserTweetTimelinePage({ ...input, usage }));
    },
    userMentions(input: { userName: string; sinceTime?: number; untilTime?: number; cursor?: string; timeoutMs?: number; scope: XScope }) {
      return execute('user_mentions', input.scope, (usage) => wire.fetchTwitterApiUserMentionsPage({ ...input, usage }));
    },
    tweetReplies(input: { tweetId: string; cursor?: string; scope: XScope }) {
      return execute('tweet_replies', input.scope, (usage) => wire.fetchTwitterApiTweetRepliesPage({ ...input, usage }));
    },
    userSearch(input: { query: string; timeoutMs?: number; scope: XScope }) {
      return execute('user_search', input.scope, (usage) => wire.fetchTwitterApiUserSearchPage({ ...input, usage }));
    },
    followers(input: { userName: string; cursor?: string; scope: XScope }) {
      return execute('user_followers', input.scope, (usage) => wire.fetchTwitterApiUserFollowersPage({ ...input, usage }));
    },
    // The usage table's operation check (20261008280000) lists `user_followers`, not the preview operation, so the
    // 20-row page is reserved under it at the preview's documented 60-credit contract. The feature `x_analytics_followers`
    // identifies the call; the wire still records the page at 60 credits for 20 rows.
    followersPreview(input: { userName: string; scope: XScope }) {
      return execute('user_followers', input.scope, (usage) => wire.fetchTwitterApiFollowersPreview({ userName: input.userName, usage }),
        X_OPERATIONS.user_followers_preview.credits);
    },
    followings(input: { userName: string; cursor?: string; scope: XScope }) {
      return execute('user_followings', input.scope, (usage) => wire.fetchTwitterApiUserFollowingsPage({ ...input, usage }));
    },
    listMembers(input: { listId: string; cursor?: string; scope: XScope }) {
      return execute('list_members', input.scope, (usage) => wire.fetchTwitterApiListMembersPage({ ...input, usage }));
    },
    async lookupPosts(input: { ids: readonly string[]; scope: XScope }): Promise<XRepliesPostsLookupPage> {
      const result = await tweetsByIds(input);
      if (!result.ok) return { tweets: [], users: [], media: [], count: 0, nextToken: null, unavailableIds: [],
        failure: { status: result.httpStatus, error: result.reason, retriable: result.retriable } };
      const tweets: XRepliesRawTweet[] = [];
      const media: XRepliesRawMedia[] = [];
      const authors = new Map<string, XRepliesRawUser>();
      for (const tweet of result.tweets) {
        const mapping = twitterApiMediaToRaw(tweet);
        tweets.push(twitterApiTweetToRawX(tweet, mapping?.mediaKeys));
        if (mapping) media.push(...mapping.mediaByKey.values());
        if (typeof tweet.author?.id === 'string') authors.set(tweet.author.id, twitterApiAuthorToRawX(tweet.author));
      }
      const returned = new Set(tweets.map((tweet) => tweet.id));
      return { tweets, users: [...authors.values()], media, count: tweets.length, nextToken: null,
        unavailableIds: [...new Set(input.ids)].filter((id) => !returned.has(id)), failure: null };
    },
    async lookupUsers(input: { ids: readonly string[]; scope: XScope }): Promise<XRepliesUsersPage> {
      const result = await usersByIds(input);
      if (!result.ok) return { users: [], unavailableIds: [], failure: { status: result.httpStatus, error: result.reason, retriable: result.retriable } };
      const users = result.users.flatMap((user) => typeof user.id === 'string' ? [{
        id: user.id, username: optionalString(user.userName), name: optionalString(user.name),
        profileImageUrl: optionalString(user.profilePicture), followersCount: typeof user.followers === 'number' ? user.followers : null,
        verified: typeof user.isBlueVerified === 'boolean' || typeof user.isVerified === 'boolean' ? user.isBlueVerified === true || user.isVerified === true : null,
      }] : []);
      const returned = new Set(users.map((user) => user.id));
      return { users, unavailableIds: [...new Set(input.ids)].filter((id) => !returned.has(id)), failure: null };
    },
    async searchPosts(input: { query: XQueryInput; scope: XScope; cap: number }): Promise<XResult<XSearchPosts>> {
      const posts: XPost[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      let count = 0;
      let estimatedCredits = 0;
      let wireCalls = 0;
      for (let page = 0; page < Math.ceil(input.cap / 20); page += 1) {
        const result = await searchTweets({ query: input.query, scope: input.scope, cursor }, (usage) => {
          count += usage.rowsReturned;
          estimatedCredits += usage.estimatedCredits;
          wireCalls++;
        });
        if (!result.ok) return { ...result, reads: count, estimatedCredits, wireCalls };
        for (const post of twitterApiPosts(result.tweets)) {
          if (seen.has(post.id)) continue;
          seen.add(post.id);
          posts.push(post);
          if (posts.length === input.cap) break;
        }
        if (posts.length >= input.cap || !result.hasMore || !result.nextCursor) break;
        cursor = result.nextCursor;
      }
      return { ok: true, posts, count, estimatedCredits, wireCalls };
    },
    async searchPlan(input: { queries: readonly XQueryInput[]; scope: XScope; cap: number; cache?: { key: string; ttlSec: number } }): Promise<XSearchPlanResult> {
      if (input.queries.length === 0) return { posts: [], source: 'no_creds', reads: 0, costUsd: 0, degraded: false };
      if (input.cache && redis) {
        const cached = await redis.get<XPost[]>(input.cache.key).catch(() => null);
        if (Array.isArray(cached)) return { posts: cached, source: 'cache', reads: 0, costUsd: 0, degraded: false };
      }
      const byId = new Map<string, XPost>();
      let reads = 0;
      let estimatedCredits = 0;
      let degraded = false;
      let paused = false;
      let missingKey = false;
      for (const query of input.queries) {
        const remaining = input.cap - reads;
        if (remaining <= 0) break;
        const result = await gateway.searchPosts({ query, scope: input.scope, cap: remaining });
        reads += result.ok ? result.count : result.reads ?? 0;
        estimatedCredits += result.estimatedCredits ?? 0;
        if (!result.ok) {
          paused = result.kind === 'pause';
          missingKey = result.reason === 'missing_key';
          degraded ||= !paused && !missingKey;
          if (paused || missingKey) break;
          continue;
        }
        for (const post of result.posts) if (!byId.has(post.id)) byId.set(post.id, post);
      }
      const posts = [...byId.values()].slice(0, input.cap);
      if (input.cache && redis && !degraded && !paused && !missingKey) {
        await redis.set(input.cache.key, posts, { ex: input.cache.ttlSec }).catch(() => undefined);
      }
      return { posts, source: posts.length ? 'live' : paused ? 'budget_fallback' : missingKey ? 'no_creds' : degraded ? 'error' : 'no_signal',
        reads, costUsd: estimatedCredits * X_CREDIT_ESTIMATE_USD, degraded };
    },
    createTweet(input: { accessToken: string; args: TweetCreateInput; scope: XScope }): Promise<OfficialResult<{ id: string }>> {
      const body: Record<string, unknown> = { text: input.args.text };
      if (input.args.media_ids?.length) body.media = { media_ids: input.args.media_ids };
      if (input.args.reply_to) body.reply = { in_reply_to_tweet_id: input.args.reply_to };
      if (input.args.poll) body.poll = input.args.poll;
      if (input.args.paid_partnership === true) body.paid_partnership = true;
      if (input.args.made_with_ai === true) body.made_with_ai = true;
      return officialSdkCall(deps, 'tweet_create', input.scope, input.accessToken, async (client) => ({ id: (await client.v2.tweet(body as Parameters<typeof client.v2.tweet>[0])).data.id }), input.args.text);
    },
    uploadMedia(input: { accessToken: string; bytes: Buffer; mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'; gif?: boolean; scope: XScope }): Promise<OfficialResult<string>> {
      return officialSdkCall(deps, 'media_upload', input.scope, input.accessToken, (client) => client.v2.uploadMedia(input.bytes,
        { media_type: input.mime as EUploadMimeType, ...(input.gif ? { media_category: 'tweet_gif' as const } : {}) }));
    },
    setMediaMetadata(input: { accessToken: string; mediaId: string; alt: string; scope: XScope }) {
      return officialSdkCall(deps, 'media_metadata', input.scope, input.accessToken, (client) => client.v2.post<{ data?: { id: string }; errors?: unknown[] }>('media/metadata', { id: input.mediaId, metadata: { alt_text: { text: input.alt } } }));
    },
    deleteTweet(input: { accessToken: string; id: string; scope: XScope }) {
      return officialSdkCall(deps, 'tweet_delete', input.scope, input.accessToken, async (client) => (await client.v2.deleteTweet(input.id)).data?.deleted);
    },
  };
  return gateway;
}

export const xGateway = createXGateway();
