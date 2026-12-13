/** Anonymous public audit projection. Provider admission, retries, cache and usage belong to x-gateway. */

import 'server-only';

import type {
  NormalizedXPost,
  NormalizedXPostMedia,
  NormalizedXPostMetrics,
  NormalizedXPostUrlEntity,
} from '@/lib/replies/normalize';
import { createXGateway } from '@/lib/x-gateway';
import type { XGateway } from '@/lib/x-gateway';
import { createAdminSupabase } from '@/lib/services/supabase';
import { randomUUID } from 'node:crypto';
import { readXUsageSummary, type GatewayAdmin, type XScope } from '@/lib/x-gateway/ledger';
import { normalizeTwitterApiTweets, TWITTERAPI_NO_VENDOR_DETAIL } from '@/lib/x-gateway/types';
import type { TwitterApiProfileFailure, TwitterApiProfileFailureReason,
  TwitterApiRawTweet, TwitterApiUserProfile, TwitterApiVendorDetail } from '@/lib/x-gateway/types';

// ─── defaults (documented CANDIDATES, spec v0.2 section 11 - never agreed product limits) ──



export const PUBLIC_AUDIT_READER_DEFAULTS = {
  maxEligible: 40,
  maxPages: 4,
  maxTimelineCalls: 4,
  maxProfileAttempts: 2,
  creditCap: 1236,
} as const;

export interface PublicAuditReaderOptions {
  /** Soft window: collection stops once this many eligible posts are presented. */
  maxEligible?: number;
  /** Hard page-count maximum; exceeding it stops the run with cause "page_limit". */
  maxPages?: number;
  /** Hard timeline-call ceiling (budget family); stops with cause "budget_exhausted". */
  maxTimelineCalls?: number;
  /** Hard profile-call ceiling (budget family); ENFORCED, currently binds nothing. */
  maxProfileAttempts?: number;
  /** Lifetime run credit threshold, enforced atomically by the gateway before every attempt. */
  creditCap?: number;
}

// ─── snapshot shapes ───────────────────────────────────────────────────────────────────────

/** The provider this reader consumes; pinned here so a future provider is a new value. */
export const PUBLIC_AUDIT_PROVIDER = 'twitterapi.io' as const;

 
export type PublicAuditStatus = 'ok' | 'partial' | 'unavailable' | 'provider_error';



export type PublicAuditStopCause =
  | 'target_reached'
  | 'exhausted'
  | 'unavailable'
  | 'provider_error'
  | 'budget_exhausted'
  | 'cursor_loop'
  | 'page_limit';



export type PublicAuditFailureCode = TwitterApiProfileFailureReason | 'timeline_unreadable';

/** The client's failure, preserved verbatim (its message never carries the key or a body). */
export interface PublicAuditFailure {
  code: PublicAuditFailureCode;
  reason: TwitterApiProfileFailureReason;
  httpStatus: number | null;
  retriable: boolean;
  message: string;
  /** The client's reduced vendor detail (finite known sets only, never raw vendor text). */
  vendorDetail: TwitterApiVendorDetail;
}

export interface PublicAuditCounters {
  /** Raw provider rows seen across successful pages (quarantined rows included). */
  fetched: number;
  /** Eligible posts presented in the snapshot (== posts.length). */
  eligible: number;
  /** Successful timeline pages. */
  pages: number;
  /** Every provider call issued, profile pages included - the actual call count. */
  calls: number;
}

export type PublicAuditProfile = Omit<TwitterApiUserProfile, 'ok'>;



export interface PublicAuditQuotedPost {
  id: string;
  text: string;
  authorHandle: string | null;
  authorName: string | null;
  /** The provider's own permalink for the quoted post; null when the row carried none. */
  url: string | null;
}

export interface PublicAuditPost {
  /** Stable string provider id - never a number, never coerced. */
  id: string;
  authorId: string;
  /** Display text the normalizer presents (verbatim note body preferred when one existed). */
  text: string;
  

  textComplete: boolean;
  /** UTC instant or null - absent/unparseable provider times stay null, never invented. */
  createdAt: string | null;
  /** Nullable metrics exactly as normalized - absent values are null, never 0. */
  metrics: NormalizedXPostMetrics;
  /** Image / video-thumbnail media exactly as normalized, no invented fields. */
  media: NormalizedXPostMedia[];
  

  urlEntities?: NormalizedXPostUrlEntity[];
  /** Quoted post id when the provider referenced one; null otherwise. */
  quotedPostId: string | null;
  

  quotedPost?: PublicAuditQuotedPost | null;
  /** Immediate parent id; always null here because replies are ineligible. */
  parentPostId: string | null;
  /** The provider row's original URL, verbatim; null when the row carried none. */
  url: string | null;
}

export interface PublicAuditSnapshot {
  /** True only for completed runs (status "ok"); never true while unavailable. */
  ok: boolean;
  status: PublicAuditStatus;
  stopCause: PublicAuditStopCause;
  /** Null only when the profile itself could not be read (client failure). */
  profile: PublicAuditProfile | null;
  posts: PublicAuditPost[];
  /** The client failure behind status unavailable/provider_error; null on availability stops. */
  failure: PublicAuditFailure | null;
  counters: PublicAuditCounters;
  /**
   * Sum of estimatedCredits over EVERY usage entry the run recorded - failed, HTTP-200
   * error and network entries included: they are uncertain reservations (basis "unknown"),
   * never released. A reservation sum, never a billed fact.
   */
  estimatedCredits: number;
  /** Snapshot assembly time, UTC ISO. */
  fetchedAt: string;
  provider: typeof PUBLIC_AUDIT_PROVIDER;
}


function toFailure(failure: TwitterApiProfileFailure): PublicAuditFailure {
  return {
    code: failure.reason,
    reason: failure.reason,
    httpStatus: failure.httpStatus,
    retriable: failure.retriable,
    message: failure.message,
    vendorDetail: failure.vendorDetail,
  };
}



const TIMELINE_UNREADABLE_FAILURE: PublicAuditFailure = {
  code: 'timeline_unreadable',
  reason: 'provider_error',
  httpStatus: 200,
  retriable: false,
  message: 'twitterapi.io timeline returned no rows for an account with posts',
  vendorDetail: TWITTERAPI_NO_VENDOR_DETAIL,
};

/**
 * Provider rows by string id. The canonical normalizer carries neither the row's own permalink
 * nor the content of a quoted post (quoted/retweeted stay `referenced_posts` id stubs), so the
 * reader reads both from the PROVIDER row it already holds - the same row its `url` came from.
 */
function rawTweetsById(tweets: readonly TwitterApiRawTweet[]): Map<string, TwitterApiRawTweet> {
  const byId = new Map<string, TwitterApiRawTweet>();
  for (const tweet of tweets) {
    if (!tweet || typeof tweet !== 'object') continue;
    const id = typeof tweet.id === 'string' && tweet.id.length > 0 ? tweet.id : null;
    if (id) byId.set(id, tweet);
  }
  return byId;
}



function quotedPostOf(nested: unknown): PublicAuditQuotedPost | null {
  if (!nested || typeof nested !== 'object') return null;
  const quote = nested as Record<string, unknown>;
  const id = typeof quote.id === 'string' && quote.id.length > 0 ? quote.id : null;
  if (id === null) return null;
  const author = quote.author && typeof quote.author === 'object'
    ? (quote.author as Record<string, unknown>)
    : null;
  const authorHandle = typeof author?.userName === 'string' && author.userName.length > 0
    ? author.userName
    : null;
  const text = typeof quote.text === 'string' ? quote.text : '';
  if (text.length === 0 && authorHandle === null) return null;
  return {
    id,
    text,
    authorHandle,
    authorName: typeof author?.name === 'string' && author.name.length > 0 ? author.name : null,
    url: typeof quote.url === 'string' && quote.url.length > 0 ? quote.url : null,
  };
}

function toPublicPost(post: NormalizedXPost, raw: TwitterApiRawTweet | null): PublicAuditPost {
  return {
    id: post.xPostId,
    authorId: post.authorId,
    text: post.text,
    textComplete: true,
    createdAt: post.createdAt,
    metrics: post.metrics,
    media: post.media,
     
    // display layer resolves a raw t.co through them and never invents an expansion.
    urlEntities: post.urlEntities ?? [],
    quotedPostId: post.referencedPosts.find((ref) => ref.type === 'quoted')?.id ?? null,
     
    quotedPost: quotedPostOf(raw?.quoted_tweet),
    parentPostId: post.immediateParentId,
    url: typeof raw?.url === 'string' && raw.url.length > 0 ? raw.url : null,
  };
}



function isEligibleOriginal(post: NormalizedXPost, authorId: string): boolean {
  if (post.authorId !== authorId) return false;
  if (post.immediateParentId !== null) return false;
  return !post.referencedPosts.some((ref) => ref.type === 'retweeted');
}



export function highResAvatarUrl(avatarUrl: string | null): string | null {
  if (avatarUrl === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(avatarUrl);
  } catch {
    return avatarUrl;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'pbs.twimg.com') return avatarUrl;
  if (!parsed.pathname.startsWith('/profile_images/')) return avatarUrl;
  const lifted = parsed.pathname.replace(/_normal(\.[A-Za-z0-9]+)?$/, '_400x400$1');
  if (lifted === parsed.pathname) return avatarUrl;
  parsed.pathname = lifted;
  return parsed.toString();
}

function unavailableSnapshot(
  profile: PublicAuditProfile | null,
  failure: PublicAuditFailure | null,
  calls: number,
  estimatedCredits: number,
  fetchedAt: string,
): PublicAuditSnapshot {
  return {
    ok: false,
    status: 'unavailable',
    stopCause: 'unavailable',
    profile,
    posts: [],
    failure,
    counters: { fetched: 0, eligible: 0, pages: 0, calls },
    estimatedCredits,
    fetchedAt,
    provider: PUBLIC_AUDIT_PROVIDER,
  };
}

function completedOrPartial(input: {
  status: PublicAuditStatus;
  stopCause: PublicAuditStopCause;
  profile: PublicAuditProfile;
  pool: PublicAuditPost[];
  failure: PublicAuditFailure | null;
  fetched: number;
  pages: number;
  calls: number;
  estimatedCredits: number;
  fetchedAt: string;
  maxEligible: number;
}): PublicAuditSnapshot {
  // Chronological presentation: oldest first; unknown times sort last. When more than the
  // window was collected, the NEWEST posts win the cut - an out-of-order first row (a
  // provider-pinned post) never displaces the chronological window.
  const chronological = [...input.pool].sort((a, b) => {
    if (a.createdAt === null && b.createdAt === null) return 0;
    if (a.createdAt === null) return 1;
    if (b.createdAt === null) return -1;
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  });
  const posts = chronological.slice(Math.max(0, chronological.length - input.maxEligible));
  return {
    ok: input.status === 'ok',
    status: input.status,
    stopCause: input.stopCause,
    profile: input.profile,
    posts,
    failure: input.failure,
    counters: {
      fetched: input.fetched,
      eligible: posts.length,
      pages: input.pages,
      calls: input.calls,
    },
    estimatedCredits: input.estimatedCredits,
    fetchedAt: input.fetchedAt,
    provider: PUBLIC_AUDIT_PROVIDER,
  };
}

 

/**
 * Read one username's public audit snapshot: profile first, then up to the eligible-post
 * window of original/quote posts across cursor-paginated timeline pages. Stops at the
 * first of: window reached, provider end of timeline (hasMore false / empty rows / missing
 * cursor), repeated cursor, page maximum, or the per-run budget. Nominal run is 3 calls
 * (profile + 2 pages); counters.calls records the actual number.
 */
export interface PublicAuditReaderDeps {
  admin?: GatewayAdmin;
  gateway?: Pick<XGateway, 'userProfile' | 'userTimeline'>;
}
export async function readPublicAuditSnapshot(input: {
  username: string;
  scopeId?: string;
  options?: PublicAuditReaderOptions;
}, deps: PublicAuditReaderDeps = {}): Promise<PublicAuditSnapshot> {
  if (typeof input.username !== 'string' || input.username.trim().length === 0) {
    throw new TypeError('readPublicAuditSnapshot requires a non-empty username');
  }
  const options = { ...PUBLIC_AUDIT_READER_DEFAULTS, ...input.options };
  const fetchedAt = new Date().toISOString();
  const admin = deps.admin ?? createAdminSupabase();
  const gateway = deps.gateway ?? createXGateway({ admin });
  const scope: XScope = { feature: 'post_audit', scopeId: input.scopeId ?? randomUUID(), runCreditCap: options.creditCap };
  const readUsage = async () => {
    const usage = await readXUsageSummary(admin, scope);
    if (!usage) throw new Error('post_audit_storage_unavailable');
    return usage;
  };
  let usage = await readUsage();
  let calls = usage.calls;
  let spentCredits = usage.estimatedCredits;
  const profileAttempts = usage.operationCalls.user_info ?? 0;
  if (spentCredits >= options.creditCap || profileAttempts >= options.maxProfileAttempts) {
    return unavailableSnapshot(null, null, calls, spentCredits, fetchedAt);
  }
  const profileResult = await gateway.userProfile({ username: input.username,
    scope: { ...scope, maxAttempts: options.maxProfileAttempts - profileAttempts >= 2 ? 2 : 1 } });
  usage = await readUsage(); calls = usage.calls; spentCredits = usage.estimatedCredits;
  if (!profileResult.ok) {
    if (profileResult.kind === 'pause') {
      return { ...unavailableSnapshot(null, null, calls, spentCredits, fetchedAt), status: 'partial', stopCause: 'budget_exhausted' };
    }
    // Includes not_found (probed body) and suspended-without-identity: the reader reports
    // unavailable with the client's reason preserved as the failure code.
    return unavailableSnapshot(null, toFailure(profileResult), calls, spentCredits, fetchedAt);
  }
  const profile: PublicAuditProfile = {
    id: profileResult.id,
    username: profileResult.username,
    name: profileResult.name,
     
    // provider serves is lifted to `_400x400` of the same asset (no extra call).
    avatarUrl: highResAvatarUrl(profileResult.avatarUrl),
    coverUrl: profileResult.coverUrl,
    bio: profileResult.bio,
     
    // the real destination behind a raw t.co instead of inventing an expansion.
    bioUrlEntities: profileResult.bioUrlEntities,
    location: profileResult.location,
    joinedAt: profileResult.joinedAt,
    verified: profileResult.verified,
    followers: profileResult.followers,
    following: profileResult.following,
    tweets: profileResult.tweets,
    availability: profileResult.availability,
  };
  if (profileResult.availability !== 'available') {
    // suspended/protected: explicit unavailable state, the profile itself is honest
    // evidence, and the timeline is never attempted.
    return unavailableSnapshot(profile, null, calls, spentCredits, fetchedAt);
  }

  // Timeline phase.
  const pool = new Map<string, PublicAuditPost>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let fetched = 0;
  let pages = 0;
  let stop: {
    status: PublicAuditStatus;
    stopCause: PublicAuditStopCause;
    failure: PublicAuditFailure | null;
  } | null = null;

  while (stop === null) {
    // Wire-attempt counts and lifetime credits come from the gateway ledger, not a second sink.
    if (
      spentCredits >= options.creditCap ||
      (usage.operationCalls.user_tweet_timeline ?? 0) >= options.maxTimelineCalls
    ) {
      stop = { status: 'partial', stopCause: 'budget_exhausted', failure: null };
      break;
    }
    if (cursor !== undefined) {
      if (seenCursors.has(cursor)) {
        stop = { status: 'partial', stopCause: 'cursor_loop', failure: null };
        break;
      }
      seenCursors.add(cursor);
    }

    const remainingCalls = options.maxTimelineCalls - (usage.operationCalls.user_tweet_timeline ?? 0);
    const pageResult = await gateway.userTimeline({ userId: profile.id, cursor,
      scope: { ...scope, maxAttempts: remainingCalls >= 2 ? 2 : 1 } });
    usage = await readUsage(); calls = usage.calls; spentCredits = usage.estimatedCredits;

    if (!pageResult.ok) {
      if (pageResult.kind === 'pause') {
        stop = { status: 'partial', stopCause: 'budget_exhausted', failure: null };
        break;
      }
      // Exhausted gateway failures retain any previously collected pages; there is no fallback.
      const failure = toFailure(pageResult);
      stop =
        pages === 0
          ? { status: 'provider_error', stopCause: 'provider_error', failure }
          : { status: 'partial', stopCause: 'provider_error', failure };
      break;
    }

    pages += 1;
    fetched += pageResult.tweets.length;
    const rawById = rawTweetsById(pageResult.tweets);
    const normalized = normalizeTwitterApiTweets(pageResult.tweets);
    for (const post of normalized.posts) {
      if (!isEligibleOriginal(post, profile.id)) continue;
      if (pool.has(post.xPostId)) continue;
      pool.set(post.xPostId, toPublicPost(post, rawById.get(post.xPostId) ?? null));
    }

    // Post-page stops, contract order: an unreadable first page, then window, then provider
    // end-of-timeline, then the pinned page maximum. has_next_page can false-positive, so
    // empty rows and a missing cursor stop exactly like hasMore false.
    if (pages === 1 && pageResult.tweets.length === 0 && (profile.tweets ?? 0) > 0) {
      stop = { status: 'unavailable', stopCause: 'unavailable', failure: TIMELINE_UNREADABLE_FAILURE };
    } else if (pool.size >= options.maxEligible) {
      stop = { status: 'ok', stopCause: 'target_reached', failure: null };
    } else if (pageResult.tweets.length === 0) {
      stop = { status: 'ok', stopCause: 'exhausted', failure: null };
    } else if (!pageResult.hasMore) {
      stop = { status: 'ok', stopCause: 'exhausted', failure: null };
    } else if (pageResult.nextCursor === null) {
      stop = { status: 'ok', stopCause: 'exhausted', failure: null };
    } else if (pages >= options.maxPages) {
      stop = { status: 'partial', stopCause: 'page_limit', failure: null };
    } else {
      cursor = pageResult.nextCursor;
    }
  }

  return completedOrPartial({
    status: stop.status,
    stopCause: stop.stopCause,
    profile,
    pool: [...pool.values()],
    failure: stop.failure,
    fetched,
    pages,
    calls,
    estimatedCredits: spentCredits,
    fetchedAt,
    maxEligible: options.maxEligible,
  });
}
