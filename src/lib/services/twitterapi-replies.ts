/**
 * Internal TwitterAPI.io wire transport. The gateway owns admission, retries and logging.
 * X Circle's grandfathered readers retain their signatures and transport behavior.
 * Provenance: 2026-09-20 paid pilot and vendor endpoint schemas; 2026-10-07 batch probe.
 */

import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';

import type { NormalizedXPostUrlEntity } from '@/lib/replies/normalize';
import { optionalString, parseRetryAfterMs, X_WIRE_TIMEOUT_MS } from '@/lib/x-gateway/types';
import { logWarn } from '@/lib/log';
import { isSelfHostOriginPair } from '@/lib/csp';
import type {
  TwitterApiRawAuthor, TwitterApiRawTweet,
  TwitterApiFailureReason, TwitterApiVendorUnavailable, TwitterApiVendorDetail,
  TwitterApiFailure, TwitterApiProfileFailure, TwitterApiPage, TwitterApiTweetSet,
  TwitterApiOperation, ProviderUsageEntry, ProviderUsageSink, TwitterApiUserSet,
  TwitterApiUserPage, TwitterApiProfileAvailability, TwitterApiUserProfile,
} from '@/lib/x-gateway/types';
export type { TwitterApiFailure, TwitterApiPage } from '@/lib/x-gateway/types';

// ─── pinned contract (typed constants; changing these means re-running the pilot first) ───

const TWITTERAPI_BASE_URL = 'https://api.twitterapi.io';

/**
 * Server-side env var carrying the provider key. Documented in .env.example (AGENTS rule).
 * The deployment environment supplies the value; it is never committed, logged, or returned
 * in errors. Read from process.env at call time, never at module load.
 */
export const TWITTERAPI_API_KEY_ENV = 'TWITTERAPI_IO_KEY';

export const TWITTERAPI_ENDPOINTS = {
  /** Inbox account search. The documented default queryType is Top; the pilot ran Latest. */
  advancedSearch: { path: '/twitter/tweet/advanced_search', queryType: 'Latest', rowsPerPage: 20 },
  /** Replies of one own post. The documented default queryType is Relevance; Latest REQUIRED. */
  tweetReplies: { path: '/twitter/tweet/replies/v2', queryType: 'Latest', rowsPerPage: 20 },
  /** Live probe 2026-10-07: 50 accepted; 100 rejected with max 50 tweet_ids. */
  tweetsByIds: { path: '/twitter/tweets', batchLimit: 50 },
  

  userMentions: { path: '/twitter/user/mentions', rowsPerPage: 20 },
  

  userTweetTimeline: { path: '/twitter/user/tweet_timeline', rowsPerPage: 20 },
   
  userInfo: { path: '/twitter/user/info' },
   
  userSearch: { path: '/twitter/user/search' },
  

  usersByIds: { path: '/twitter/user/batch_info_by_ids', batchLimit: 50 },
  

  userFollowers: { path: '/twitter/user/followers', pageSize: 200 },
  userFollowings: { path: '/twitter/user/followings', pageSize: 200 },
   
  listMembers: { path: '/twitter/list/members', rowsPerPage: 20 },
} as const;


/** Per-call wire controls preserve the frozen X Circle reader signatures. */
interface TwitterApiWireControls { fetch: typeof fetch; signal?: AbortSignal; apiKey?: string }
const wireContext = new AsyncLocalStorage<TwitterApiWireControls>();
export function withTwitterApiWire<T>(controls: TwitterApiWireControls, call: () => Promise<T>): Promise<T> {
  return wireContext.run(controls, call);
}

// INTEGRATION.md:7 (2026-09-20 pilot): sampled tweet reads matched 15 credits per returned
// tweet with embedded author - row-priced, explicitly not extrapolated to other billing.
const PILOT_CREDITS_PER_ROW = 15;
// docs.twitterapi.io api-reference/endpoint/get_user_by_username (+ batch_info_by_ids):
// the user-profile family is priced 18 credits per user.
const USER_INFO_CREDITS_PER_USER = 18;
const PILOT_ROW_BASIS_REF = '/tmp/twitterapi-replies-pilot/INTEGRATION.md:7';
const USER_INFO_BASIS_REF =
  'https://docs.twitterapi.io/api-reference/endpoint/get_user_by_username';
// INTEGRATION.md:48: record estimates separately from balance reconciliation; failed/timeout
// calls retain uncertain reservations until reconciled; no assumed free errors ("at least 15
// for empty-capable reads"). The failed-call floor is that reservation, never a claimed price.
const RESERVATION_BASIS_REF = '/tmp/twitterapi-replies-pilot/INTEGRATION.md:48';
// docs get_user_followers / get_user_followings "Tiered pricing (per follower returned)": 200
// returned = 1 credit each, 100..199 = 2, 20..99 = 3, minimum charge 60 credits per call.
const GRAPH_BASIS_REF = 'https://docs.twitterapi.io/api-reference/endpoint/get_user_followings';
const GRAPH_MIN_CREDITS = 60;
// List members carry no own price: the user-profile rate (18 credits/profile) per returned
// member plus the per-call list premium the pricing page announces from 2026-10-01
// ($0.0015 = 150 credits), both charged (the conservative reading of the design doc).
const LIST_CALL_PREMIUM_CREDITS = 150;
const LIST_BASIS_REF = 'https://twitterapi.io/pricing (profiles 18 credits each + list call premium from 2026-10-01)';

/** Documented graph price for `rows` returned profiles (tier by returned count, 60-credit floor). */
function graphPageCredits(rows: number): number {
  const perProfile = rows >= 200 ? 1 : rows >= 100 ? 2 : 3;
  return Math.max(GRAPH_MIN_CREDITS, perProfile * rows);
}

/** List members call: 18 credits per returned member (one-member floor) plus the list-call premium. */
function listMembersCredits(rows: number): number {
  return Math.max(USER_INFO_CREDITS_PER_USER, USER_INFO_CREDITS_PER_USER * rows) + LIST_CALL_PREMIUM_CREDITS;
}

/** Successful-call estimate: the op's own documented/observed rate for what came back. */
function okEstimate(
  op: TwitterApiOperation,
  rowsReturned: number,
): Pick<ProviderUsageEntry, 'estimatedCredits' | 'estimateBasis' | 'basisRef'> {
  if (op === 'user_search') {
    return {
      estimatedCredits: Math.max(USER_INFO_CREDITS_PER_USER, USER_INFO_CREDITS_PER_USER * rowsReturned),
      estimateBasis: 'unknown',
      basisRef: 'https://docs.twitterapi.io/api-reference/endpoint/search_user.md (profile-rate estimate, not billed price)',
    };
  }
  if (op === 'user_info' || op === 'users_by_ids') {
    // user_info maps exactly one profile or fails; a batch is priced per returned user and
    // keeps the one-user floor so a successful call is never a 0-credit entry.
    return {
      estimatedCredits: Math.max(USER_INFO_CREDITS_PER_USER, USER_INFO_CREDITS_PER_USER * rowsReturned),
      estimateBasis: 'documented',
      basisRef: USER_INFO_BASIS_REF,
    };
  }
  if (op === 'user_followers' || op === 'user_followers_preview' || op === 'user_followings') {
    return { estimatedCredits: graphPageCredits(rowsReturned), estimateBasis: 'documented', basisRef: GRAPH_BASIS_REF };
  }
  if (op === 'list_members') {
    return { estimatedCredits: listMembersCredits(rowsReturned), estimateBasis: 'documented', basisRef: LIST_BASIS_REF };
  }
  // Row-priced endpoints reserve the floor for an empty (but successful) page.
  return {
    estimatedCredits: Math.max(PILOT_CREDITS_PER_ROW, PILOT_CREDITS_PER_ROW * rowsReturned),
    estimateBasis: 'pilot_observed',
    basisRef: PILOT_ROW_BASIS_REF,
  };
}

/** Failed-call estimate: an uncertain reservation - never 0 credits, never a claimed price. */
const FAILED_ESTIMATE: Pick<ProviderUsageEntry, 'estimatedCredits' | 'estimateBasis' | 'basisRef'> =
  {
    estimatedCredits: PILOT_CREDITS_PER_ROW,
    estimateBasis: 'unknown',
    basisRef: RESERVATION_BASIS_REF,
  };

// ─── client operations (one per consumed operation; key read at call time) ────────────────



const VENDOR_BODY_MAX_BYTES = 8192;



const TWITTERAPI_KNOWN_VENDOR_CODES: readonly string[] = [];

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
    return twitterApiFailure('missing_key', null, 'twitterapi.io provider key is not configured', false);
  }
  const url = new URL(path, TWITTERAPI_BASE_URL);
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
      'twitterapi.io request failed before a response arrived',
      true,
      unavailableDetail('no_response'),
    );
  }
  if (!res.ok) {
    const retriable = res.status === 429 || res.status >= 500;
     
    // status line on purpose - the diagnosis lives in the typed, reduced detail, not in a
    // string a caller might log wholesale.
    const failure = twitterApiFailure(
      'http_error',
      res.status,
      `twitterapi.io responded HTTP ${res.status}`,
      retriable,
      await readVendorDetail(res),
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
    return twitterApiFailure('network_error', res.status, 'twitterapi.io response body read failed', true, unavailableDetail('no_body'));
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    logWarn('x-gateway', 'provider_body_unparseable', unparseableBodyCategories(res, text));
    return twitterApiFailure(
      'invalid_envelope',
      res.status,
      'twitterapi.io body was not parseable JSON',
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
    const estimate = result.ok ? okEstimate(op, rowsReturned) : FAILED_ESTIMATE;
    usage.record({
      op,
      outcome: result.ok ? 'ok' : 'failed',
      httpStatus: call.ok ? call.status : call.httpStatus,
      rowsReturned,
      ...estimate,
    });
  }
  return result;
}



function http200ProviderError(json: Record<string, unknown>): TwitterApiFailure | null {
  const status = json.status;
  if (typeof status !== 'string' || status === 'success') return null;
   
  // bounded but UNREDUCED vendor sentence on the object every trace, outcome and checkpoint
  // row consumes. A free-text message is by definition not identifier-shaped, so the same
  // rule that governs codes and parameter names governs it: dropped whole, not truncated.
  // The message is client-made and categorical; everything a reader may act on comes from
  // the reduced `vendorDetail` beside it.
  return twitterApiFailure(
    'provider_error',
    200,
    'twitterapi.io provider error',
    false,
    vendorDetailFrom(json),
  );
}

function readPageEnvelope(
  httpStatus: number,
  json: unknown,
): TwitterApiPage | TwitterApiFailure {
  if (!isRecord(json)) {
    return twitterApiFailure('invalid_envelope', httpStatus, 'twitterapi.io page envelope was not an object', false, vendorDetailFrom(json));
  }
  const providerError = http200ProviderError(json);
  if (providerError) return providerError;
   
  // ({status, code, msg, data: {pin_tweet, tweets[]}, has_next_page, next_cursor} - the
  // pinned last_tweets canary fixture twitterapi-replies-last-tweets-live-envelope.json) while the documented
  // page shape keeps `tweets` at the top level. Both parse; pagination stays top-level in
  // both; `pin_tweet` is ignored; a body with neither array is still invalid_envelope.
  const data = isRecord(json.data) ? json.data : null;
  const tweets = Array.isArray(json.tweets)
    ? json.tweets
    : Array.isArray(data?.tweets) ? data.tweets : null;
  if (tweets === null) {
    return twitterApiFailure('invalid_envelope', httpStatus, 'twitterapi.io page envelope is missing a tweets array', false, vendorDetailFrom(json));
  }
  // has_next_page can false-positive per the provider docs; the sync lane must still stop on
  // empty rows/missing cursor. Surface it faithfully; absent/invalid degrades to stop (false).
  const hasMore = typeof json.has_next_page === 'boolean' ? json.has_next_page : false;
  const nextCursor = optionalString(json.next_cursor);
  return { ok: true, tweets: tweets as TwitterApiRawTweet[], hasMore, nextCursor };
}



const TWITTERAPI_REQUEST_PARAMETER_NAMES: readonly string[] = [
  'cursor',
  'includeParentTweet',
  'includeReplies',
  'list_id',
  'pageSize',
  'query',
  'queryType',
  'sinceTime',
  'tweetId',
  'tweet_ids',
  'userId',
  'userIds',
  'userName',
];



export async function fetchTwitterApiSearchPage(input: {
  query: string;
  cursor?: string;
  queryType?: 'Latest' | 'Top';
  usage?: ProviderUsageSink;
}): Promise<TwitterApiPage | TwitterApiFailure> {
  const params = new URLSearchParams({
    query: input.query,
    queryType: input.queryType ?? TWITTERAPI_ENDPOINTS.advancedSearch.queryType,
    cursor: input.cursor ?? '',
  });
  return callAndAccount(
    'advanced_search',
    input.usage,
    TWITTERAPI_ENDPOINTS.advancedSearch.path,
    params,
    (call) => readPageEnvelope(call.status, call.json),
    (page) => page.tweets.length,
  );
}

/** Replies of ONE own post (queryType=Latest REQUIRED: the documented default is Relevance). */
export async function fetchTwitterApiTweetRepliesPage(input: {
  tweetId: string;
  cursor?: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiPage | TwitterApiFailure> {
  const params = new URLSearchParams({
    tweetId: input.tweetId,
    queryType: TWITTERAPI_ENDPOINTS.tweetReplies.queryType,
    cursor: input.cursor ?? '',
  });
  return callAndAccount(
    'tweet_replies',
    input.usage,
    TWITTERAPI_ENDPOINTS.tweetReplies.path,
    params,
    (call) => readPageEnvelope(call.status, call.json),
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
  const params = new URLSearchParams({
    userId: input.userId,
    includeReplies: input.includeReplies === true ? 'true' : 'false',
    includeParentTweet: 'false',
  });
  if (input.cursor) params.set('cursor', input.cursor);
  return callAndAccount(
    'user_tweet_timeline',
    input.usage,
    TWITTERAPI_ENDPOINTS.userTweetTimeline.path,
    params,
    (call) => readPageEnvelope(call.status, call.json),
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
  const params = new URLSearchParams({ userName: input.userName });
  if (input.sinceTime !== undefined) params.set('sinceTime', String(Math.floor(input.sinceTime)));
  if (input.untilTime !== undefined) params.set('untilTime', String(Math.floor(input.untilTime)));
  if (input.cursor) params.set('cursor', input.cursor);
  return callAndAccount(
    'user_mentions',
    input.usage,
    TWITTERAPI_ENDPOINTS.userMentions.path,
    params,
    (call) => readPageEnvelope(call.status, call.json),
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
      `twitterapi.io lookup accepts 1..${TWITTERAPI_ENDPOINTS.tweetsByIds.batchLimit} unique tweet ids`,
      false,
    );
  }
  const params = new URLSearchParams({ tweet_ids: unique.join(',') });
  return callAndAccount(
    'tweets_by_ids',
    usage,
    TWITTERAPI_ENDPOINTS.tweetsByIds.path,
    params,
    (call) => {
      if (!isRecord(call.json)) {
        return twitterApiFailure('invalid_envelope', call.status, 'twitterapi.io lookup envelope was not an object', false, vendorDetailFrom(call.json));
      }
      const providerError = http200ProviderError(call.json);
      if (providerError) return providerError;
      if (typeof call.json.code === 'number' && call.json.code !== 0) {
        return twitterApiFailure('provider_error', call.status, 'twitterapi.io lookup returned a nonzero code', false, vendorDetailFrom(call.json));
      }
      const tweets = call.json.tweets;
      if (!Array.isArray(tweets)) {
        return twitterApiFailure('invalid_envelope', call.status, 'twitterapi.io lookup envelope is missing a tweets array', false, vendorDetailFrom(call.json));
      }
      return { ok: true, tweets: tweets as TwitterApiRawTweet[] };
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
      `twitterapi.io user lookup accepts 1..${TWITTERAPI_ENDPOINTS.usersByIds.batchLimit} unique user ids`,
      false,
    );
  }
  const params = new URLSearchParams({ userIds: unique.join(',') });
  return callAndAccount(
    'users_by_ids',
    usage,
    TWITTERAPI_ENDPOINTS.usersByIds.path,
    params,
    (call) => {
      if (!isRecord(call.json)) {
        return twitterApiFailure('invalid_envelope', call.status, 'twitterapi.io user lookup envelope was not an object', false, vendorDetailFrom(call.json));
      }
      const providerError = http200ProviderError(call.json);
      if (providerError) return providerError;
      const users = call.json.users;
      if (!Array.isArray(users)) {
        return twitterApiFailure('invalid_envelope', call.status, 'twitterapi.io user lookup envelope is missing a users array', false, vendorDetailFrom(call.json));
      }
      return { ok: true, users: users.filter(isRecord) as TwitterApiRawAuthor[] };
    },
    (set) => set.users.length,
    options?.timeoutMs,
  );
}


/** Graph/list page envelope: `key` is the documented array (`followers`, `followings`, `members`). */
function readUserPageEnvelope(
  httpStatus: number,
  json: unknown,
  key: 'followers' | 'followings' | 'members',
): TwitterApiUserPage | TwitterApiFailure {
  if (!isRecord(json)) {
    return twitterApiFailure('invalid_envelope', httpStatus, 'twitterapi.io user page envelope was not an object', false, vendorDetailFrom(json));
  }
  const providerError = http200ProviderError(json);
  if (providerError) return providerError;
  const users = json[key];
  if (!Array.isArray(users)) {
    return twitterApiFailure('invalid_envelope', httpStatus, `twitterapi.io user page envelope is missing a ${key} array`, false, vendorDetailFrom(json));
  }
  return {
    ok: true,
    users: users.filter(isRecord) as TwitterApiRawAuthor[],
    hasMore: typeof json.has_next_page === 'boolean' ? json.has_next_page : false,
    nextCursor: optionalString(json.next_cursor),
  };
}

 
const FOLLOWERS_PREVIEW_PAGE_SIZE = 20;

async function fetchGraphPage(
  op: 'user_followers' | 'user_followers_preview' | 'user_followings',
  input: { userName: string; cursor?: string; usage?: ProviderUsageSink },
): Promise<TwitterApiUserPage | TwitterApiFailure> {
  const userName = input.userName.trim();
  if (!/^[A-Za-z0-9_]{1,15}$/.test(userName)) {
    // Refused before any fetch: the provider never saw a request, so no usage entry.
    return twitterApiFailure('invalid_request', null, 'twitterapi.io graph read needs an X handle', false);
  }
  const endpoint = op === 'user_followings' ? TWITTERAPI_ENDPOINTS.userFollowings : TWITTERAPI_ENDPOINTS.userFollowers;
  const params = new URLSearchParams({
    userName,
    cursor: input.cursor ?? '',
    pageSize: String(op === 'user_followers_preview' ? FOLLOWERS_PREVIEW_PAGE_SIZE : endpoint.pageSize),
  });
  return callAndAccount(
    op,
    input.usage,
    endpoint.path,
    params,
    (call) => readUserPageEnvelope(call.status, call.json, op === 'user_followings' ? 'followings' : 'followers'),
    (page) => page.users.length,
  );
}

 
export async function fetchTwitterApiUserFollowersPage(input: {
  userName: string;
  cursor?: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  return fetchGraphPage('user_followers', input);
}

 
export async function fetchTwitterApiUserFollowingsPage(input: {
  userName: string;
  cursor?: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  return fetchGraphPage('user_followings', input);
}

 
export async function fetchTwitterApiFollowersPreview(input: {
  userName: string;
  usage?: ProviderUsageSink;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  return fetchGraphPage('user_followers_preview', input);
}

 
function searchUserAuthor(user: Record<string, unknown>): TwitterApiRawAuthor {
  return {
    ...user,
    userName: user.userName ?? user.screen_name ?? user.username,
    profilePicture: user.profilePicture ?? user.profile_image_url_https,
  };
}

/** Literal Unicode keyword lookup. One documented page; HTTP-200 errors are failures. */
export async function fetchTwitterApiUserSearchPage(input: {
  query: string;
  usage?: ProviderUsageSink;
  timeoutMs?: number;
}): Promise<TwitterApiUserPage | TwitterApiFailure> {
  const query = input.query.normalize('NFKC').trim();
  if (!query) return twitterApiFailure('invalid_request', null, 'user search needs a keyword', false);
  return callAndAccount(
    'user_search', input.usage, TWITTERAPI_ENDPOINTS.userSearch.path,
    new URLSearchParams({ query, cursor: '' }),
    (call) => {
      const json = call.json;
      if (!isRecord(json) || (json.status !== undefined && json.status !== 'success') || !Array.isArray(json.users)) {
        return twitterApiFailure('provider_error', call.status, 'user search unavailable', false);
      }
      return {
        ok: true,
        users: json.users.filter(isRecord).map(searchUserAuthor),
        hasMore: json.has_next_page === true,
        nextCursor: optionalString(json.next_cursor),
      };
    },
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
    return twitterApiFailure('invalid_request', null, 'twitterapi.io list read needs a numeric list id', false);
  }
  const params = new URLSearchParams({ list_id: input.listId, cursor: input.cursor ?? '' });
  return callAndAccount(
    'list_members',
    input.usage,
    TWITTERAPI_ENDPOINTS.listMembers.path,
    params,
    (call) => readUserPageEnvelope(call.status, call.json, 'members'),
    (page) => page.users.length,
  );
}

 

/**
 * Profile availability branches. `not_found` is not an availability: there is no profile to
 * carry, so the probed not-found body (2026-09-24) maps to a TwitterApiFailure with reason
 * `not_found`, like a suspended account the provider returns without an identity.
 */



function bioUrlEntitiesOf(data: Record<string, unknown>): NormalizedXPostUrlEntity[] | undefined {
  const bio = data.profile_bio;
  if (!isRecord(bio)) return undefined;
  const entities = isRecord(bio.entities) ? bio.entities : null;
  const description = entities && isRecord(entities.description) ? entities.description : null;
  const urls = description?.urls;
  if (!Array.isArray(urls)) return undefined;
  const out: NormalizedXPostUrlEntity[] = [];
  for (const entry of urls) {
    if (!isRecord(entry)) continue;
    const url = optionalString(entry.url);
    const expandedUrl = optionalString(entry.expanded_url);
    const displayUrl = optionalString(entry.display_url);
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
    avatarUrl: optionalString(data.profilePicture),
    coverUrl: optionalString(data.coverPicture),
    bio: optionalString(data.description),
    bioUrlEntities: bioUrlEntitiesOf(data),
    location: optionalString(data.location),
    joinedAt: optionalString(data.createdAt),
    verified: typeof data.isBlueVerified === 'boolean' ? data.isBlueVerified : null,
    followers: optionalNumber(data.followers),
    following: optionalNumber(data.following),
    tweets: optionalNumber(data.statusesCount),
    availability,
  };
}



function readProfileEnvelope(
  httpStatus: number,
  json: unknown,
): TwitterApiUserProfile | TwitterApiProfileFailure {
  if (!isRecord(json)) {
    return twitterApiFailure('invalid_envelope', httpStatus, 'twitterapi.io profile envelope was not an object', false, vendorDetailFrom(json));
  }
   
  // msg:"user not found", data:null}. Only that exact account message (case-insensitive)
  // classifies: "API key not found" or "endpoint not found" are provider failures, not a
  // missing account. The vendor sentence is READ to classify and never kept: the failure
  // message is client-made. Any other status:"error" body stays provider_error.
  if (
    json.status === 'error' &&
    json.data === null &&
    typeof json.msg === 'string' &&
    json.msg.toLowerCase() === 'user not found'
  ) {
    return { ok: false, reason: 'not_found', httpStatus, message: 'twitterapi.io profile not found', retriable: false, vendorDetail: vendorDetailFrom(json) };
  }
  const providerError = http200ProviderError(json);
  if (providerError) return providerError;
  const data = json.data;
  if (!isRecord(data)) {
    return twitterApiFailure('invalid_envelope', httpStatus, 'twitterapi.io profile envelope is missing a user object', false, vendorDetailFrom(json));
  }
  const id = optionalString(data.id);
  const username = optionalString(data.userName);
  if (data.unavailable === true) {
    const reason = optionalString(data.unavailableReason);
    if (reason?.toLowerCase() !== 'suspended') {
      return twitterApiFailure('provider_error', httpStatus, 'twitterapi.io profile unavailable for an undocumented reason', false, vendorDetailFrom(json));
    }
    if (id === null || username === null) {
      return { ok: false, reason: 'suspended', httpStatus, message: 'twitterapi.io profile is suspended', retriable: false, vendorDetail: vendorDetailFrom(json) };
    }
    return profileFromData(data, id, username, 'suspended');
  }
  if (id === null || username === null) {
    return twitterApiFailure('invalid_envelope', httpStatus, 'twitterapi.io profile envelope is missing a user id or userName', false, vendorDetailFrom(json));
  }
  if (data.protected === true) {
    return profileFromData(data, id, username, 'protected');
  }
  return profileFromData(data, id, username, 'available');
}

/** Username -> profile read (docs: api-reference/endpoint/get_user_by_username). */
export async function fetchTwitterApiUserProfile(input: {
  username: string;
  usage?: ProviderUsageSink;
   
  timeoutMs?: number;
}): Promise<TwitterApiUserProfile | TwitterApiProfileFailure> {
  const params = new URLSearchParams({ userName: input.username });
  return callAndAccount(
    'user_info',
    input.usage,
    TWITTERAPI_ENDPOINTS.userInfo.path,
    params,
    (call) => readProfileEnvelope(call.status, call.json),
    () => 1,
    input.timeoutMs,
  );
}

