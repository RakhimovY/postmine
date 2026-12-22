/**
 * Internal TweetAPI (tweetapi.com) wire transport. The gateway owns admission, retries and logging.
 * The `twitterapi` names are the internal provider id and stay. Rows are mapped here into the raw
 * tweet and author shapes every reader already consumes.
 * Provenance: https://tweetapi.com/openapi-v2.json and probes on 2026-12-22.
 */

import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';

import type { NormalizedXPostUrlEntity } from '@/lib/replies/normalize';
import { optionalString, parseRetryAfterMs, X_WIRE_TIMEOUT_MS } from '@/lib/x-gateway/types';
import { logWarn } from '@/lib/log';
import { isSelfHostOriginPair } from '@/lib/csp';
import { decodeHtmlEntitiesOnce } from './html-text';
import type {
  TwitterApiRawAuthor, TwitterApiRawTweet,
  TwitterApiFailureReason, TwitterApiVendorUnavailable, TwitterApiVendorDetail,
  TwitterApiFailure, TwitterApiProfileFailure, TwitterApiPage, TwitterApiTweetSet,
  TwitterApiOperation, ProviderUsageEntry, ProviderUsageSink, TwitterApiUserSet,
  TwitterApiUserPage, TwitterApiProfileAvailability, TwitterApiUserProfile,
} from '@/lib/x-gateway/types';
export type { TwitterApiFailure, TwitterApiPage } from '@/lib/x-gateway/types';

// ─── pinned contract ───

const TWITTERAPI_BASE_URL = 'https://api.tweetapi.com/tw-v2';

/**
 * Server-side env var carrying the provider key. Documented in .env.example (AGENTS rule).
 * The deployment environment supplies the value; it is never committed, logged, or returned
 * in errors. Read from process.env at call time, never at module load.
 */
export const TWITTERAPI_API_KEY_ENV = 'TWEETAPI_KEY';

/** One call is 1 API unit ($0.0005 pay as you go), whatever the number of rows: 50 credits of $0.00001. */
export const TWITTERAPI_CALL_CREDITS = 50;

export const TWITTERAPI_ENDPOINTS = {
  advancedSearch: { path: '/search', queryType: 'Latest' },
  /** A post with its conversation replies; the default sort is Relevance, Recency REQUIRED. */
  tweetReplies: { path: '/tweet/details', sortBy: 'Recency' },
  tweetsByIds: { path: '/tweet/details-by-ids', batchLimit: 50 },
  /** There is no mentions endpoint: mentions are a Latest search. */
  userMentions: { path: '/search' },
  userTweetTimeline: { path: '/user/posts', withRepliesPath: '/user/tweets-and-replies' },
  userInfo: { path: '/user/by-username' },
  userSearch: { path: '/search' },
  usersByIds: { path: '/user/by-ids', batchLimit: 50 },
  userFollowers: { path: '/user/followers-list', pageSize: 200 },
  userFollowings: { path: '/user/following-list', pageSize: 200 },
  listMembers: { path: '/list/members' },
} as const;


/** Per-call wire controls preserve the frozen X Circle reader signatures. */
interface TwitterApiWireControls { fetch: typeof fetch; signal?: AbortSignal; apiKey?: string }
const wireContext = new AsyncLocalStorage<TwitterApiWireControls>();
export function withTwitterApiWire<T>(controls: TwitterApiWireControls, call: () => Promise<T>): Promise<T> {
  return wireContext.run(controls, call);
}

const PRICING_REF = 'https://tweetapi.com/pricing';

/** Failed calls TweetAPI does not bill; 404 is billed. */
const UNBILLED_STATUSES: readonly number[] = [400, 401, 403, 409, 422, 429];

/** A timeout or an unreadable answer keeps an uncertain reservation, never a claimed price. */
function usageEstimate(
  outcome: 'ok' | 'failed',
  httpStatus: number | null,
): Pick<ProviderUsageEntry, 'estimatedCredits' | 'estimateBasis' | 'basisRef'> {
  const unbilled = outcome === 'failed' && httpStatus !== null && (UNBILLED_STATUSES.includes(httpStatus) || httpStatus >= 500);
  const uncertain = outcome === 'failed' && !unbilled && httpStatus !== 404;
  return {
    estimatedCredits: unbilled ? 0 : TWITTERAPI_CALL_CREDITS,
    estimateBasis: uncertain ? 'unknown' : 'documented',
    basisRef: PRICING_REF,
  };
}

// ─── client operations (one per consumed operation; key read at call time) ────────────────



const VENDOR_BODY_MAX_BYTES = 8192;



const TWITTERAPI_KNOWN_VENDOR_CODES: readonly string[] = [
  'RATE_LIMITED', 'QUOTA_EXHAUSTED', 'SUBSCRIPTION_INACTIVE', 'SEARCH_BUSY', 'SEARCH_UNAVAILABLE',
  'API_KEY_RATE_LIMITED', 'API_KEY_QUOTA_EXHAUSTED',
];
/** These 429s do not clear by waiting. */
const EXHAUSTED_CODES: readonly string[] = ['QUOTA_EXHAUSTED', 'SUBSCRIPTION_INACTIVE', 'API_KEY_QUOTA_EXHAUSTED'];

/** Keys a vendor may put an error identifier under. `type` is deliberately absent - see above. */
const VENDOR_CODE_KEYS = ['code', 'error_code', 'errorCode'] as const;

function unavailableDetail(reason: TwitterApiVendorUnavailable): TwitterApiVendorDetail {
  return {
    kind: 'unavailable',
    unavailableReason: reason,
    code: null,
    parameters: [],
    unrecognizedCodes: 0,
    unrecognizedParameters: 0,
  };
}


function twitterApiFailure(
  reason: TwitterApiFailureReason,
  httpStatus: number | null,
  message: string,
  retriable: boolean,
  // Defaulted so the failures raised OUTSIDE callTwitterApi's three capturing branches say
  // plainly that nothing was captured, instead of implying the vendor stayed silent.
  vendorDetail: TwitterApiVendorDetail = unavailableDetail('not_captured'),
): TwitterApiFailure {
  return { ok: false, reason, httpStatus, message, retriable, vendorDetail };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}


/** One candidate the vendor offered: kept only if it is a member of a known set. */
interface VendorCandidates {
  code: string | null;
  unrecognizedCodes: number;
  names: Set<string>;
  unrecognizedParameters: number;
}

/**
 * The vendor's error identifier, kept ONLY if it is a member of
 * `TWITTERAPI_KNOWN_VENDOR_CODES`. Anything else is counted and discarded - not truncated,
 * not shape-checked, not echoed. A numeric code is stringified before the same membership
 * test, so a number is no more privileged than a string.
 */
function collectVendorCode(source: Record<string, unknown>, into: VendorCandidates): void {
  for (const key of VENDOR_CODE_KEYS) {
    const value = source[key];
    const candidate = typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : optionalString(value);
    if (candidate === null) continue;
    if (TWITTERAPI_KNOWN_VENDOR_CODES.includes(candidate)) {
      into.code ??= candidate;
      continue;
    }
    into.unrecognizedCodes += 1;
  }
}

/**
 * Offending parameter NAMES. Two vendor shapes are read and nothing else: `parameters` as an
 * object (its KEYS are the names - the VALUES, which hold what we actually sent, are never
 * touched) or as an array of names, plus a singular `parameter` string. A candidate is kept
 * only if it is a name THIS CLIENT SENDS; anything else is counted and discarded.
 */
function collectVendorParameterNames(source: Record<string, unknown>, into: VendorCandidates): void {
  const consider = (candidate: string | null): void => {
    if (candidate === null) return;
    if (TWITTERAPI_REQUEST_PARAMETER_NAMES.includes(candidate)) {
      into.names.add(candidate);
      return;
    }
    into.unrecognizedParameters += 1;
  };
  const plural = source.parameters;
  if (isRecord(plural) && !Array.isArray(plural)) {
    for (const name of Object.keys(plural)) consider(name);
  } else if (Array.isArray(plural)) {
    for (const entry of plural) consider(optionalString(entry));
  }
  consider(optionalString(source.parameter));
}



function vendorDetailFrom(body: unknown): TwitterApiVendorDetail {
  if (!isRecord(body)) return unavailableDetail('no_detail_in_body');
  const entries: Record<string, unknown>[] = [body];
  if (Array.isArray(body.errors)) {
    for (const entry of body.errors) if (isRecord(entry)) entries.push(entry);
  }
  const found: VendorCandidates = { code: null, unrecognizedCodes: 0, names: new Set(), unrecognizedParameters: 0 };
  for (const entry of entries) {
    collectVendorCode(entry, found);
    collectVendorParameterNames(entry, found);
  }
  // Bounded by the finite sets themselves: at most one known code and at most as many names
  // as this client has parameters. No arbitrary cap is needed, because nothing arbitrary can
  // get in.
  const parameters = [...found.names].sort();
  if (found.code === null && parameters.length === 0) {
    const sawSomething = found.unrecognizedCodes > 0 || found.unrecognizedParameters > 0;
    return {
      ...unavailableDetail(sawSomething ? 'unrecognized_detail' : 'no_detail_in_body'),
      unrecognizedCodes: found.unrecognizedCodes,
      unrecognizedParameters: found.unrecognizedParameters,
    };
  }
  return {
    kind: 'detail',
    unavailableReason: null,
    code: found.code,
    parameters,
    unrecognizedCodes: found.unrecognizedCodes,
    unrecognizedParameters: found.unrecognizedParameters,
  };
}

/**
 * The ONE place a vendor error body is read, and the only place a raw payload exists - it is
 * a local here and never leaves this function.
 *
 * The read is BOUNDED, not just the retention. `await res.text()` (the first attempt)
 * materialised the entire body before slicing, and `String.slice` counts UTF-16 units, so a
 * "cap" of 8192 admitted roughly 32 KB of multibyte text and any amount of memory pressure
 * first. This streams with a byte budget and abandons the response the moment the budget is
 * exceeded: an oversized body is reported `unparseable_body` because it genuinely was not
 * read, and a declared oversized `content-length` is refused before a single chunk.
 */
async function readVendorDetail(res: Response): Promise<TwitterApiVendorDetail> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > VENDOR_BODY_MAX_BYTES) {
    return unavailableDetail('unparseable_body');
  }
  const stream = res.body;
  if (!stream) return unavailableDetail('no_body');
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > VENDOR_BODY_MAX_BYTES) {
        await reader.cancel();
        return unavailableDetail('unparseable_body');
      }
      chunks.push(value);
    }
  } catch {
    return unavailableDetail('no_body');
  }
  if (bytes === 0) return unavailableDetail('no_body');
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return vendorDetailFrom(JSON.parse(new TextDecoder().decode(joined)) as unknown);
  } catch {
    return unavailableDetail('unparseable_body');
  }
}




async function callTwitterApi(
  path: string,
  params: URLSearchParams,
  timeoutMs: number = X_WIRE_TIMEOUT_MS,
): Promise<{ ok: true; status: number; json: unknown } | TwitterApiFailure> {
  const controls = wireContext.getStore();
  const key = controls?.apiKey ?? (isSelfHostOriginPair() ? undefined : process.env[TWITTERAPI_API_KEY_ENV]);
  if (optionalString(key) === null) {
    return twitterApiFailure('missing_key', null, 'tweetapi.com provider key is not configured', false);
  }
  const url = new URL(`${TWITTERAPI_BASE_URL}${path}`);
  url.search = params.toString();
  let res: Response;
  try {
    // no-store: paid reads must never be served from a cache.
    res = await (controls?.fetch ?? fetch)(url, {
      method: 'GET',
      headers: { 'X-API-Key': key as string, accept: 'application/json' },
      signal: controls?.signal
        ? AbortSignal.any([controls.signal, AbortSignal.timeout(Math.min(timeoutMs, X_WIRE_TIMEOUT_MS))])
        : AbortSignal.timeout(Math.min(timeoutMs, X_WIRE_TIMEOUT_MS)),
      cache: 'no-store',
    });
  } catch {
    // No response ever arrived, so there is no body to read - stated, not guessed.
    return twitterApiFailure(
      'network_error',
      null,
      'tweetapi.com request failed before a response arrived',
      true,
      unavailableDetail('no_response'),
    );
  }
  if (!res.ok) {
    const vendorDetail = await readVendorDetail(res);
    const retriable = (res.status === 429 || res.status >= 500)
      && !(vendorDetail.code !== null && EXHAUSTED_CODES.includes(vendorDetail.code));
    // status line on purpose - the diagnosis lives in the typed, reduced detail, not in a
    // string a caller might log wholesale.
    const failure = twitterApiFailure(
      'http_error',
      res.status,
      `tweetapi.com responded HTTP ${res.status}`,
      retriable,
      vendorDetail,
    );
    const retryAfterMs = retriable ? parseRetryAfterMs(res.headers.get('retry-after'), Date.now()) : null;
    return retryAfterMs === null ? failure : { ...failure, retryAfterMs };
  }
   
  // `res.json()` in one step made OUR timeout or deadline firing mid-body look like a provider
  // body that was "not parseable JSON" - the HTTP 200 + 0 rows failures in x_api_usage. The
  // read is therefore separated: a read that aborts is a transport failure (no usable body),
  // and text that does not parse is a provider fault. Both are retriable within the gateway
  // attempt budget; a valid JSON body of the wrong shape is still judged by the parsers above.
  let text: string;
  try {
    text = await res.text();
  } catch {
    return twitterApiFailure('network_error', res.status, 'tweetapi.com response body read failed', true, unavailableDetail('no_body'));
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    logWarn('x-gateway', 'provider_body_unparseable', unparseableBodyCategories(res, text));
    return twitterApiFailure(
      'invalid_envelope',
      res.status,
      'tweetapi.com body was not parseable JSON',
      true,
      unavailableDetail(text.length === 0 ? 'no_body' : 'unparseable_body'),
    );
  }
  return { ok: true, status: res.status, json };
}

/** Media types the parse-failure line may name; anything else is `other`, never echoed. */
const LOGGED_MEDIA_TYPES: ReadonlySet<string> = new Set(['application/json', 'text/html', 'text/plain', 'application/xml', 'text/xml']);



function unparseableBodyCategories(res: Response, text: string): Record<string, string | number> {
  const mediaType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const head = text.trimStart();
  const bodyKind = text.length === 0 ? 'empty'
    : head.startsWith('<') ? 'markup'
      : head.startsWith('{') || head.startsWith('[') ? 'json_like'
        : 'text';
  return {
    status: res.status,
    mediaType: mediaType === '' ? 'none' : LOGGED_MEDIA_TYPES.has(mediaType) ? mediaType : 'other',
    bodyKind,
    reason: 'parse_error',
  };
}



async function callAndAccount<R extends { ok: true } | TwitterApiProfileFailure>(
  op: TwitterApiOperation,
  usage: ProviderUsageSink | undefined,
  path: string,
  params: URLSearchParams,
  parse: (call: { status: number; json: unknown }) => R,
  countRows: (result: Extract<R, { ok: true }>) => number,
  timeoutMs?: number,
): Promise<R | TwitterApiFailure> {
  const call = await callTwitterApi(path, params, timeoutMs);
  const result = call.ok ? parse(call) : call;
  if (usage && !(call.ok === false && call.reason === 'missing_key')) {
    const rowsReturned = result.ok ? countRows(result as Extract<R, { ok: true }>) : 0;
    const outcome = result.ok ? 'ok' : 'failed';
    const httpStatus = call.ok ? call.status : call.httpStatus;
    usage.record({ op, outcome, httpStatus, rowsReturned, ...usageEstimate(outcome, httpStatus) });
  }
  return result;
}



// ─── TweetAPI rows -> the raw tweet and author shapes ───

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function toUrlEntity(url: Record<string, unknown>) {
  return { url: url.url, expanded_url: url.expandedUrl, display_url: url.displayUrl, indices: url.indices };
}

/**
 * `sparse` marks the account lists (by-ids, People search, list members), where X sends no counts
 * and TweetAPI fills 0: those are unknown, never 0.
 */
function toRawAuthor(user: Record<string, unknown>, sparse = false): TwitterApiRawAuthor {
  const bio = optionalString(user.bio);
  const count = (value: unknown) => (sparse ? null : value);
  return {
    id: user.id,
    userName: user.username,
    name: user.name,
    profilePicture: user.avatar,
    coverPicture: user.banner,
    description: bio,
    profile_bio: { description: bio, entities: { description: { urls: records(user.bioUrls).map(toUrlEntity) } } },
    location: user.location,
    createdAt: user.createdAt,
    followers: count(user.followerCount),
    following: count(user.followingCount),
    statusesCount: count(user.tweetCount),
    isBlueVerified: user.isBlueVerified,
    isVerified: user.verified,
    isAutomated: user.isAutomated,
    possiblySensitive: user.possiblySensitive,
    protected: user.isProtected,
    unavailable: user.isUnavailable,
    unavailableReason: user.unavailableReason,
    pinnedTweetIds: user.pinnedTweetIds,
  };
}

function toRawMedia(item: Record<string, unknown>) {
  return {
    type: item.type,
    media_key: item.key,
    // A video's display image is its poster frame.
    media_url_https: item.type === 'photo' ? item.url : item.thumbnailUrl,
    ext_alt_text: item.altText,
  };
}

/**
 * `fullText` and `text` arrive HTML-escaped, with code-point indices into the escaped string; `noteTweet` (the whole
 * text of a long post) arrives plain, with its own entities. Either way the row carries plain text and indices into it.
 */
function readPostText(tweet: Record<string, unknown>): {
  text: unknown; displayTextRange: unknown; hashtags: unknown; symbols: unknown;
  urls: Record<string, unknown>[]; mentions: Record<string, unknown>[];
} {
  const note = record(tweet.noteTweet);
  const entities = record(tweet.entities);
  const noteText = optionalString(note.text);
  if (noteText) {
    const own = record(note.entities);
    const ownMentions = records(own.userMentions);
    // The reply's leading @mentions are not part of the long text: they stay, without a position in it.
    const start = Array.isArray(tweet.displayTextRange) ? Number(tweet.displayTextRange[0]) : 0;
    const prefix = records(entities.userMentions)
      .filter((mention) => Array.isArray(mention.indices) && Number(mention.indices[1]) <= start
        && !ownMentions.some((other) => other.id === mention.id))
      .map((mention): Record<string, unknown> => ({ ...mention, indices: null }));
    return {
      text: noteText, displayTextRange: [0, Array.from(noteText).length],
      urls: records(own.urls), mentions: [...prefix, ...ownMentions], hashtags: own.hashtags, symbols: own.symbols,
    };
  }
  const escaped = tweet.fullText ?? tweet.text;
  const points = Array.from(typeof escaped === 'string' ? escaped : '');
  const moved = (indices: unknown) => (Array.isArray(indices)
    ? indices.map((index) => Array.from(decodeHtmlEntitiesOnce(points.slice(0, Number(index)).join(''))).length)
    : indices);
  const shifted = (list: unknown): Record<string, unknown>[] => records(list).map((entity) => ({ ...entity, indices: moved(entity.indices) }));
  return {
    text: typeof escaped === 'string' ? decodeHtmlEntitiesOnce(escaped) : escaped,
    displayTextRange: moved(tweet.displayTextRange),
    urls: shifted(entities.urls), mentions: shifted(entities.userMentions),
    hashtags: shifted(entities.hashtags), symbols: shifted(entities.symbols),
  };
}

function toRawTweet(tweet: Record<string, unknown>): TwitterApiRawTweet {
  const replyTo = record(tweet.replyTo);
  const post = readPostText(tweet);
  return {
    id: tweet.id,
    url: tweet.url,
    text: post.text,
    createdAt: tweet.createdAt,
    conversationId: tweet.conversationId,
    inReplyToId: replyTo.tweetId,
    inReplyToUserId: replyTo.userId,
    inReplyToUsername: replyTo.username,
    displayTextRange: post.displayTextRange,
    isReply: tweet.isReply,
    isRetweet: tweet.isRetweet,
    isPinned: tweet.isPinned,
    lang: tweet.lang,
    possiblySensitive: tweet.possiblySensitive,
    promoted: tweet.isPromoted,
    author: isRecord(tweet.author) ? toRawAuthor(tweet.author) : null,
    entities: {
      urls: post.urls.map(toUrlEntity),
      user_mentions: post.mentions.map((mention) => ({
        id_str: mention.id, screen_name: mention.username, name: mention.name, indices: mention.indices,
      })),
      hashtags: post.hashtags,
      symbols: post.symbols,
    },
    extendedEntities: { media: records(tweet.media).map(toRawMedia) },
    quoted_tweet: isRecord(tweet.quotedTweet) ? toRawTweet(tweet.quotedTweet) : null,
    retweeted_tweet: isRecord(tweet.retweetedTweet) ? toRawTweet(tweet.retweetedTweet) : null,
    viewCount: tweet.viewCount,
    likeCount: tweet.likeCount,
    replyCount: tweet.replyCount,
    quoteCount: tweet.quoteCount,
    retweetCount: tweet.retweetCount,
    bookmarkCount: tweet.bookmarkCount,
  };
}

// ─── envelopes ───

function missingArray(httpStatus: number, json: unknown, what: string): TwitterApiFailure {
  return twitterApiFailure('invalid_envelope', httpStatus, `tweetapi.com ${what} envelope is missing its rows`, false, vendorDetailFrom(json));
}

/** Search, timelines, followers and list members: `{ data: [], pagination: { nextCursor } }`. */
function readRows(httpStatus: number, json: unknown, what: string):
  { ok: true; rows: Record<string, unknown>[]; hasMore: boolean; nextCursor: string | null } | TwitterApiFailure {
  const body = record(json);
  if (!Array.isArray(body.data)) return missingArray(httpStatus, json, what);
  const nextCursor = optionalString(record(body.pagination).nextCursor);
  return { ok: true, rows: records(body.data), hasMore: nextCursor !== null, nextCursor };
}

function readTweetPage(call: { status: number; json: unknown }): TwitterApiPage | TwitterApiFailure {
  const page = readRows(call.status, call.json, 'post page');
  return page.ok ? { ok: true, tweets: page.rows.map(toRawTweet), hasMore: page.hasMore, nextCursor: page.nextCursor } : page;
}

function readUserPage(call: { status: number; json: unknown }, sparse = false): TwitterApiUserPage | TwitterApiFailure {
  const page = readRows(call.status, call.json, 'user page');
  return page.ok
    ? { ok: true, users: page.rows.map((user) => toRawAuthor(user, sparse)), hasMore: page.hasMore, nextCursor: page.nextCursor }
    : page;
}

const TWITTERAPI_REQUEST_PARAMETER_NAMES: readonly string[] = [
  'count', 'cursor', 'ids', 'listId', 'query', 'sortBy', 'tweetId', 'type', 'userId', 'userIds', 'username',
];

function pageParams(values: Record<string, string>, cursor: string | undefined): URLSearchParams {
  return new URLSearchParams(cursor ? { ...values, cursor } : values);
}

export async function fetchTwitterApiSearchPage(input: {
  query: string;
  cursor?: string;
  queryType?: 'Latest' | 'Top';
  usage?: ProviderUsageSink;
}): Promise<TwitterApiPage | TwitterApiFailure> {
  const type = input.queryType ?? TWITTERAPI_ENDPOINTS.advancedSearch.queryType;
  return callAndAccount(
    'advanced_search',
    input.usage,
    TWITTERAPI_ENDPOINTS.advancedSearch.path,
    pageParams({ query: input.query, type }, input.cursor),
    (call) => {
      if (type !== 'Top') return readTweetPage(call);
      // Top answers `{ type, content }` items; only the posts are rows here.
      const page = readRows(call.status, call.json, 'post page');
      if (!page.ok) return page;
      const tweets = page.rows.flatMap((item) => (item.type === 'tweet' && isRecord(item.content) ? [toRawTweet(item.content)] : []));
      return { ok: true, tweets, hasMore: page.hasMore, nextCursor: page.nextCursor };
    },
    (page) => page.tweets.length,
  );
}

/** Replies of ONE own post, newest first. */
export async function fetchTwitterApiTweetRepliesPage(input: {
  tweetId: string;
  cursor?: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiPage | TwitterApiFailure> {
  return callAndAccount(
    'tweet_replies',
    input.usage,
    TWITTERAPI_ENDPOINTS.tweetReplies.path,
    pageParams({ tweetId: input.tweetId, sortBy: TWITTERAPI_ENDPOINTS.tweetReplies.sortBy }, input.cursor),
    (call) => {
      const data = record(record(call.json).data);
      if (!Array.isArray(data.replies)) return missingArray(call.status, call.json, 'reply page');
      const nextCursor = optionalString(data.nextCursor);
      return { ok: true, tweets: records(data.replies).map(toRawTweet), hasMore: nextCursor !== null, nextCursor };
    },
    (page) => page.tweets.length,
  );
}

export async function fetchTwitterApiUserTweetTimelinePage(input: {
  userId: string;
  cursor?: string;
  includeReplies?: boolean;
  usage?: ProviderUsageSink;
  timeoutMs?: number;
}): Promise<TwitterApiPage | TwitterApiFailure> {
  const endpoint = TWITTERAPI_ENDPOINTS.userTweetTimeline;
  return callAndAccount(
    'user_tweet_timeline',
    input.usage,
    input.includeReplies === true ? endpoint.withRepliesPath : endpoint.path,
    pageParams({ userId: input.userId }, input.cursor),
    (call) => {
      const page = readTweetPage(call);
      // The replies view also carries the posts being replied to: only the user's own rows are the timeline.
      return page.ok ? { ...page, tweets: page.tweets.filter((tweet) => tweet.author?.id === input.userId) } : page;
    },
    (page) => page.tweets.length,
    input.timeoutMs,
  );
}

export async function fetchTwitterApiUserMentionsPage(input: {
  userName: string;
  sinceTime?: number;
  untilTime?: number;
  cursor?: string;
  usage?: ProviderUsageSink;
  /** Shortens the per-call timeout (never lengthens it). */
  timeoutMs?: number;
}): Promise<TwitterApiPage | TwitterApiFailure> {
  const query = [
    `@${input.userName}`,
    input.sinceTime === undefined ? '' : `since_time:${Math.floor(input.sinceTime)}`,
    input.untilTime === undefined ? '' : `until_time:${Math.floor(input.untilTime)}`,
  ].filter(Boolean).join(' ');
  return callAndAccount(
    'user_mentions',
    input.usage,
    TWITTERAPI_ENDPOINTS.userMentions.path,
    pageParams({ query, type: 'Latest' }, input.cursor),
    readTweetPage,
    (page) => page.tweets.length,
    input.timeoutMs,
  );
}

/** Missing-ID hydration: dedups input, enforces the pinned batch limit, maps by id upstream. */
export async function fetchTwitterApiTweetsByIds(
  tweetIds: readonly string[],
  usage?: ProviderUsageSink,
): Promise<TwitterApiTweetSet | TwitterApiFailure> {
  const unique = [...new Set(tweetIds.filter((id) => typeof id === 'string' && id.trim().length > 0))];
  if (unique.length < 1 || unique.length > TWITTERAPI_ENDPOINTS.tweetsByIds.batchLimit) {
    // Refused before any fetch: the provider never saw a request, so no usage entry.
    return twitterApiFailure(
      'invalid_request',
      null,
      `tweetapi.com lookup accepts 1..${TWITTERAPI_ENDPOINTS.tweetsByIds.batchLimit} unique tweet ids`,
      false,
    );
  }
  return callAndAccount(
    'tweets_by_ids',
    usage,
    TWITTERAPI_ENDPOINTS.tweetsByIds.path,
    new URLSearchParams({ ids: unique.join(',') }),
    (call) => {
      const tweets = record(record(call.json).data).tweets;
      // A null slot is a post X no longer shows: it is simply absent from the set.
      return Array.isArray(tweets) ? { ok: true, tweets: records(tweets).map(toRawTweet) } : missingArray(call.status, call.json, 'lookup');
    },
    (set) => set.tweets.length,
  );
}

export async function fetchTwitterApiUsersByIds(
  userIds: readonly string[],
  usage?: ProviderUsageSink,
  options?: { timeoutMs?: number },
): Promise<TwitterApiUserSet | TwitterApiFailure> {
  const unique = [...new Set(userIds.filter((id) => typeof id === 'string' && id.trim().length > 0))];
  if (unique.length < 1 || unique.length > TWITTERAPI_ENDPOINTS.usersByIds.batchLimit) {
    // Refused before any fetch: the provider never saw a request, so no usage entry.
    return twitterApiFailure(
      'invalid_request',
      null,
      `tweetapi.com user lookup accepts 1..${TWITTERAPI_ENDPOINTS.usersByIds.batchLimit} unique user ids`,
      false,
    );
  }
  return callAndAccount(
    'users_by_ids',
    usage,
    TWITTERAPI_ENDPOINTS.usersByIds.path,
    new URLSearchParams({ userIds: unique.join(',') }),
    (call) => {
      const users = record(call.json).data;
      return Array.isArray(users)
        ? { ok: true, users: records(users).map((user) => toRawAuthor(user, true)) }
        : missingArray(call.status, call.json, 'user lookup');
    },
    (set) => set.users.length,
    options?.timeoutMs,
  );
}

const FOLLOWERS_PREVIEW_PAGE_SIZE = 20;

async function fetchGraphPage(
  op: 'user_followers' | 'user_followers_preview' | 'user_followings',
  input: { userId: string; cursor?: string; usage?: ProviderUsageSink },
): Promise<TwitterApiUserPage | TwitterApiFailure> {
  if (!/^\d{1,20}$/.test(input.userId)) {
    // Refused before any fetch: the provider never saw a request, so no usage entry.
    return twitterApiFailure('invalid_request', null, 'tweetapi.com graph read needs a numeric user id', false);
  }
  const endpoint = op === 'user_followings' ? TWITTERAPI_ENDPOINTS.userFollowings : TWITTERAPI_ENDPOINTS.userFollowers;
  const count = String(op === 'user_followers_preview' ? FOLLOWERS_PREVIEW_PAGE_SIZE : endpoint.pageSize);
  return callAndAccount(
    op,
    input.usage,
    endpoint.path,
    pageParams({ userId: input.userId, count }, input.cursor),
    (call) => readUserPage(call),
    (page) => page.users.length,
  );
}

export async function fetchTwitterApiUserFollowersPage(input: {
  userId: string;
  cursor?: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  return fetchGraphPage('user_followers', input);
}

export async function fetchTwitterApiUserFollowingsPage(input: {
  userId: string;
  cursor?: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  return fetchGraphPage('user_followings', input);
}

export async function fetchTwitterApiFollowersPreview(input: {
  userId: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  return fetchGraphPage('user_followers_preview', input);
}

/** Literal Unicode keyword lookup. One page of People results. */
export async function fetchTwitterApiUserSearchPage(input: {
  query: string;
  usage?: ProviderUsageSink;
  timeoutMs?: number;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  const query = input.query.normalize('NFKC').trim();
  if (!query) return twitterApiFailure('invalid_request', null, 'user search needs a keyword', false);
  return callAndAccount(
    'user_search', input.usage, TWITTERAPI_ENDPOINTS.userSearch.path,
    new URLSearchParams({ query, type: 'People' }),
    (call) => readUserPage(call, true),
    (page) => page.users.length,
    input.timeoutMs,
  );
}

export async function fetchTwitterApiListMembersPage(input: {
  listId: string;
  cursor?: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  if (!/^\d{1,20}$/.test(input.listId)) {
    return twitterApiFailure('invalid_request', null, 'tweetapi.com list read needs a numeric list id', false);
  }
  return callAndAccount(
    'list_members',
    input.usage,
    TWITTERAPI_ENDPOINTS.listMembers.path,
    pageParams({ listId: input.listId }, input.cursor),
    (call) => readUserPage(call, true),
    (page) => page.users.length,
  );
}

/**
 * Profile availability branches. `not_found` is not an availability: there is no profile to
 * carry, so a missing user maps to a TwitterApiFailure with reason `not_found`, like a
 * suspended account the provider returns without an identity.
 */

function bioUrlEntitiesOf(data: Record<string, unknown>): NormalizedXPostUrlEntity[] | undefined {
  const out: NormalizedXPostUrlEntity[] = [];
  for (const entry of records(data.bioUrls)) {
    const url = optionalString(entry.url);
    const expandedUrl = optionalString(entry.expandedUrl);
    const displayUrl = optionalString(entry.displayUrl);
    if (!url || !expandedUrl || !displayUrl) continue;
    out.push({ url, expandedUrl, displayUrl });
  }
  return out.length === 0 ? undefined : out;
}

/** Present numbers pass through (0 stays 0); anything absent or non-numeric is null. */
function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

/** id/username are the mandatory identity extracted by readProfileEnvelope. */
function profileFromData(
  data: Record<string, unknown>,
  id: string,
  username: string,
  availability: TwitterApiProfileAvailability,
): TwitterApiUserProfile {
  return {
    ok: true,
    id,
    username,
    name: optionalString(data.name),
    avatarUrl: optionalString(data.avatar),
    coverUrl: optionalString(data.banner),
    bio: optionalString(data.bio),
    bioUrlEntities: bioUrlEntitiesOf(data),
    location: optionalString(data.location),
    joinedAt: optionalString(data.createdAt),
    verified: typeof data.isBlueVerified === 'boolean' ? data.isBlueVerified : null,
    followers: optionalNumber(data.followerCount),
    following: optionalNumber(data.followingCount),
    tweets: optionalNumber(data.tweetCount),
    availability,
  };
}

function readProfileEnvelope(
  httpStatus: number,
  json: unknown,
): TwitterApiUserProfile | TwitterApiProfileFailure {
  const data = record(json).data;
  if (!isRecord(data)) {
    return twitterApiFailure('invalid_envelope', httpStatus, 'tweetapi.com profile envelope is missing a user object', false, vendorDetailFrom(json));
  }
  const id = optionalString(data.id);
  const username = optionalString(data.username);
  if (data.isUnavailable === true) {
    if (optionalString(data.unavailableReason)?.toLowerCase() !== 'suspended') {
      return twitterApiFailure('provider_error', httpStatus, 'tweetapi.com profile unavailable for an undocumented reason', false, vendorDetailFrom(json));
    }
    if (id === null || username === null) {
      return { ok: false, reason: 'suspended', httpStatus, message: 'tweetapi.com profile is suspended', retriable: false, vendorDetail: vendorDetailFrom(json) };
    }
    return profileFromData(data, id, username, 'suspended');
  }
  if (id === null || username === null) {
    return twitterApiFailure('invalid_envelope', httpStatus, 'tweetapi.com profile envelope is missing a user id or username', false, vendorDetailFrom(json));
  }
  return profileFromData(data, id, username, data.isProtected === true ? 'protected' : 'available');
}

/** Username -> profile read. A missing user is HTTP 404. */
export async function fetchTwitterApiUserProfile(input: {
  username: string;
  usage?: ProviderUsageSink;
  timeoutMs?: number;
}): Promise<TwitterApiUserProfile | TwitterApiProfileFailure> {
  const result = await callAndAccount(
    'user_info',
    input.usage,
    TWITTERAPI_ENDPOINTS.userInfo.path,
    new URLSearchParams({ username: input.username }),
    (call) => readProfileEnvelope(call.status, call.json),
    () => 1,
    input.timeoutMs,
  );
  return !result.ok && result.httpStatus === 404 ? { ...result, reason: 'not_found' } : result;
}
