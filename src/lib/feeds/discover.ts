


import { randomUUID } from 'node:crypto';
import { isSelfHostOriginPair } from '@/lib/csp';

import type { RepliesScope } from '@/lib/replies/store';
import type { HomeFeedsSearchReserveInput, HomeFeedsSearchReserveResult } from '@/lib/home/store';
import { scopedProviderConfigured } from '@/lib/x-gateway';
import type { XGateway } from '@/lib/x-gateway';
import { parseCreditCap, FEEDS_RESERVATIONS, readFeedsCallEvidence,
  type FeedsCallEvidence, type GatewayAdmin, type GatewayPauseReason } from '@/lib/x-gateway/ledger';
import { awaitXCapacity } from '@/lib/x-gateway/rate-limit';
import { buildXQuery } from '@/lib/x-gateway/query';
import type { XQueryAtom, XQueryInput } from '@/lib/x-gateway/query';
import type { TwitterApiFailureReason, TwitterApiRawTweet } from '@/lib/x-gateway/types';

import {
  decodeDiscoverCursor,
  encodeDiscoverCursor,
  keywordsHash,
  nextProviderPosition,
  providerQueryHash,
  providerContinuation,
  type ProviderPosition,
  type DiscoverCursor,
  type TopContinuation,
  type TopRoundCursor,
} from './cursor';
import { feedsDropReason, repliedPostIds } from './filters';
import { toFeedPost, type FeedPost } from './post';
import type { NetworkLoader } from './network';
import type { ExcludeTopic } from './presets';
import {
  FEEDS_MIN_LIKES,
  FEEDS_WINDOW_HOURS,
  buildDiscoverQuery,
  buildKeywordClause,
  displayQuery,
  memberChunkQuery,
  type FeedsMode,
} from './query';
import { rankFeedPosts } from './rank';
import { RelevanceUnavailableError, createRelevanceScorer, type FeedsEmbedders, type RelevanceScorer } from './relevance';
import { createSemanticScoreStore } from './semantic-scores';

export const FEEDS_PAGE_TARGET = 15;
export const FEEDS_MAX_PROVIDER_PAGES_PER_REQUEST = 3;

export interface DiscoverDeps {
  fetchSearchPage: XGateway['searchTweets'];
  embed: FeedsEmbedders;
  admin: GatewayAdmin;
  now: () => Date;
  env: Readonly<Record<string, string | undefined>>;
  /** Network-first authors of mode top (network.ts). */
  network: NetworkLoader;
}

export interface DiscoverInput {
  /** Already normalized (trimmed, deduplicated, bounded) by the caller. */
  keywords: string[];
  mode: FeedsMode;
  excludeTopics: readonly ExcludeTopic[];
  includeReplied: boolean;
  excludePostIds: readonly string[];
   
  relevanceFloor: number;
  cursor?: string;
   
  relevanceAnchor?: string;
}

export interface DiscoverResponse {
  posts: FeedPost[];
  hasMore: boolean;
  cursor: string | null;
  query: string;
  filters: { windowHours: number; minLikes: number; relevanceFloor: number };
}

export type DiscoverResult =
  | { ok: true; response: DiscoverResponse }
  | { ok: false; status: 400; error: 'invalid_body' | 'invalid_cursor' }
  | { ok: false; status: 502; error: 'feeds_provider_failed'; reason: TwitterApiFailureReason }
  | { ok: false; status: 503; error: 'feeds_provider_unavailable' | 'relevance_unavailable' }
  | { ok: false; status: 503; error: 'feeds_paused'; reason: GatewayPauseReason };

export async function discoverFeedPosts(
  deps: DiscoverDeps,
  scope: RepliesScope,
  input: DiscoverInput,
): Promise<DiscoverResult> {
  if (input.mode === 'latest') {
    const { fetchSearchPage, embed, admin, now, env } = deps;
    return discoverTopicPosts({ fetchSearchPage, embed, admin, now, env }, scope, { ...input, mode: 'latest' }, { mode: 'latest' });
  }
  const clause = buildKeywordClause(input.keywords);
  if (!clause) return { ok: false, status: 400, error: 'invalid_body' };
  const hash = keywordsHash(input.keywords, input.relevanceAnchor);
  const startedAt = deps.now();
  let sinceTime = Math.floor(startedAt.getTime() / 1000) - FEEDS_WINDOW_HOURS * 3600;
  let saved: DiscoverCursor | undefined;
  if (input.cursor !== undefined) {
    const decoded = decodeDiscoverCursor(input.cursor);
    if (!decoded || decoded.keywordsHash !== hash || decoded.mode !== input.mode) {
      return { ok: false, status: 400, error: 'invalid_cursor' };
    }
    sinceTime = decoded.sinceTime;
    saved = decoded;
  }
  if (!await scopedProviderConfigured(deps.admin, scope, deps.env)) {
    return { ok: false, status: 503, error: 'feeds_provider_unavailable' };
  }

  const joined = input.relevanceAnchor ?? displayQuery(input.keywords);
  const scorer = createRelevanceScorer(deps.embed, joined, {
    store: createSemanticScoreStore(deps.admin, scope),
    parameters: {
      query: joined, source: 'topic-network-first', mode: input.mode,
      excludeTopics: input.excludeTopics, includeReplied: input.includeReplied,
      relevanceFloor: input.relevanceFloor,
    },
  });
  const ledgerScope = { ...scope, requestId: randomUUID() };
  return discoverTopRound(deps, scope, input, ledgerScope, clause, hash, sinceTime, saved, scorer);
}

export type TopicDiscoveryStop =
  | { kind: 'pause'; reason: 'daily_credit_cap' }
  | { kind: 'provider_unavailable' }
  | { kind: 'unknown'; receiptId: string }
  | { kind: 'transient_failure'; receiptId: string; failureObservation?: 'no_response_transport'; retryable: boolean }
  | { kind: 'finalized_error'; receiptId: string; outcome: 'ok' | 'failed'; scoring: boolean;
      proof: { cursor: string | null; hasMore: boolean; providerEnd: boolean } | null;
      priorScores?: ReadonlyMap<string, number> };

export interface TopicDiscoveryLifecycle {
  beforeWire(receiptId: string): Promise<void>;
  scored(input: { receiptId: string; response: DiscoverResponse; providerEnd: boolean; complete: boolean }): Promise<void>;
  stopped(input: TopicDiscoveryStop): Promise<void>;
}

export type TopicDiscoveryProfile =
  | { mode: 'latest'; purpose?: never }
  | { mode: 'latest'; purpose: 'home'; requestId: string; attemptId: string;
      sinceTime?: number;
      reserveFeedsSearch(pageIndex: HomeFeedsSearchReserveInput['pageIndex'],
        budget: HomeFeedsSearchReserveInput['budget']): Promise<HomeFeedsSearchReserveResult>;
      lifecycle: TopicDiscoveryLifecycle };

/** ONE sequential Latest envelope. This entry has neither a network dependency nor a network branch. */
export async function discoverTopicPosts(
  deps: Omit<DiscoverDeps, 'network'>,
  scope: RepliesScope,
  input: DiscoverInput & { mode: 'latest' },
  profile: TopicDiscoveryProfile,
): Promise<DiscoverResult> {
  const home = profile.purpose === 'home' ? profile : undefined;
  const clause = buildKeywordClause(input.keywords);
  if (!clause) return { ok: false, status: 400, error: 'invalid_body' };
  const hash = keywordsHash(input.keywords, input.relevanceAnchor);
  const startedAt = deps.now();
  let provider: ProviderPosition = { providerCursor: '' };
  let sinceTime = home?.sinceTime ?? Math.floor(startedAt.getTime() / 1000) - FEEDS_WINDOW_HOURS * 3600;
  if (input.cursor !== undefined) {
    const decoded = decodeDiscoverCursor(input.cursor, home?.purpose);
    if (!decoded || decoded.keywordsHash !== hash || decoded.mode !== 'latest') {
      return { ok: false, status: 400, error: 'invalid_cursor' };
    }
    provider = { providerCursor: decoded.providerCursor, queryHash: decoded.queryHash };
    sinceTime = decoded.sinceTime;
  }
  const topicInput = buildDiscoverQuery(clause, sinceTime, home?.purpose);
  const renderedTopic = buildXQuery(topicInput);
  if (!renderedTopic.ok) return { ok: false, status: 400, error: 'invalid_body' };
  const topicQuery = renderedTopic.query;
  if (home && input.cursor !== undefined && (provider.providerCursor === '' || provider.queryHash !== providerQueryHash(topicQuery))) {
    return { ok: false, status: 400, error: 'invalid_cursor' };
  }
  const configured = () => scopedProviderConfigured(deps.admin, scope, deps.env);
  const unavailable = async (): Promise<DiscoverResult> => {
    await home?.lifecycle.stopped({ kind: 'provider_unavailable' });
    return { ok: false, status: 503, error: 'feeds_provider_unavailable' };
  };
  if (!await configured()) return unavailable();
  const ledgerScope = { ...scope, requestId: home?.requestId ?? randomUUID() };
  const joined = input.relevanceAnchor ?? displayQuery(input.keywords);
  const scorer = createRelevanceScorer(deps.embed, joined, {
    store: createSemanticScoreStore(deps.admin, scope),
    parameters: {
      query: home ? JSON.stringify(['home-semantic-attempt-v1', home.attemptId, joined]) : joined,
      source: 'topic-network-first', mode: 'latest',
      excludeTopics: input.excludeTopics, includeReplied: input.includeReplied,
      relevanceFloor: input.relevanceFloor,
    },
  });
  const seen = new Set(input.excludePostIds);
  const candidates: TwitterApiRawTweet[] = [];
  let scores: ReadonlyMap<string, number> = new Map();
  let pages = 0;
  const minLikes = home ? 0 : FEEDS_MIN_LIKES;
  const survivors = () => candidates.filter((tweet) => (scores.get(String(tweet.id)) ?? -1) >= input.relevanceFloor);
  const respond = (hasMore: boolean): DiscoverResult => ({
    ok: true,
    response: {
      posts: rankFeedPosts('latest', survivors().map((tweet) => toFeedPost(tweet, scores.get(String(tweet.id)) as number))),
      hasMore,
      cursor: hasMore ? encodeDiscoverCursor({ ...provider, sinceTime, mode: 'latest', keywordsHash: hash,
        ...(home ? { purpose: 'home' as const } : {}) }) : null,
      query: joined,
      filters: { windowHours: FEEDS_WINDOW_HOURS, minLikes, relevanceFloor: input.relevanceFloor },
    },
  });

  for (;;) {
    let reservation: Extract<HomeFeedsSearchReserveResult, { kind: 'reserved' | 'retry_reserved' }> | undefined;
    if (home) {
      // The bound is the shared Latest maximum; narrow to the REAL producer's page-index union.
      if (pages >= FEEDS_MAX_PROVIDER_PAGES_PER_REQUEST || (pages !== 0 && pages !== 1 && pages !== 2)) {
        throw new Error('home_search_page_out_of_range');
      }
       
      if (pages > 0 && isSelfHostOriginPair() && !await configured()) return unavailable();
      await awaitXCapacity({});
      if (isSelfHostOriginPair() && !await configured()) return unavailable();
      const result = await home.reserveFeedsSearch(pages, {
        day: deps.now().toISOString().slice(0, 10), reservation: FEEDS_RESERVATIONS.advanced_search,
        cap: parseCreditCap(deps.env.X_API_DAILY_CREDIT_CAP),
      });
      if (result.kind !== 'reserved' && result.kind !== 'retry_reserved' && (result.kind !== 'pause' || result.reason !== 'daily_credit_cap')) {
        // No lifecycle mutation or ordinary fallback: the source reads the real winner.
        throw new Error('home_search_reservation_not_owned');
      }
      if (result.kind === 'pause') {
        await home.lifecycle.stopped({ kind: 'pause', reason: result.reason });
        return { ok: false, status: 503, error: 'feeds_paused', reason: result.reason };
      }
      reservation = result;
    }
    // Home's durable before-wire checkpoint is outside gateway catches: rejection dispatches nothing.
    if (home && reservation) await home.lifecycle.beforeWire(reservation.id);
    const query = topicQuery;
    const page = await deps.fetchSearchPage({
      query: topicInput, cursor: providerContinuation(provider, query), queryType: 'Latest',
      scope: { feature: home ? 'home_niche' : 'feeds_discover', workspaceId: scope.workspaceId,
        userId: scope.userId, xAccountId: scope.xAccountId, scopeId: ledgerScope.requestId,
        ...(reservation ? { admission: { mode: 'adopted' as const, reservationId: reservation.id } } : {}) },
    });
    if (!page.ok && page.kind === 'pause') {
      if (home && reservation) await home.lifecycle.stopped({ kind: 'unknown', receiptId: reservation.id });
      return home || pages === 0 || page.reason === 'ledger_unavailable'
        ? { ok: false, status: 503, error: 'feeds_paused', reason: page.reason } : respond(true);
    }
    const outcome = page.ok ? 'ok' as const : 'failed' as const;
    let paidEvidence: FeedsCallEvidence | undefined;
    if (home && reservation) {
      const evidence = await readFeedsCallEvidence(deps.admin, scope, { requestId: ledgerScope.requestId, admissionReceiptId: reservation.id });
      paidEvidence = evidence;
      if (evidence.kind !== outcome) {
        await home.lifecycle.stopped({ kind: 'unknown', receiptId: reservation.id });
        return { ok: false, status: 503, error: 'feeds_paused', reason: 'ledger_unavailable' };
      }
    }
    if (!page.ok) {
      if (home && reservation) {
        const transient = pages === 0 && paidEvidence?.kind === 'failed'
          && paidEvidence.provider === 'twitterapi' && paidEvidence.feature === 'home_niche' && paidEvidence.estimatedCredits > 0
          && (paidEvidence.httpStatus === 429 || (paidEvidence.httpStatus !== null && paidEvidence.httpStatus >= 500 && paidEvidence.httpStatus <= 599)
            || (paidEvidence.httpStatus === null && page.vendorDetail.kind === 'unavailable' && page.vendorDetail.unavailableReason === 'no_response'));
        await home.lifecycle.stopped(transient
          ? { kind: 'transient_failure', receiptId: reservation.id,
              retryable: reservation.kind === 'reserved' || reservation.retryOrdinal < 2,
              ...(paidEvidence && 'httpStatus' in paidEvidence && paidEvidence.httpStatus === null ? { failureObservation: 'no_response_transport' as const } : {}) }
          : { kind: 'finalized_error', receiptId: reservation.id, outcome, scoring: false, proof: null });
      }
      if (page.reason === 'missing_key') return { ok: false, status: 503, error: 'feeds_provider_unavailable' };
      return home || pages === 0 ? { ok: false, status: 502, error: 'feeds_provider_failed', reason: page.reason } : respond(true);
    }
    pages += 1;
    const hasNext = page.hasMore && page.nextCursor !== null;
    const next = hasNext ? nextProviderPosition(page.nextCursor as string, query) : provider;
    const proof = {
      hasMore: hasNext, providerEnd: !page.hasMore,
      cursor: home && hasNext ? encodeDiscoverCursor({ ...next, sinceTime, mode: 'latest', keywordsHash: hash, purpose: 'home' }) : null,
    };
    let scoring = false;
    let response: DiscoverResult | undefined;
    let complete: boolean;
    try {
      const nowMs = deps.now().getTime();
      const passed = page.tweets.filter((tweet) => {
        if (home && tweet.author?.id === scope.xAccountId) return false;
        if (feedsDropReason(tweet, { excludedIds: seen, excludeTopics: input.excludeTopics, minLikes, nowMs }) !== null) return false;
        seen.add(String(tweet.id));
        return true;
      });
      const replied = input.includeReplied ? new Set<string>()
        : await repliedPostIds(deps.admin, scope, passed.map((tweet) => String(tweet.id)));
      const fresh = passed.filter((tweet) => !replied.has(String(tweet.id)));
      candidates.push(...fresh);
      scoring = true;
      scores = await scorer.score(fresh.map((tweet) => ({ id: String(tweet.id), text: String(tweet.text) })));
      scoring = false;
      if (hasNext) provider = next;
      complete = !hasNext || survivors().length >= FEEDS_PAGE_TARGET || pages >= FEEDS_MAX_PROVIDER_PAGES_PER_REQUEST;
      if (home || complete) response = respond(hasNext);
    } catch (error) {
      if (home && reservation) {
        await home.lifecycle.stopped({ kind: 'finalized_error', receiptId: reservation.id, outcome, scoring, proof,
          ...(scoring ? {} : { priorScores: scores }) });
      } else if (!(error instanceof RelevanceUnavailableError)) {
        throw error;
      }
      return { ok: false, status: 503, error: 'relevance_unavailable' };
    }
    if (response?.ok && home && reservation) await home.lifecycle.scored({ receiptId: reservation.id, response: response.response,
      providerEnd: proof.providerEnd, complete });
    if (complete && response) return response;
  }
}

/** All selected continuations are consumed; failed/denied ones keep their exact position. */
async function discoverTopRound(
  deps: DiscoverDeps,
  scope: RepliesScope,
  input: DiscoverInput,
  ledgerScope: RepliesScope & { requestId: string },
  clause: readonly XQueryAtom[],
  hash: string,
  sinceTime: number,
  saved: DiscoverCursor | undefined,
  scorer: RelevanceScorer,
): Promise<DiscoverResult> {
  const first: TopContinuation = { providerCursor: '', state: 'pending' };
  const top: TopRoundCursor = saved?.top ?? {
    topic: saved && !saved.network
      ? { providerCursor: saved.providerCursor, queryHash: saved.queryHash, state: 'pending' }
      : { ...first },
    network: {
      generation: saved?.network?.generation ?? '',
      nextOffset: saved?.network?.offset ?? 0,
      rotation: 0,
      exhausted: saved !== undefined && saved.network === undefined,
      chunks: [],
    },
  };
  const plans: Array<{ query: string; input: XQueryInput; continuation: TopContinuation; network: boolean }> = [];
  const network = top.network;
  let networkEnd = network.exhausted;
  if (!network.exhausted) {
    const loaded = await deps.network(ledgerScope.requestId);
    if (!loaded.ok) return loaded;
    const handles = loaded.members.map((member) => member.handle);
    if (saved?.top && network.generation === loaded.generation
      && (network.nextOffset > handles.length
        || network.chunks.some((chunk) => chunk.offset >= handles.length || chunk.endOffset > handles.length))) {
      return { ok: false, status: 400, error: 'invalid_cursor' };
    }
    if (network.generation !== loaded.generation) {
      network.nextOffset = 0;
      network.rotation = 0;
      network.chunks = [];
    } else if (saved?.network && network.nextOffset < handles.length) {
      // Legacy cursor: earlier chunks are exhausted, this chunk retains its continuation.
      const chunk = memberChunkQuery(handles, network.nextOffset, clause, sinceTime);
      network.chunks.push({
        offset: network.nextOffset, endOffset: network.nextOffset + chunk.count,
        providerCursor: saved.providerCursor,
        queryHash: saved.queryHash, state: 'pending',
      });
      network.nextOffset += chunk.count;
    }
    network.generation = loaded.generation;
    // Handles can grow without changing the id-based snapshot generation. A rebuilt chunk
    // may now fit fewer members than its saved interval; keep the uncovered suffix pending
    // rather than jumping to the next old chunk offset and silently skipping those members.
    const rotating = network.chunks[network.rotation];
    for (let index = 0; index < network.chunks.length; index += 1) {
      const continuation = network.chunks[index];
      if (continuation.state === 'exhausted') continue;
      const end = continuation.endOffset;
      const chunk = memberChunkQuery(handles.slice(continuation.offset, end), 0, clause, sinceTime);
      if (chunk.count === 0) return { ok: false, status: 400, error: 'invalid_cursor' };
      const next = continuation.offset + chunk.count;
      if (next < end) {
        continuation.endOffset = next;
        network.chunks.splice(index + 1, 0, { ...first, offset: next, endOffset: end });
      }
    }
    if (rotating) network.rotation = network.chunks.indexOf(rotating);
    const slots = FEEDS_MAX_PROVIDER_PAGES_PER_REQUEST - (top.topic.state === 'exhausted' ? 0 : 1);
    const opened = network.chunks.length;
    // Rotate pending opened chunks before allocating unopened chunks. A continuing/failed
    // chunk gets service within ceil(opened / slots) requests, not just the first chunk forever.
    for (let step = 0; step < opened && plans.length < slots; step += 1) {
      const index = (network.rotation + step) % opened;
      const continuation = network.chunks[index];
      if (continuation.state === 'exhausted') continue;
      const chunk = memberChunkQuery(handles.slice(continuation.offset, continuation.endOffset), 0, clause, sinceTime);
      plans.push({ query: chunk.query, input: chunk.input, continuation, network: true });
    }
    while (plans.length < slots && network.nextOffset < handles.length) {
      const offset = network.nextOffset;
      const chunk = memberChunkQuery(handles, offset, clause, sinceTime);
      if (chunk.count === 0) return { ok: false, status: 400, error: 'invalid_cursor' };
      const continuation = { ...first, offset, endOffset: offset + chunk.count };
      network.chunks.push(continuation);
      network.nextOffset += chunk.count;
      plans.push({ query: chunk.query, input: chunk.input, continuation, network: true });
    }
    if (plans.length > 0) {
      const last = plans[plans.length - 1].continuation;
      network.rotation = (network.chunks.findIndex((chunk) => chunk === last) + 1) % network.chunks.length;
    }
    networkEnd = network.nextOffset >= handles.length;
  }
  if (top.topic.state !== 'exhausted') {
    const topicInput = buildDiscoverQuery(clause, sinceTime);
    const rendered = buildXQuery(topicInput);
    if (!rendered.ok) return { ok: false, status: 400, error: 'invalid_body' };
    plans.push({ query: rendered.query, input: topicInput, continuation: top.topic, network: false });
  }

  // Each gateway attempt owns its receipt; every concurrent branch settles before response dispatch.
  const results = await Promise.all(plans.map(async (plan) => {
    const page = await deps.fetchSearchPage({
      query: plan.input, cursor: providerContinuation(plan.continuation, plan.query), queryType: 'Top',
      scope: { feature: 'feeds_discover', workspaceId: scope.workspaceId, userId: scope.userId,
        xAccountId: scope.xAccountId, scopeId: ledgerScope.requestId },
    });
    return !page.ok && page.kind === 'pause'
      ? { kind: 'pause' as const, reason: page.reason } : { kind: 'page' as const, page };
  }));
  if (results.some((result) => result.kind === 'pause' && result.reason === 'ledger_unavailable')) {
    return { ok: false, status: 503, error: 'feeds_paused', reason: 'ledger_unavailable' };
  }
  if (results.some((result) => result.kind === 'page' && !result.page.ok && result.page.reason === 'missing_key')) {
    return { ok: false, status: 503, error: 'feeds_provider_unavailable' };
  }

  const seen = new Set(input.excludePostIds);
  const candidates: TwitterApiRawTweet[] = [];
  const networkIds = new Set<string>();
  let capDenied = false;
  let providerFailure: TwitterApiFailureReason | undefined;
  const nowMs = deps.now().getTime();
  for (let index = 0; index < plans.length; index += 1) {
    const plan = plans[index];
    const result = results[index];
    if (result.kind === 'pause') {
      plan.continuation.state = 'failed';
      capDenied = true;
      continue;
    }
    if (!result.page.ok) {
      plan.continuation.state = 'failed';
      providerFailure ??= result.page.reason;
      continue;
    }
    const page = result.page;
    if (page.hasMore && page.nextCursor !== null) {
      Object.assign(plan.continuation, nextProviderPosition(page.nextCursor, plan.query), { state: 'pending' });
    } else {
      plan.continuation.state = 'exhausted';
    }
    for (const tweet of page.tweets) {
      if (feedsDropReason(tweet, {
        excludedIds: seen, excludeTopics: input.excludeTopics,
        minLikes: plan.network ? 0 : FEEDS_MIN_LIKES, nowMs,
      }) !== null) continue;
      seen.add(String(tweet.id));
      candidates.push(tweet);
      if (plan.network) networkIds.add(String(tweet.id));
    }
  }
  const replied = input.includeReplied ? new Set<string>()
    : await repliedPostIds(deps.admin, scope, candidates.map((tweet) => String(tweet.id)));
  const fresh = candidates.filter((tweet) => !replied.has(String(tweet.id)));
  let scores: ReadonlyMap<string, number>;
  try {
    scores = await scorer.score(fresh.map((tweet) => ({ id: String(tweet.id), text: String(tweet.text) })));
  } catch (error) {
    if (error instanceof RelevanceUnavailableError) return { ok: false, status: 503, error: 'relevance_unavailable' };
    throw error;
  }
  const kept = fresh.filter((tweet) => (scores.get(String(tweet.id)) ?? -1) >= input.relevanceFloor);
  if (kept.length === 0) {
    if (capDenied) return { ok: false, status: 503, error: 'feeds_paused', reason: 'daily_credit_cap' };
    if (providerFailure) return { ok: false, status: 502, error: 'feeds_provider_failed', reason: providerFailure };
  }
  // Drop completed intervals while preserving the next live rotation position. Gaps before
  // nextOffset are completed coverage; explicit live interval ends preserve suffix splitting.
  let rotating: (typeof network.chunks)[number] | undefined;
  for (let step = 0; step < network.chunks.length; step += 1) {
    const chunk = network.chunks[(network.rotation + step) % network.chunks.length];
    if (chunk.state !== 'exhausted') { rotating = chunk; break; }
  }
  network.chunks = network.chunks.filter((chunk) => chunk.state !== 'exhausted');
  network.rotation = rotating === undefined ? 0 : network.chunks.indexOf(rotating);
  network.exhausted = networkEnd && network.chunks.length === 0;
  const hasMore = !network.exhausted || top.topic.state !== 'exhausted';
  const ranked = (tweets: TwitterApiRawTweet[]) =>
    rankFeedPosts('top', tweets.map((tweet) => toFeedPost(tweet, scores.get(String(tweet.id)) as number)));
  return {
    ok: true,
    response: {
      posts: [
        ...ranked(kept.filter((tweet) => networkIds.has(String(tweet.id)))),
        ...ranked(kept.filter((tweet) => !networkIds.has(String(tweet.id)))),
      ],
      hasMore,
      cursor: hasMore ? encodeDiscoverCursor({
        providerCursor: '', sinceTime, mode: 'top', keywordsHash: hash, top,
      }) : null,
      query: displayQuery(input.keywords),
      filters: { windowHours: FEEDS_WINDOW_HOURS, minLikes: FEEDS_MIN_LIKES, relevanceFloor: input.relevanceFloor },
    },
  };
}
