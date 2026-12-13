/**
 * The sole Replies discovery engine. Gateway admission, per-attempt accounting and retries
 * serve inbox/own-reply search, own-post timelines, reply pages and missing-ID hydration.
 * Frozen cursor windows, account run leases, per-wire scheduling and incremental page
 * admission remain owned here; cap pauses preserve the pending cursor and never fall back.
 */

import 'server-only';

import { createHash, randomUUID } from 'node:crypto';

import { logEvent, logWarn } from '@/lib/log';
import { createXGateway } from '@/lib/x-gateway';
import type { XGateway } from '@/lib/x-gateway';
import { X_OPERATIONS } from '@/lib/x-gateway/operations';
import { checkRepliesCaps, readXUsageEstimates } from '@/lib/x-gateway/ledger';
import type { XScope, GatewayPauseReason, XUsageEstimate } from '@/lib/x-gateway/ledger';
import type { XGatewayFailure } from '@/lib/x-gateway/reads';
import type { XQueryInput } from '@/lib/x-gateway/query';
import { normalizeTwitterApiTweets } from '@/lib/x-gateway/types';
import type { TwitterApiVendorDetail, TwitterApiPage, TwitterApiRawTweet } from '@/lib/x-gateway/types';
import {
  RECOVERY_OVERLAP_MS,
  SAFETY_MARGIN_MS,
  WINDOW_MS,
  classifyHttpStatus,
  classifyThrown,
  cursorRef,
  incomingTargetsOf,
  refineUnresolvedTargets,
  runScopedTrace,
  writeCoverageGaps,
  type EngineTrace,
  type RepliesAccountContext,
  type RepliesRunTrigger,
  type RepliesErrorClass,
} from './sync';
import * as store from './store';
import { ownParentBackfill, readOwnReplyParentRefs, type OwnParentBackfill, type OwnParentRedis } from './own-parents';
import { resolveRedis } from '@/lib/services/upstash';

// ─── provider rate + window constants (pilot-sourced, not official-X values) ────────────



export const PROVIDER_MIN_START_INTERVAL_MS = 500;



export const PROVIDER_MAX_INFLIGHT_ENV = 'REPLIES_PROVIDER_MAX_INFLIGHT';
export const PROVIDER_DEFAULT_MAX_INFLIGHT = 4;

/** The in-flight cap: a positive integer from the env, otherwise the default 4. */
export function providerMaxInflight(): number {
  const raw = process.env[PROVIDER_MAX_INFLIGHT_ENV]?.trim() ?? '';
  if (!/^\d+$/.test(raw)) return PROVIDER_DEFAULT_MAX_INFLIGHT;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : PROVIDER_DEFAULT_MAX_INFLIGHT;
}




export const PROVIDER_RATE_LIMIT_PAUSE_REASON = 'rate_limited';
export const PROVIDER_RATE_LIMIT_RESUME_MS = 60_000;



export const PROVIDER_AUTO_LEASE_MS = 330_000;

/**
 * Provider window upper bound: end frozen ~2min into the past (INTEGRATION.md proposal
 * "freeze end=now-120seconds"). The official END_TIME_MARGIN_MS (60s) is an official-X
 * wire-rejection margin and deliberately NOT shared.
 */
export const PROVIDER_END_MARGIN_MS = 120_000;
const HOUR_MS = 60 * 60 * 1000;



export const PROVIDER_MANUAL_MIN_INTERVAL_MS = 60_000;

 
export function manualCooldownEnd(lastManualAt: string | null, nowMs: number): string | null {
  if (lastManualAt === null) return null;
  const end = Date.parse(lastManualAt) + PROVIDER_MANUAL_MIN_INTERVAL_MS;
  return end > nowMs ? new Date(end).toISOString() : null;
}

/** Bound each hydration persistence unit by the gateway's maximum ID batch. */
const HYDRATION_BATCH = X_OPERATIONS.tweets_by_ids.batchSize!;
 
const HYDRATION_ISOLATION_SPLITS_PER_RUN = 8;

 
const HYDRATION_FAILURE_PAUSE_AFTER = 3;
 
const PROVIDER_RUN_HARD_CAP_MS = 60_000;

 

/**
 * How long ONE run may spend before it YIELDS. A full bootstrap serializes hundreds of
 * provider calls through the ONE 500 ms-minimum queue, so a single request held the request
 * open for the whole traversal (measured: 627 calls => 5+ minutes of queue wait inside ONE
 * POST). 9 s is comfortably inside a serverless request budget while leaving the walk's real
 * work - the cursor chain - unchanged; a bootstrap simply costs a few continuations.
 */
export const PROVIDER_RUN_SLICE_MS = 9_000;

/**
 * ...and how many PAGES one run may ingest, whichever bound it reaches first. Pages are the
 * bound that actually bites (the queue's interval, not the provider's, dominates): 10 pages
 * is ~10-20 provider calls per run.
 */
export const PROVIDER_RUN_SLICE_PAGES = 10;



export const PROVIDER_BOOTSTRAP_SLICE_PAGES = 1;



export const PROVIDER_SLICE_PAUSE_REASON = 'run_time_slice';

 

/**
 * `TwitterApiFailure.reason` is ALREADY a bounded vocabulary, so it maps straight across;
 * only the generic `http_error` needs the status to say anything useful. `message` never
 * reaches a log - the client promises it holds no key and no raw body, but it is still
 * free-form provider text, and a class plus the code is what a reader acts on.
 */
function classifyProviderFailure(failure: XGatewayFailure): RepliesErrorClass {
  if (failure.reason === 'http_error') return classifyHttpStatus(failure.httpStatus);
  switch (failure.reason) {
    case 'daily_credit_cap': case 'run_credit_cap': case 'ledger_unavailable': case 'suspended': return 'unknown';
    default: return failure.reason;
  }
}



function vendorFields(detail: TwitterApiVendorDetail): {
  vendorDetail: TwitterApiVendorDetail['kind'];
  vendorCode: string | null;
  vendorParameters: string[];
  vendorUnavailable: string | null;
  vendorUnrecognizedCodes: number;
  vendorUnrecognizedParameters: number;
} {
  return {
    vendorDetail: detail.kind,
    vendorCode: detail.code,
    vendorParameters: detail.parameters,
    vendorUnavailable: detail.unavailableReason,
     
    // signal to add a real code to TWITTERAPI_KNOWN_VENDOR_CODES - it is the only way an
    // operator learns that a diagnosis exists but is being withheld by design.
    vendorUnrecognizedCodes: detail.unrecognizedCodes,
    vendorUnrecognizedParameters: detail.unrecognizedParameters,
  };
}

// ─── wire boundary (injectable: every test runs on fakes, zero live calls) ──────────────

export interface ProviderSyncDeps {
  admin: store.AdminClient;
  now: () => Date;
  searchPage: XGateway['searchTweets'];
  repliesPage: XGateway['tweetReplies'];
  userTweetTimelinePage: XGateway['userTimeline'];
  tweetsByIds: XGateway['tweetsByIds'];
  /** Per-account minimum start interval override (tests set ~0; production leaves the default). */
  queueIntervalMs?: number;
   
  maxInflight?: number;
  

  runSliceMs?: number;
  runSlicePages?: number;
   
  bootstrapSlicePages?: number;
  /**
   * Own-reply parents are hydrated through the same gateway after the own-replies walk,
   * in their existing isolated deadline. Fixtures may omit this optional stage.
   */
  ownParentBackfill?: OwnParentBackfill;
}

export function defaultProviderSyncDeps(admin: store.AdminClient): ProviderSyncDeps {
  const gateway = createXGateway({
    admin,
    now: () => deps.now().getTime(),
    scheduleWire: (scope, request) => queueProviderCall(deps, scopeKey(scope), request),
  });
  const deps: ProviderSyncDeps = {
    admin,
    now: () => new Date(),
    searchPage: gateway.searchTweets,
    repliesPage: gateway.tweetReplies,
    userTweetTimelinePage: gateway.userTimeline,
    tweetsByIds: gateway.tweetsByIds,
    ownParentBackfill: ownParentBackfill(
      { admin, now: () => new Date(), redis: resolveRedis<OwnParentRedis>(), postsLookup: gateway.lookupPosts, usersLookup: gateway.lookupUsers },
      (scope, signal) => readOwnReplyParentRefs(admin, scope, signal),
    ),
  };
  return deps;
}

export interface ProviderSyncOutcome {
  

  status: 'completed' | 'paused' | 'failed' | 'running';
  postsStored: number;
  pagesDone: number;
  hydrationCalls: number;
  hydratedPosts: number;
   
  unresolvedContextIds: number;
   
  unresolvedContextReason: string | null;
  error: string | null;
  

  nextAllowedAt: string | null;
}

 

interface AccountQueueState {
  tail: Promise<unknown>;
  lastStartAt: number;
  pending: number;
}

/** Per-account serial lanes (spacing between starts of the SAME account). */
const accountQueues = new Map<string, AccountQueueState>();
/** The process-wide in-flight bound: open calls and the FIFO of calls waiting for a slot. */
const inflightSlots: { open: number; waiting: Array<() => void> } = { open: 0, waiting: [] };

function sleepMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function acquireInflightSlot(cap: number): Promise<void> {
  if (inflightSlots.open < cap) {
    inflightSlots.open += 1;
    return;
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  inflightSlots.waiting.push(resolve);
  await promise; // the releasing call handed its slot over: `open` is unchanged
}

function releaseInflightSlot(): void {
  const next = inflightSlots.waiting.shift();
  if (next) next();
  else inflightSlots.open -= 1;
}

/**
 * Issue ONE provider call for `accountKey`: after the previous call of the SAME account, at
 * least the start interval after its start, and only once a process-wide in-flight slot is
 * free. The slot is held for the call only - an account waiting out its own spacing never
 * blocks another account.
 */
function queueProviderCall<T>(deps: ProviderSyncDeps, accountKey: string, op: () => Promise<T>): Promise<T> {
  const intervalMs = deps.queueIntervalMs ?? PROVIDER_MIN_START_INTERVAL_MS;
  const cap = deps.maxInflight ?? providerMaxInflight();
  const nowMs = Date.now();
  // Idle lanes whose spacing has elapsed carry no state worth keeping.
  for (const [key, lane] of accountQueues) {
    if (lane.pending === 0 && nowMs - lane.lastStartAt >= intervalMs) accountQueues.delete(key);
  }
  const lane = accountQueues.get(accountKey) ?? { tail: Promise.resolve(), lastStartAt: 0, pending: 0 };
  accountQueues.set(accountKey, lane);
  lane.pending += 1;
  const run = lane.tail.then(async () => {
    const waitMs = lane.lastStartAt + intervalMs - Date.now();
    if (waitMs > 0) await sleepMs(waitMs);
    await acquireInflightSlot(cap);
    lane.lastStartAt = Date.now();
    try {
      return await op();
    } finally {
      releaseInflightSlot();
    }
  });
  // The lane tail never rejects: a failed call must not poison later calls.
  lane.tail = run.then(() => undefined, () => undefined).finally(() => {
    lane.pending -= 1;
  });
  return run;
}

/** What a provider call needs from its run: the account's queue lane, the slice clock, the gate. */
interface ProviderRunContext {
  scope: store.RepliesScope;
  stats: RunStats;
  gate: ProviderRunCapGate;
}

/** Remember the first gateway admission pause; subsequent walks issue no request. */
async function callProvider<R extends { ok: true } | XGatewayFailure>(
  run: ProviderRunContext,
  trace: EngineTrace,
  op: () => Promise<R>,
): Promise<R> {
  const result = await op();
  if (!result.ok && result.kind === 'pause' && run.gate.pauseReason === null
      && (result.reason === 'daily_credit_cap' || result.reason === 'run_credit_cap' || result.reason === 'ledger_unavailable')) {
    run.gate.pauseReason = result.reason;
    logEvent('replies', 'provider_cap_paused', { ...runScopedTrace(trace.runId, trace.trigger), reason: result.reason });
  }
  return result;
}

// ─── walk identity ──────────────────────────────────────────────────────────────────────

type ProviderWalkKind = 'inbox' | 'own_posts' | 'own_replies' | 'post_replies';

/**
 * Walk identity -> checkpoint key. Account-wide walks bind their frozen window bounds into
 * the hash (one row per walked window); per-root comment walks are bounds-free so
 * exhaustion sticks across runs. Lane: comment/inbox walks are 'incoming' (replies to own
 * posts are inbox material), both own-posts walks (conversation discovery AND the
 * own-replies reconciliation walk) are 'outgoing'.
 */
function providerCheckpointKey(
  kind: ProviderWalkKind,
  rootId: string,
  bounds?: { start: string; end: string },
): store.CheckpointKey {
  const queryHash = `provider:${createHash('sha256')
    .update([kind, rootId, bounds?.start ?? '', bounds?.end ?? ''].join('\n'))
    .digest('hex')
    .slice(0, 32)}`;
  return { lane: kind === 'own_posts' || kind === 'own_replies' ? 'outgoing' : 'incoming', queryHash };
}



function renderedBounds(row: store.CheckpointRow): { start: string; end: string } {
  return { start: new Date(row.window_start).toISOString(), end: new Date(row.window_end).toISOString() };
}

function scopeOf(account: RepliesAccountContext): store.RepliesScope {
  return { workspaceId: account.workspaceId, userId: account.userId, xAccountId: account.xAccountId };
}

/** The per-account key: provider queue lane, in-process coalescing and run diagnostics. */
function scopeKey(scope: Pick<XScope, 'workspaceId' | 'userId' | 'xAccountId'>): string {
  return [scope.workspaceId, scope.userId, scope.xAccountId].join('\n');
}

/** The pinned inbox query with the handle and unix-seconds window substituted (frozen). */
export function buildProviderInboxQuery(username: string, window: { startMs: number; endMs: number }): XQueryInput {
  return { anyOf: [[{ to: username }, { mention: username }]], excludeFrom: username,
    excludeRetweets: true, since: Math.floor(window.startMs / 1000), until: Math.floor(window.endMs / 1000) };
}



export function buildProviderOwnRepliesQuery(username: string, window: { startMs: number; endMs: number }): XQueryInput {
  return { from: username, repliesOnly: true, since: Math.floor(window.startMs / 1000), until: Math.floor(window.endMs / 1000) };
}

interface WalkWindow {
  startMs: number;
  endMs: number;
}

/**
 * A fully-resolved walk: its window is FROZEN at build time (from the resumed checkpoint
 * row or the fresh/delta computation) and the key is derived from that exact resolution -
 * query bounds, checkpoint bounds and identity can never drift apart.
 */
interface WalkPlan {
  kind: ProviderWalkKind;
  /** '' for account-wide walks; the own post id for comment-page walks. */
  rootId: string;
  window: WalkWindow;
  key: store.CheckpointKey;
  /** ONE frozen fetch closure: the same query/bounds serve every cursor continuation. */
  fetchPage: (cursor: string | null) => Promise<TwitterApiPage | XGatewayFailure>;
}

// ─── per-run accumulator ─────────────────────────────────────────────────────────────────

interface RunStats {
  postsStored: number;
  pagesDone: number;
  hydrationCalls: number;
  hydratedPosts: number;
  

  startedAtMs: number;
  

  slicePages: number;
   
  unresolvedContextIds: Set<string>;
  /** First named reason an id stayed unresolved; never a guess about spam or deletion. */
  unresolvedContextReason: string | null;
   
  admittedIds: string[];
   
  outgoingRecertify: boolean;
}



interface HydrationCache {
  requested: Set<string>;
  walked: Set<string>;
   
  isolationSplits: number;
   
  hydrationFailures: number;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

function maxNumericId(ids: readonly string[]): string | null {
  let max: bigint | null = null;
  let maxStr: string | null = null;
  for (const id of ids) {
    if (!/^\d+$/.test(id)) continue;
    const value = BigInt(id);
    if (max === null || value > max) {
      max = value;
      maxStr = id;
    }
  }
  return maxStr;
}

 



function runSliceExpired(deps: ProviderSyncDeps, stats: RunStats): boolean {
  return stats.pagesDone >= stats.slicePages || runSliceTimeSpent(deps, stats);
}

 
function runSliceTimeSpent(deps: ProviderSyncDeps, stats: RunStats): boolean {
  return deps.now().getTime() - stats.startedAtMs >= (deps.runSliceMs ?? PROVIDER_RUN_SLICE_MS);
}

/** Gateway reservations make the spend decision; this run only remembers a pause. */
interface ProviderRunCapGate {
  pauseReason: GatewayPauseReason | null;
  check: () => Promise<GatewayPauseReason | null>;
}


// ─── hydration: the missing ancestor chain + quoted posts, deduped, cached ──────────────



export const CONTEXT_ANCESTOR_DEPTH_CAP = 20;



type HydrationResult = 'done' | 'failing' | 'rate_limited' | 'dead' | 'paused' | 'slice';

/** The references hydration follows; stored rows and freshly normalized posts both fit. */
interface ContextRefs {
  conversationId: string | null;
  immediateParentId: string | null;
  /** The immediate parent's AUTHOR as the child declares it - the placeholder's only known author. */
  inReplyToUserId: string | null;
  referencedPosts: ReadonlyArray<{ type: string; id: string }> | null;
}

function contextRefsOfRow(row: store.PostRow): ContextRefs {
  return {
    conversationId: row.conversation_id ?? null,
    immediateParentId: row.immediate_parent_id ?? null,
    inReplyToUserId: row.in_reply_to_user_id ?? null,
    referencedPosts: row.referenced_posts ?? null,
  };
}

/**
 * One wanted context id and its ROLES, tracked independently (review F3): `thread` = an
 * ancestor/root whose references are followed; `quote` = a quoted leaf. One post can be both.
 */
interface ContextWant {
  thread: boolean;
  quote: boolean;
   
  placeholder: store.UnavailablePlaceholder;
}

/**
 * One page's hydration frontier. `wants` at `depth` d holds the ancestors at level d + 1 and
 * the quotes of the level-d posts (level 0 = the page posts themselves).
 */
interface ContextFrontier {
  depth: number;
  wants: Map<string, ContextWant>;
}

function wantContext(frontier: ContextFrontier, id: string, role: 'thread' | 'quote', authorId: string | null, conversationId: string | null): void {
  const prev = frontier.wants.get(id);
  frontier.wants.set(id, {
    thread: role === 'thread' || (prev?.thread ?? false),
    quote: role === 'quote' || (prev?.quote ?? false),
    placeholder: {
      xPostId: id,
      authorId: prev?.placeholder.authorId ?? authorId,
      conversationId: prev?.placeholder.conversationId ?? conversationId,
    },
  });
}

function enqueueContext(frontier: ContextFrontier, refs: ContextRefs): void {
  if (refs.immediateParentId) wantContext(frontier, refs.immediateParentId, 'thread', refs.inReplyToUserId, refs.conversationId);
  if (refs.conversationId) wantContext(frontier, refs.conversationId, 'thread', null, refs.conversationId);
  for (const reference of refs.referencedPosts ?? []) {
    if (reference?.type === 'quoted' && typeof reference.id === 'string' && reference.id.length > 0) {
      wantContext(frontier, reference.id, 'quote', null, null);
    }
  }
}

/** The page posts' own parents, roots and quotes: the frontier of round 0. */
function pageContextFrontier(posts: ReadonlyArray<ContextRefs & { xPostId: string }>, cache: HydrationCache): ContextFrontier {
  const frontier: ContextFrontier = { depth: 0, wants: new Map() };
  for (const post of posts) {
    cache.walked.add(post.xPostId);
    enqueueContext(frontier, post);
  }
  return frontier;
}



async function hydrateContextRounds(
  deps: ProviderSyncDeps,
  scope: store.RepliesScope,
  stats: RunStats,
  cache: HydrationCache,
  usage: XScope,
  gate: ProviderRunCapGate,
  

  trace: EngineTrace,
  frontier: ContextFrontier,
  bound: 'first_round' | 'slice_budget',
): Promise<HydrationResult> {
  let batchesIssued = 0;
  while (frontier.wants.size > 0) {
    if (bound === 'first_round' && frontier.depth > 0) return 'done';
    const round = frontier.wants;
    const atCap = frontier.depth >= CONTEXT_ANCESTOR_DEPTH_CAP;
    frontier.wants = new Map();
    frontier.depth += 1;
    // A thread post already walked this run is done. A quote leaf already requested is done;
    // an id fetched as a quote that later proves to be an ANCESTOR is still walked from its
    // stored row, never re-requested (review F2).
    const candidates = [...round]
      .filter(([id, want]) => !cache.walked.has(id) && (want.thread || !cache.requested.has(id)))
      .map(([id]) => id);
    if (candidates.length === 0) continue;

    // Present objects never cost a request: the stored-row read is the first cache layer. A
    // stored placeholder is present too, which is what keeps an unavailable id from being
    // re-probed.
    const known = await store.selectPostRows(deps.admin, scope, candidates);
    if (!atCap) {
      for (const [id, row] of known) {
        if (round.get(id)?.thread !== true) continue;
        cache.walked.add(id);
        enqueueContext(frontier, contextRefsOfRow(row));
      }
    }
    let missing = candidates.filter((id) => !known.has(id) && !cache.requested.has(id));
    if (atCap) {
       
      // an ancestor beyond the cap is reported as unresolved context and stays un-requested -
      // never silently dropped; an id that is ALSO quoted by the last included level is
      // still fetched as a quote leaf (its own parent is not walked).
      const beyond = missing.filter((id) => round.get(id)?.quote !== true);
      for (const id of beyond) stats.unresolvedContextIds.add(id);
      if (beyond.length > 0) stats.unresolvedContextReason ??= 'ancestor depth cap';
      missing = missing.filter((id) => round.get(id)?.quote === true);
    }

     
    // split always completes inside the run it started in (no replay of the same split forever).
    const fresh = chunk(missing, HYDRATION_BATCH);
    const halves: string[][] = [];
    while (halves.length > 0 || fresh.length > 0) {
      const fromSplit = halves.length > 0;
      const batch = (fromSplit ? halves.shift() : fresh.shift())!;
       
      // every fresh batch after the FIRST. The first deeper batch of a page always runs (the one
      // approved one-batch overrun), so every replay of the page makes progress and a chain
      // completes in at most CONTEXT_ANCESTOR_DEPTH_CAP replays.
      if (bound === 'slice_budget' && !fromSplit && batchesIssued > 0 && runSliceTimeSpent(deps, stats)) return 'slice';
       
      if (cache.hydrationFailures >= HYDRATION_FAILURE_PAUSE_AFTER) return 'failing';
       
      // on pause the batch's ids stay un-requested so a resumed run re-hydrates them.
      const pauseReason = await gate.check();
      if (pauseReason !== null) return 'paused';
      for (const id of batch) cache.requested.add(id);
      stats.hydrationCalls += 1;
      batchesIssued += 1;
      trace.attempt += 1;
      const result = await callProvider({ scope, stats, gate }, trace, () => deps.tweetsByIds({ ids: batch, scope: usage }));
      if (!result.ok) {
         
        // never issued, so the batch stays un-requested exactly like a batch the cap refused.
        if (gate.pauseReason !== null) {
          for (const id of batch) cache.requested.delete(id);
          return 'paused';
        }
        const failure = {
          ids: batch.length,
          firstId: batch[0],
          lastId: batch[batch.length - 1],
          status: result.httpStatus,
          errorClass: classifyProviderFailure(result),
          ...vendorFields(result.vendorDetail),
        };
        if (result.httpStatus === 429) {
          // A standing vendor rate limit is the neutral pause: splitting would only add calls.
          for (const id of batch) stats.unresolvedContextIds.add(id);
          stats.unresolvedContextReason ??= 'hydration rate limited';
          logWarn('replies', 'provider_hydration_failed', { ...trace, ...failure, retriable: true, action: 'rate_limited' });
          return 'rate_limited';
        }
        if (result.kind === 'pause') {
          // A gateway admission pause is not a verdict on these ids; the run reports it as before.
          for (const id of batch) stats.unresolvedContextIds.add(id);
          stats.unresolvedContextReason ??= result.message.slice(0, 200);
          logWarn('replies', 'provider_hydration_failed', { ...trace, ...failure, retriable: result.retriable, action: 'dead' });
          return 'dead';
        }
        if (result.retriable) {
           
          // as unresolved and the walk advances to the next page; HYDRATION_FAILURE_PAUSE_AFTER in a row pause it.
          logWarn('replies', 'provider_hydration_failed', { ...trace, ...failure, retriable: true, action: 'skipped' });
          for (const id of batch) stats.unresolvedContextIds.add(id);
          stats.unresolvedContextReason ??= result.message.slice(0, 200);
          cache.hydrationFailures += 1;
          if (cache.hydrationFailures >= HYDRATION_FAILURE_PAUSE_AFTER) return 'failing';
          continue;
        }
         
         
        const canSplit = batch.length > 1 && cache.isolationSplits < HYDRATION_ISOLATION_SPLITS_PER_RUN;
        logWarn('replies', 'provider_hydration_failed', { ...trace, ...failure, retriable: false, action: canSplit ? 'split' : 'unresolved' });
        if (canSplit) {
          cache.isolationSplits += 1;
          const half = Math.ceil(batch.length / 2);
          halves.unshift(batch.slice(0, half), batch.slice(half));
          continue;
        }
        for (const id of batch) stats.unresolvedContextIds.add(id);
        stats.unresolvedContextReason ??= result.message.slice(0, 200);
        continue;
      }
      cache.hydrationFailures = 0;
      const normalized = normalizeTwitterApiTweets(result.tweets);
      stats.hydratedPosts += await store.upsertRepliesPosts(deps.admin, scope, normalized.posts);
      await store.upsertRepliesAuthors(deps.admin, scope, normalized.authors);
      if (!atCap) {
        for (const post of normalized.posts) {
          if (round.get(post.xPostId)?.thread !== true) continue;
          cache.walked.add(post.xPostId);
          enqueueContext(frontier, post);
        }
      }
       
      // (deleted, protected, withheld - the provider does not say which) is persisted as an
      // `unavailable` placeholder: the thread shows an honest gap, and the stored row is what
      // stops the next run from asking again.
      const returned = new Set(result.tweets.map((tweet) => String(tweet.id)));
      await store.insertUnavailablePlaceholders(
        deps.admin,
        scope,
        batch.filter((id) => !returned.has(id)).map((id) => round.get(id)!.placeholder),
      );
    }
  }
  return 'done';
}

 

interface WalkResult {
  /**
   * The coverage lane this walk CERTIFIES, or null when it certifies none. Only the walk
   * that ENUMERATES a lane's material decides that lane's persisted coverage - both its
   * range and whether it finished: `inbox` (the `(to:HANDLE)` search) certifies incoming,
   * `own_replies` (the `from:HANDLE filter:replies` search the evidence pass pairs
   * against) certifies outgoing. `own_posts` reads the timeline with
   * `includeReplies=false` and carries NO replies, and `post_replies` is one
   * conversation's pages; neither certifies a lane, so neither widens a coverage range
   * nor decides a completeness claim. Their outcome still decides the RUN status, which
   * gates `complete` and `last_successful_sync_at` on its own.
   */
  certifiedLane: store.RepliesLane | null;
  paused: boolean;
  failed: boolean;
  error: string | null;
  /** Own posts discovered by the own_posts walk, for per-root comment walks. */
  discoveredOwnPostIds: string[];
  

  committed: WalkWindow | null;
}



function pinnedIds(tweets: readonly TwitterApiRawTweet[]): Set<string> {
  const ids = new Set<string>();
  for (const tweet of tweets) {
    if (tweet.isPinned === true && typeof tweet.id === 'string') ids.add(tweet.id);
    const pinned = tweet.author?.pinnedTweetIds;
    if (Array.isArray(pinned)) {
      for (const id of pinned) if (typeof id === 'string') ids.add(id);
    }
  }
  return ids;
}

/**
 * Run ONE walk with cursor continuation. Order per page: INGEST -> HYDRATE -> checkpoint
 * (pending cursor) -> next page. Coverage (committed_until + 'exhausted') advances ONLY on
 * a completed traversal, after the last pending checkpoint write; a retriable failure
 * persists the pending cursor and pauses BEFORE any coverage advance.
 */
async function runProviderWalk(
  deps: ProviderSyncDeps,
  account: RepliesAccountContext,
  runId: string,
  trigger: RepliesRunTrigger,
  stats: RunStats,
  cache: HydrationCache,
  usage: XScope,
  gate: ProviderRunCapGate,
  plan: WalkPlan,
): Promise<WalkResult> {
  const scope = scopeOf(account);
  const saved = await store.readCheckpoint(deps.admin, scope, plan.key);
  const saveWindow = { start: new Date(plan.window.startMs).toISOString(), end: new Date(plan.window.endMs).toISOString() };
   
  const certifiedLane: store.RepliesLane | null = plan.kind === 'inbox'
    ? 'incoming'
    : plan.kind === 'own_replies' ? 'outgoing' : null;

  // A terminal exhausted walk is NEVER re-fetched: per-root identity is bounds-free, so
  // this sticks across runs (a delta refresh never re-fetches a finished conversation's
  // pages); account-wide identity binds the window, so a NEW delta window is a new walk.
  if (saved?.status === 'exhausted') {
    return { certifiedLane, paused: false, failed: false, error: null, committed: null, discoveredOwnPostIds: [] };
  }
  // Any unfinished row RESUMES: a paused/active row with a pending token continues from
  // that cursor; a PAUSED row whose token is exhausted (null - e.g. a retriable failure on
  // the last page) restarts its FROZEN window from the first page, and the posts upsert
  // dedups the re-ingested pages. It is never a dead end and never silently "complete".
  // 'failed' walks re-walk fresh on a later run (bounded by run frequency, no in-run
  // retry storm).
  const resuming = saved?.status === 'active' || saved?.status === 'paused';
  let cursor: string | null = resuming ? saved.pending_token : null;
  const discoveredOwnPostIds: string[] = [];
  const seenIds = new Set<string>();
   
  let oldestReadMs: number | null = null;

  

  const trace: EngineTrace = {
    trigger,
    runId,
    lane: plan.key.lane,
    kind: plan.kind,
    walkRef: plan.key.queryHash,
    windowFrom: saveWindow.start,
    windowTo: saveWindow.end,
    page: 0,
    attempt: 0,
  };
  logEvent('replies', 'provider_walk_start', {
    ...trace,
    resumed: resuming,
    cursorRef: cursorRef(cursor),
    checkpointStatus: saved?.status ?? 'none',
  });
  

  const fileUnreadWindow = async (reason: UnreadWindowReason): Promise<void> => {
    const recertify = await recordUnreadWindow(deps, scope, trace, certifiedLane, plan.window, oldestReadMs, reason);
    if (recertify && certifiedLane === 'outgoing') stats.outgoingRecertify = true;
  };
  

  const pauseForCap = async (pauseReason: GatewayPauseReason | null, pendingToken: string | null, extra: Record<string, unknown>): Promise<WalkResult> => {
    await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
      root_id: plan.rootId,
      pending_token: pendingToken,
      pending_max_id: null,
      status: 'paused',
      pause_reason: pauseReason,
    });
    logEvent('replies', 'provider_walk_paused', { ...trace, ...extra, cause: 'cap', pauseReason, checkpoint: 'paused' });
    await fileUnreadWindow('budget');
    return { certifiedLane, paused: true, failed: false, error: pauseReason, committed: null, discoveredOwnPostIds };
  };

  while (true) {
     
    // pending cursor exactly as it stands (the unfetched page), advances nothing, records
    // the typed reason on the checkpoint and stops the walk (and, via the gate, the run).
    const pauseReason = await gate.check();
    if (pauseReason !== null) {
      // The page and the attempt the cap REFUSED: neither was ever issued.
      return pauseForCap(pauseReason, cursor, { page: trace.page + 1, attempt: trace.attempt + 1, cursorRef: cursorRef(cursor) });
    }
     
    // the next page's cursor: the failing page's rows stay, and the walk has advanced past it. A window that ends on
    // that page commits through the ordinary termination below.
    if (cache.hydrationFailures >= HYDRATION_FAILURE_PAUSE_AFTER) {
      await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
        root_id: plan.rootId,
        pending_token: cursor,
        pending_max_id: null,
        status: 'paused',
        pause_reason: null,
      });
      logEvent('replies', 'provider_walk_paused', { ...trace, cause: 'hydration_failing', cursorRef: cursorRef(cursor), checkpoint: 'paused' });
      await fileUnreadWindow('error');
      return { certifiedLane, paused: true, failed: false, error: 'hydration failing', committed: null, discoveredOwnPostIds };
    }
     
    // reason - the page that would cross it is never fetched. The checkpoint keeps the
    // pending cursor and advances nothing (the cap-pause shape above), but the REASON is the
    // distinct neutral one: `recordGateOutcome` leaves the slice yield uncounted as a failure,
    // and the run reports `nextAllowedAt = now` so the client continues at once. A walk that
    // never got its turn this run is deferred, not skipped: its own paused row resumes it.
    if (runSliceExpired(deps, stats)) {
      await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
        root_id: plan.rootId,
        pending_token: cursor,
        pending_max_id: null,
        status: 'paused',
        pause_reason: PROVIDER_SLICE_PAUSE_REASON,
      });
      logEvent('replies', 'provider_walk_paused', {
        // The page and the attempt the slice REFUSED: neither was ever issued.
        ...trace,
        page: trace.page + 1,
        attempt: trace.attempt + 1,
        cause: 'slice',
        pauseReason: PROVIDER_SLICE_PAUSE_REASON,
        pagesThisRun: stats.pagesDone,
        cursorRef: cursorRef(cursor),
        checkpoint: 'paused',
      });
      // The unread remainder is filed exactly as any other non-committing stop files it:
       
       
      await fileUnreadWindow(PROVIDER_SLICE_PAUSE_REASON);
      return { certifiedLane, paused: true, failed: false, error: PROVIDER_SLICE_PAUSE_REASON, committed: null, discoveredOwnPostIds };
    }
    trace.page += 1;
    trace.attempt += 1;
    // The attempt that FETCHES this page. `trace.attempt` keeps advancing afterwards -
    // hydration batches are wire calls of the same walk - so the page line must name the
    // ordinal it was actually issued under, not the walk's position once the page is done.
    const fetchAttempt = trace.attempt;
    const requestCursorRef = cursorRef(cursor);
    const page = await callProvider({ scope, stats, gate }, trace, () => plan.fetchPage(cursor));
    if (!page.ok) {
       
      // unfetched, so this is the cap pause, not a wire pause.
      if (gate.pauseReason !== null) {
        return pauseForCap(gate.pauseReason, cursor, { cursorRef: requestCursorRef });
      }
      if (page.retriable) {
        // Transient rate limit / 5xx / network that outlived the bounded retries: checkpoint
        // the UNFETCHED cursor, pause, advance nothing. The next run resumes exactly here
         
        // hint, nothing persisted or enforced); a 5xx/network pause clears the reason, never a stale one. Neither
         
        const rateLimited = page.httpStatus === 429;
        await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
          root_id: plan.rootId,
          pending_token: cursor,
          pending_max_id: null,
          status: 'paused',
          pause_reason: rateLimited ? PROVIDER_RATE_LIMIT_PAUSE_REASON : null,
        });
         
        // WalkResult still carries it, because the run outcome is not a log. What it carries
        // is the client's bounded `message` - never a rejected parameter name, which is
        // captured nowhere on either engine (see the hydration note above); what the vendor DID name arrives separately as the typed, already-reduced vendorDetail.
        logEvent('replies', 'provider_walk_paused', {
          ...trace,
          cause: rateLimited ? 'rate_limited' : 'wire_retriable',
          status: page.httpStatus,
          errorClass: classifyProviderFailure(page),
          ...vendorFields(page.vendorDetail),
          cursorRef: requestCursorRef,
          checkpoint: 'paused',
        });
        await fileUnreadWindow('error');
        return {
          certifiedLane,
          paused: true,
          failed: false,
          error: rateLimited ? PROVIDER_RATE_LIMIT_PAUSE_REASON : page.message,
          committed: null,
          discoveredOwnPostIds,
        };
      }
      // Definite rejection (4xx / provider error envelope / invalid envelope): no resume
      // value - mark failed; the next run may re-walk fresh.
      await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
        root_id: plan.rootId,
        pending_token: null,
        pending_max_id: null,
        status: 'failed',
        pause_reason: null,
      });
      logWarn('replies', 'provider_walk_failed', {
        ...trace,
        cause: 'wire_rejected',
        status: page.httpStatus,
        errorClass: classifyProviderFailure(page),
        ...vendorFields(page.vendorDetail),
        cursorRef: requestCursorRef,
        checkpoint: 'failed',
      });
      await fileUnreadWindow('error');
      return { certifiedLane, paused: false, failed: true, error: page.message, committed: null, discoveredOwnPostIds };
    }

    const normalized = normalizeTwitterApiTweets(page.tweets);
    const storedNow = await store.upsertRepliesPosts(deps.admin, scope, normalized.posts);
    stats.postsStored += storedNow;
    await store.upsertRepliesAuthors(deps.admin, scope, normalized.authors);
     
    // PAGE - the same classifier, the same writer, so a target's lane and root group cannot
    // differ between engines. Without it the provider engine ingested posts and admitted
    // nothing, and a fresh account showed an empty feed however many calls it spent (Preview:
    // 235 posts, 0 targets). The page's own posts are the input; the classifier drops our own
    // posts and foreign-to-foreign branches. Admission lands BEFORE hydration and BEFORE the
     
    // fixtures that seed their own targets stay valid: the upsert is insert-ignore/refine-only).
    const admitted = plan.kind === 'inbox' ? incomingTargetsOf(normalized.posts, account) : [];
    if (plan.kind === 'inbox') {
      await store.upsertInboxTargets(deps.admin, scope, admitted);
      for (const target of admitted) stats.admittedIds.push(target.xPostId);
    }
     
    // page's OWN results count - ID hydration resolves already-known ids and walks nothing.
    for (const post of normalized.posts) {
      const atMs = post.createdAt === null ? Number.NaN : Date.parse(post.createdAt);
      if (Number.isFinite(atMs) && (oldestReadMs === null || atMs < oldestReadMs)) oldestReadMs = atMs;
    }
    if (plan.kind === 'own_posts') {
      for (const post of normalized.posts) {
        if (!seenIds.has(post.xPostId)) {
          seenIds.add(post.xPostId);
          discoveredOwnPostIds.push(post.xPostId);
        }
      }
    }

     
    // page unit, so the page's targets resolve right after it; the deeper ancestor rounds
    // come only once those targets are visible and the checkpoint names this page.
    const frontier = pageContextFrontier(normalized.posts, cache);
    let hydration = await hydrateContextRounds(deps, scope, stats, cache, usage, gate, trace, frontier, 'first_round');
    stats.pagesDone += 1;
     
    // hydration outcome - every root it stored (and every root already stored) is known, and
    // the feed reads only `mine`/`other`. Before this the page's replies sat `unresolved`
    // until the end-of-run refine (measured: rows in the DB at +47 s, first card ~+75 s). It
    // is the ONE refinement (`refineUnresolvedTargets`)
    // scoped to the page's ids; DB-only, no provider call, and refine-only - a resolved target
    // never regresses, a root still missing stays `unresolved` for the end-of-run refine.
    // It lands BEFORE the checkpoint write below and therefore before the next provider call.
    const pageUnresolved = admitted.filter((target) => target.lane === 'unresolved').map((target) => target.xPostId);
    await refineUnresolvedTargets({ admin: deps.admin }, account, { postIds: pageUnresolved });
    if (hydration === 'done' && frontier.wants.size > 0) {
       
      // slice nor a crash inside the deeper rounds advances past it - the replay costs one
      // search and every id already stored is free. Written only when a deeper round exists.
      await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
        root_id: plan.rootId,
        pending_token: cursor,
        pending_max_id: null,
        status: 'active',
        pause_reason: null,
      });
      hydration = await hydrateContextRounds(deps, scope, stats, cache, usage, gate, trace, frontier, 'slice_budget');
    }
    if (hydration === 'rate_limited') {
      // The page is ingested; the walk pauses BEFORE reading the next page, checkpointing
      // the cursor that continues it. Coverage never advanced. A standing 429 is the neutral
       
      await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
        root_id: plan.rootId,
        pending_token: page.nextCursor,
        pending_max_id: null,
        status: 'paused',
        pause_reason: PROVIDER_RATE_LIMIT_PAUSE_REASON,
      });
      logEvent('replies', 'provider_walk_paused', {
        ...trace,
        cause: 'hydration_rate_limited',
        cursorRef: requestCursorRef,
        nextCursorRef: cursorRef(page.nextCursor),
        checkpoint: 'paused',
      });
      await fileUnreadWindow('error');
      return {
        certifiedLane,
        paused: true,
        failed: false,
        error: PROVIDER_RATE_LIMIT_PAUSE_REASON,
        committed: null,
        discoveredOwnPostIds,
      };
    }
    if (hydration === 'paused') {
       
      // coverage never advanced, and the typed cap reason lands on the checkpoint
       
      // page's, so the resumed walk replays it and learns the ids the pause left unrequested.
      return pauseForCap(gate.pauseReason, cursor, {
        cursorRef: requestCursorRef,
        nextCursorRef: cursorRef(page.nextCursor),
      });
    }
    if (hydration === 'slice') {
       
      // with the SOURCE page as the pending cursor: the page's rows stay visible, and the next
      // slice replays it (one search), walks the stored chain for free with depth counted from
      // the page posts, and continues where these rounds stopped.
      await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
        root_id: plan.rootId,
        pending_token: cursor,
        pending_max_id: null,
        status: 'paused',
        pause_reason: PROVIDER_SLICE_PAUSE_REASON,
      });
      logEvent('replies', 'provider_walk_paused', {
        ...trace,
        cause: 'slice_hydration',
        pauseReason: PROVIDER_SLICE_PAUSE_REASON,
        pagesThisRun: stats.pagesDone,
        cursorRef: requestCursorRef,
        checkpoint: 'paused',
      });
      await fileUnreadWindow(PROVIDER_SLICE_PAUSE_REASON);
      return { certifiedLane, paused: true, failed: false, error: PROVIDER_SLICE_PAUSE_REASON, committed: null, discoveredOwnPostIds };
    }

    // Termination: envelope end, empty rows, or missing cursor; a page fully older than
    // the window start ends a bounded walk (client-side window bound); a repeated cursor
     
    // own-posts timeline is newest-first, so its walk ends on the FIRST page that reaches
    // any non-pinned post older than the window start (a pinned post sits out of order).
    const nextCursor = page.nextCursor;
    const repeatedCursor = nextCursor !== null && nextCursor === cursor;
    const olderThanWindow = (post: { createdAt: string | null }) =>
      post.createdAt !== null && Date.parse(post.createdAt) < plan.window.startMs;
    let pastWindow: boolean;
    if (plan.kind === 'own_posts') {
      const pinned = pinnedIds(page.tweets);
      pastWindow = normalized.posts.some((post) => !pinned.has(post.xPostId) && olderThanWindow(post));
    } else {
      pastWindow = normalized.posts.length > 0 && normalized.posts.every(olderThanWindow);
    }
    if (!page.hasMore || page.tweets.length === 0 || nextCursor === null || pastWindow) {
      // COMMIT: the bounded interval is fully read - only now does coverage advance, and
      // the checkpoint write that advances it also clears the pending cursor (and any
      // stale pause reason - a committed walk is not paused).
      await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
        root_id: plan.rootId,
        pending_token: null,
        pending_max_id: null,
        committed_until: saveWindow.end,
        committed_since_id: null,
        status: 'exhausted',
        pause_reason: null,
      });
      logEvent('replies', 'provider_walk_committed', {
        ...trace,
        attempt: fetchAttempt,
        walkAttempts: trace.attempt,
        cursorRef: requestCursorRef,
        // The LAST page's ingest. Without these a single-page walk - the common case for a
        // delta refresh - would report no page line at all, and what it actually read would
        // be invisible: `provider_page` only fires for a page that CONTINUES.
        tweets: page.tweets.length,
        stored: storedNow,
        certifiedLane,
        committedFrom: saveWindow.start,
        committedTo: saveWindow.end,
        // Why the walk ENDED here - the four terminations are not interchangeable when a
        // completeness defect is being diagnosed.
        cause: !page.hasMore ? 'envelope_end'
          : page.tweets.length === 0 ? 'empty_page'
            : nextCursor === null ? 'no_cursor' : 'page_older_than_window',
        checkpoint: 'exhausted',
      });
      return {
        certifiedLane,
        paused: false,
        failed: false,
        error: null,
        committed: certifiedLane === null ? null : plan.window,
        discoveredOwnPostIds,
      };
    }
    if (repeatedCursor) {
      await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
        root_id: plan.rootId,
        pending_token: null,
        pending_max_id: null,
        status: 'paused',
        pause_reason: null,
      });
      logWarn('replies', 'provider_walk_failed', {
        ...trace,
        cause: 'repeated_cursor',
        cursorRef: requestCursorRef,
        checkpoint: 'paused',
      });
      await recordUnreadWindow(deps, scope, trace, certifiedLane, plan.window, oldestReadMs, 'error');
      return { certifiedLane, paused: false, failed: true, error: 'provider repeated the same cursor', committed: null, discoveredOwnPostIds };
    }

    // Checkpoint BEFORE advancing: the pending cursor is durable before the next page (and
    // before any later committed write can claim this segment read).
    await store.saveCheckpoint(deps.admin, scope, plan.key, saveWindow, {
      root_id: plan.rootId,
      pending_token: nextCursor,
      pending_max_id: maxNumericId(normalized.posts.map((post) => post.xPostId)),
      status: 'active',
      pause_reason: null,
    });
    logEvent('replies', 'provider_page', {
      ...trace,
      attempt: fetchAttempt,
      // The walk's call ordinal AFTER this page settled: the difference from `attempt` is
      // exactly the hydration batches this page triggered.
      walkAttempts: trace.attempt,
      cursorRef: requestCursorRef,
      nextCursorRef: cursorRef(nextCursor),
      tweets: page.tweets.length,
      stored: storedNow,
      hasMore: page.hasMore,
      checkpoint: 'active',
    });
    cursor = nextCursor;
  }
}

// ─── walk plan construction ─────────────────────────────────────────────────────────────

function buildWalkPlan(
  deps: ProviderSyncDeps,
  account: RepliesAccountContext,
  kind: ProviderWalkKind,
  rootId: string,
  window: WalkWindow,
  usage: XScope,
): WalkPlan {
  const saveWindow = { start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString() };
  // Account-wide identity binds the frozen bounds; per-root identity is bounds-free.
  const key = kind === 'post_replies'
    ? providerCheckpointKey(kind, rootId)
    : providerCheckpointKey(kind, rootId, saveWindow);
  if (kind === 'inbox') {
    // The query is built ONCE from the frozen window and serves every cursor continuation.
    const query = buildProviderInboxQuery(account.username, window);
    return {
      kind,
      rootId,
      window,
      key,
      fetchPage: (cursor) => deps.searchPage({ query, cursor: cursor ?? undefined, scope: usage }),
    };
  }
  if (kind === 'own_replies') {
    const query = buildProviderOwnRepliesQuery(account.username, window);
    return {
      kind,
      rootId,
      window,
      key,
      fetchPage: (cursor) => deps.searchPage({ query, cursor: cursor ?? undefined, scope: usage }),
    };
  }
  if (kind === 'own_posts') {
    return {
      kind,
      rootId,
      window,
      key,
      // No time parameter exists on this endpoint: the window is the client-side stop rule
      // inside runProviderWalk (the first page reaching a non-pinned post older than the
       
      fetchPage: (cursor) => deps.userTweetTimelinePage({ userId: account.xAccountId, cursor: cursor ?? undefined, scope: usage }),
    };
  }
  return {
    kind,
    rootId,
    window,
    key,
    fetchPage: (cursor) => deps.repliesPage({ tweetId: rootId, cursor: cursor ?? undefined, scope: usage }),
  };
}

/**
 * Account-wide OUTGOING rows exist for TWO independent walk kinds (own_posts conversation
 * discovery, own_replies outgoing reconciliation); the kind is not derivable from
 * (lane, root_id) alone, so the frozen hash identity decides. A row matching neither is
 * stale - never resumed.
 */
function accountWideOutgoingKind(row: store.CheckpointRow): ProviderWalkKind | null {
  const bounds = renderedBounds(row);
  if (providerCheckpointKey('own_posts', row.root_id, bounds).queryHash === row.query_hash) return 'own_posts';
  if (providerCheckpointKey('own_replies', row.root_id, bounds).queryHash === row.query_hash) return 'own_replies';
  return null;
}



function accountWideCertifiedLane(row: store.CheckpointRow): store.RepliesLane | null {
  if (row.root_id !== '') return null;
  if (row.lane === 'incoming') {
    const bounds = renderedBounds(row);
    return providerCheckpointKey('inbox', row.root_id, bounds).queryHash === row.query_hash ? 'incoming' : null;
  }
  return accountWideOutgoingKind(row) === 'own_replies' ? 'outgoing' : null;
}

function planFromCheckpointRow(
  deps: ProviderSyncDeps,
  account: RepliesAccountContext,
  row: store.CheckpointRow,
  usage: XScope,
): WalkPlan | null {
  const bounds = renderedBounds(row);
  let kind: ProviderWalkKind | null;
  if (row.root_id !== '') {
    kind = 'post_replies';
  } else if (row.lane === 'incoming') {
    kind = 'inbox';
  } else {
    kind = accountWideOutgoingKind(row);
  }
  if (kind === null) return null;
  const expected = kind === 'post_replies'
    ? providerCheckpointKey(kind, row.root_id)
    : providerCheckpointKey(kind, row.root_id, bounds);
  if (expected.queryHash !== row.query_hash) return null; // stale identity - never resume it
  return buildWalkPlan(deps, account, kind, row.root_id, {
    startMs: Date.parse(row.window_start),
    endMs: Date.parse(row.window_end),
  }, usage);
}

/**
 * The FRESH window for an account-wide walk identity: the committed provider high-water
 * (the newest EXHAUSTED checkpoint, per selectLatestProviderCheckpoint) shrinks the walk to
 * [committed_until - overlap, now - margin] - never the whole 7-day history again, and
 * later failed/paused rows cannot roll it back; without a commit (fresh account, or every
 * walk so far definitely failed) the full initial window applies. Returns null when the
 * delta window is empty: a refresh arriving inside the overlap+margin span has nothing new
 * to fetch and must spend nothing.
 */
function freshWindowFor(deps: ProviderSyncDeps, exhaustedLatest: store.CheckpointRow | null): WalkWindow | null {
  const nowMs = deps.now().getTime();
  const committedUntil = exhaustedLatest?.committed_until !== null && exhaustedLatest?.committed_until !== undefined
    ? Date.parse(exhaustedLatest.committed_until)
    : null;
  const startMs = committedUntil !== null ? committedUntil - RECOVERY_OVERLAP_MS : nowMs - WINDOW_MS;
  const endMs = nowMs - PROVIDER_END_MARGIN_MS;
  if (startMs >= endMs) return null;
  return { startMs, endMs };
}

 

/** The widest interval two committed windows of one lane jointly cover. */
function unionWindow(prior: WalkWindow | null, next: WalkWindow): WalkWindow {
  if (prior === null) return next;
  return { startMs: Math.min(prior.startMs, next.startMs), endMs: Math.max(prior.endMs, next.endMs) };
}

/**
 * The interval a committed window lets the engine CLAIM: the frozen lower bound keeps the
 * existing safety margin off a fresh traversal's edge.
 */
function coverageClaim(window: WalkWindow): WalkWindow {
  return { startMs: window.startMs + SAFETY_MARGIN_MS, endMs: window.endMs };
}

/**
 * An EXHAUSTED provider checkpoint is this engine's OWN proof that it walked that frozen
 * window end to end - the very record `freshWindowFor` trusts when it shrinks the next run
 * to a delta. `active`/`paused`/`failed`/`expired` rows prove nothing and are never
 * selected (selectExhaustedProviderCheckpoints), so a claim can only come from a traversal
 * that really finished.
 */
function checkpointClaim(row: store.CheckpointRow): WalkWindow | null {
  const startMs = Date.parse(row.window_start);
  const endMs = Date.parse(row.committed_until ?? row.window_end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const claim = coverageClaim({ startMs, endMs });
  return claim.endMs > claim.startMs ? claim : null;
}

/**
 * Claims merged into ascending DISJOINT intervals; overlapping or merely TOUCHING claims
 * collapse into one. What survives between two results is a span nothing ever walked.
 */
function mergeClaims(claims: readonly WalkWindow[]): WalkWindow[] {
  const merged: WalkWindow[] = [];
  for (const claim of [...claims].sort((a, b) => a.startMs - b.startMs)) {
    const last = merged[merged.length - 1];
    if (last !== undefined && claim.startMs <= last.endMs) {
      if (claim.endMs > last.endMs) last.endMs = claim.endMs;
      continue;
    }
    merged.push({ ...claim });
  }
  return merged;
}



async function provenLaneClaims(
  deps: ProviderSyncDeps,
  scope: store.RepliesScope,
  lane: store.RepliesLane,
): Promise<WalkWindow[]> {
  // Exactly ONE account-wide kind certifies each lane; a row of any other kind, or whose
  // frozen identity no longer re-derives, claims nothing.
  const kind = lane === 'incoming' ? 'inbox' : 'own_replies';
  const claims: WalkWindow[] = [];
  for (const row of await store.selectExhaustedProviderCheckpoints(deps.admin, scope, lane)) {
    // The identity hash was taken over the RENDERED bounds (`...Z`) while the stored
    // timestamptz columns round-trip PostgREST notation (`+00:00`); re-render before
    // hashing or every row of the chain reads as stale and proves nothing.
    const bounds = renderedBounds(row);
    if (providerCheckpointKey(kind, row.root_id, bounds).queryHash !== row.query_hash) continue;
    const claim = checkpointClaim(row);
    if (claim !== null) claims.push(claim);
  }
  return claims;
}

type UnreadWindowReason = 'budget' | 'error' | typeof PROVIDER_SLICE_PAUSE_REASON;



async function recordUnreadWindow(
  deps: ProviderSyncDeps,
  scope: store.RepliesScope,
  trace: EngineTrace,
  lane: store.RepliesLane | null,
  window: WalkWindow,
  frontierMs: number | null,
  reason: UnreadWindowReason,
): Promise<boolean> {
  // A walk that certifies no lane (own_posts, per-root comments) leaves no lane hole.
  if (lane === null) return false;
  let startMs = window.startMs;
  for (const claim of await provenLaneClaims(deps, scope, lane)) startMs = Math.max(startMs, claim.endMs);
  const persisted = await store.readCoverage(deps.admin, scope, lane);
  const persistedEndMs = persisted?.covered_to ? Date.parse(persisted.covered_to) : Number.NaN;
  if (Number.isFinite(persistedEndMs)) startMs = Math.max(startMs, persistedEndMs);
  const endMs = Math.min(frontierMs ?? window.endMs, window.endMs);
  if (!(endMs > startMs)) return false;
  // Correlated gap writer: the discovering run id/trigger remain attributable without
  // raw queries or provider payloads.
  await writeCoverageGaps(deps.admin, scope, trace, [{
    gap_from: new Date(startMs).toISOString(),
    gap_to: new Date(endMs).toISOString(),
    reason,
  }]);
  return persisted?.complete === true;
}

/**
 * The earlier / later of two timestamps, either of which may be absent. Compared as
 * INSTANTS, never lexically: the stored side round-trips PostgREST tz notation
 * (`+00:00`) while a freshly rendered bound is `Z`.
 */
function earlierIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

function laterIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}



async function persistProviderCoverage(
  deps: ProviderSyncDeps,
  scope: store.RepliesScope,
  runId: string,
  trigger: RepliesRunTrigger,
  run: {
    status: ProviderSyncOutcome['status'];
    committed: Record<store.RepliesLane, WalkWindow | null>;
    finished: Record<store.RepliesLane, boolean>;
  },
  phase: 'gaps' | 'range',
): Promise<void> {
  const now = deps.now();
  const horizonStartMs = now.getTime() - WINDOW_MS + SAFETY_MARGIN_MS;
  const completed = run.status === 'completed';
  for (const lane of ['incoming', 'outgoing'] as const) {
    const committed = run.committed[lane];
    const prior = await store.readCoverage(deps.admin, scope, lane);
    // PROVEN traversal: the exhausted-chain claims of the certifying kind plus what THIS
    // run committed. The prior coverage range is bookkeeping, not proof, and joins only the
    // merge below.
    const chainProven = await provenLaneClaims(deps, scope, lane);
    const proven: WalkWindow[] = completed ? [...chainProven] : [];
    if (committed !== null) proven.push(coverageClaim(committed));
    const claims: WalkWindow[] = [...proven];
    const priorFromMs = prior?.covered_from ? Date.parse(prior.covered_from) : null;
    const priorToMs = prior?.covered_to ? Date.parse(prior.covered_to) : null;
    if (priorFromMs !== null && priorToMs !== null && priorToMs > priorFromMs) {
      claims.push({ startMs: priorFromMs, endMs: priorToMs });
    }
    // A lane this run neither committed nor finished, with nothing on record, has nothing
    // to say - an empty row would claim a sync that never happened.
    if (claims.length === 0 && prior === null && !completed) continue;
    const merged = mergeClaims(claims);
    const newest = merged[merged.length - 1] ?? null;
     
    // this lane, and the widest frame this decision is about. Page/attempt are 0 - a coverage
    // summary is not a fetch. One envelope serves the phase-1 hole write and the decision
    // line below.
    const trace: EngineTrace = {
      trigger,
      runId,
      lane,
      kind: lane === 'incoming' ? 'inbox' : 'own_replies',
      walkRef: null,
      windowFrom: merged.length === 0 ? null : new Date(merged[0].startMs).toISOString(),
      windowTo: newest === null ? null : new Date(newest.endMs).toISOString(),
      page: 0,
      attempt: 0,
    };
     
     
    // this function's doc comment for why the ROW is not written here.
    if (phase === 'gaps') {
       
      // that exact sub-window via `subtractCoverageInterval`. Before that rule, a
      // provider-rewalked gap stayed retained and kept qualifying every
      // observation inside it forever (Preview 8557acd6: an outgoing budget hole fully
      // re-read by the own_replies chain, still on record four days later). Subtraction is
      // driven by the PROVEN windows only, never by the merged range, which bridges holes
      // and includes the prior bookkeeping row.
      for (const claim of mergeClaims(proven)) {
        await store.subtractCoverageInterval(
          deps.admin,
          scope,
          lane,
          new Date(claim.startMs).toISOString(),
          new Date(claim.endMs).toISOString(),
        );
      }
       
      // insert ignores duplicates).
       
      // EVERY run - `saveCoverage` is unconditional and spans `merged`'s outer bounds - so
      // leaving the hole unrecorded on a paused or failed run published a coverage range
      // spanning an interval no walk ever read, with no row to qualify it: the two
      // certification inputs disagreed, and `withinCoveredRange` certified that interval.
      // REASON: a hole ending at or before the retention horizon is history the provider no
       
      // treat as uncertainty); a hole INSIDE the horizon is a span no completed walk proved
      // read and a later walk could still close, so it is a resolvable `error`.
      // The complement is drawn over EVERY claim this engine can prove, the exhausted chain
      // included even on a run that did not complete: the chain is its own record of
       
       
       
      // committed itself.
      const mergedForGaps = completed ? merged : mergeClaims([...claims, ...chainProven]);
      await writeCoverageGaps(deps.admin, scope, trace, mergedForGaps.slice(1).map((claim, index) => ({
        gap_from: new Date(mergedForGaps[index].endMs).toISOString(),
        gap_to: new Date(claim.startMs).toISOString(),
        reason: claim.startMs <= horizonStartMs ? ('expired_horizon' as const) : ('error' as const),
      })));
      continue;
    }

    const coveredFrom = earlierIso(
      prior?.covered_from ?? null,
      merged.length === 0 ? null : new Date(merged[0].startMs).toISOString(),
    );
    const coveredTo = laterIso(prior?.covered_to ?? null, newest === null ? null : new Date(newest.endMs).toISOString());
    const reachesHorizon = newest !== null && newest.startMs <= horizonStartMs;
    const laneFinished = completed && run.finished[lane];
    const complete = laneFinished ? reachesHorizon : prior?.complete === true;
    await store.saveCoverage(deps.admin, scope, lane, {
      covered_from: coveredFrom,
      covered_to: coveredTo,
      complete,
      last_successful_sync_at: completed ? now.toISOString() : prior?.last_successful_sync_at ?? null,
    });
     
    // claimed complete, and WHY. `carried_prior_claim` is the honest answer that this run
    // decided nothing and the row kept what was already proven.
    logEvent('replies', 'provider_coverage', {
      ...trace,
      coveredFrom,
      coveredTo,
      complete,
      completeReason: !completed ? 'run_not_completed'
        : !run.finished[lane] ? 'lane_unfinished'
          : newest === null ? 'no_claim'
            : reachesHorizon ? 'reaches_horizon' : 'horizon_not_reached',
      claims: merged.length,
       
      // phase 1 actually wrote, never a `completed`-only estimate that would read 0 while
      // holes exist.
      gaps: Math.max(0, (completed ? merged : mergeClaims([...claims, ...chainProven])).length - 1),
      committedThisRun: committed !== null,
      carriedPriorClaim: !laneFinished,
    });
  }
}

 

 
export interface ProviderRunUsageTotals {
  estimatedCredits: number;
  byBasis: { documented: number; pilot_observed: number; unknown: number };
  calls: number;
}

export interface ProviderRunDiagnostics {
  usage: ProviderRunUsageTotals | null;
  pauseReason: string | null;
}

function usageTotals(entries: readonly XUsageEstimate[]): ProviderRunUsageTotals {
  const byBasis = { documented: 0, pilot_observed: 0, unknown: 0 };
  let estimatedCredits = 0;
  for (const entry of entries) {
    estimatedCredits += entry.estimatedCredits;
    byBasis[entry.estimateBasis] += entry.estimatedCredits;
  }
  return { estimatedCredits, byBasis, calls: entries.length };
}

const lastProviderRunDiagnostics = new Map<string, ProviderRunDiagnostics>();



export function readLastProviderRunDiagnostics(scope: store.RepliesScope): ProviderRunDiagnostics | null {
  return lastProviderRunDiagnostics.get(scopeKey(scope)) ?? null;
}



const inflightProviderRuns = new Map<string, Promise<ProviderSyncOutcome>>();

/**
 * The manual 60 s spacing anchor and the LAST run's terminal state are PERSISTED per account
 * (replies_provider_run_gate), so they survive instance rotation. Coalescing
 * (inflightProviderRuns above) stays the IN-PROCESS concurrency bound.
 */

/**
 * The outcome a blocked MANUAL request repeats: the LAST run's persisted state, zero fresh
 * work, the wait. A failed run always persisted a non-null error; a completed one persisted
 * none - both repeat verbatim.
 */
function blockedOutcome(row: store.ProviderRunGateRow | null, nextAllowedAtIso: string): ProviderSyncOutcome {
  return {
    status: row?.last_run_status ?? 'paused',
    postsStored: 0,
    pagesDone: 0,
    hydrationCalls: 0,
    hydratedPosts: 0,
    unresolvedContextIds: 0,
    unresolvedContextReason: null,
    error: row?.last_run_error ?? null,
    nextAllowedAt: nextAllowedAtIso,
  };
}



type GateDisposition = 'blocked' | 'slice' | 'settled';



async function recordGateOutcome(
  deps: ProviderSyncDeps,
  scope: store.RepliesScope,
  runId: string,
  trigger: RepliesRunTrigger,
  outcome: ProviderSyncOutcome,
  disposition: GateDisposition,
): Promise<void> {
  if (outcome.status === 'running' || disposition === 'blocked' || disposition === 'slice') return;
  try {
    await store.saveProviderRunGate(deps.admin, scope, {
      last_run_status: outcome.status,
      last_run_error: outcome.error,
    });
  } catch (error) {
     
    logWarn('replies', 'provider_gate_write_failed', { ...runScopedTrace(runId, trigger), ...classifyThrown(error) });
  }
}

/** The zero-work outcome of an AUTO request that found another instance's live lease. */
const RUNNING_ELSEWHERE_OUTCOME: ProviderSyncOutcome = {
  status: 'running',
  postsStored: 0,
  pagesDone: 0,
  hydrationCalls: 0,
  hydratedPosts: 0,
  unresolvedContextIds: 0,
  unresolvedContextReason: null,
  error: null,
  nextAllowedAt: null,
};

export async function runProviderRepliesSync(
  deps: ProviderSyncDeps,
  account: RepliesAccountContext,
  opts: { reason: 'auto' | 'manual'; windowHours?: number },
): Promise<ProviderSyncOutcome> {
  const coalesceKey = scopeKey(scopeOf(account));
  const inflight = inflightProviderRuns.get(coalesceKey);
  if (inflight) return inflight;
  const scope = scopeOf(account);
   
  // the manual spacing gate still has a correlation id - a refused run is a decision a reader must
  // be able to find. It is the same id the ledger scope, every walk line and every gap row
  // this run writes carry.
  const runId = randomUUID();
   
  // it writes - including the lines a BLOCKED request emits, which is exactly where "was
  // this a user action or a background retry?" used to be unanswerable. The route collapses
  // any body reason that is not exactly 'auto' to 'manual' before this point.
  const trigger: RepliesRunTrigger = opts.reason;
  // The run promise is CREATED and REGISTERED synchronously (the coalescing guarantee).
   
   
  // lease holds the account; only the manual 60 s spacing refuses a start below.
  let autoLease: string | null = null;
  const run = (async (): Promise<{ outcome: ProviderSyncOutcome; disposition: GateDisposition; ownRepliesWalked: boolean }> => {
    const nowMs = deps.now().getTime();
    if (opts.reason === 'auto') {
       
      // across instances the auto run claims the persisted lease ATOMICALLY before its first
      // provider call. A live lease elsewhere = that run is in flight: zero calls here, and
      // a non-failure outcome the client reads as running (GET status reports the lease).
      autoLease = await store.claimProviderAutoRun(deps.admin, scope, deps.now(), PROVIDER_AUTO_LEASE_MS);
      if (autoLease === null) {
        logEvent('replies', 'provider_run_blocked', { ...runScopedTrace(runId, trigger), reason: 'auto_lease' });
        return { outcome: RUNNING_ELSEWHERE_OUTCOME, disposition: 'blocked', ownRepliesWalked: false };
      }
    }
    if (opts.reason === 'manual') {
      // ATOMIC across instances (fix round): the conditional-UPDATE claim holds the gate
      // row's lock, so two instances can never both win the 60 s slot - the loser
      // re-reads a FRESH anchor and is blocked with zero provider calls.
      const claimed = await store.claimProviderManualRun(deps.admin, scope, deps.now(), PROVIDER_MANUAL_MIN_INTERVAL_MS);
      if (!claimed) {
        const freshGate = (await store.selectProviderRunGate(deps.admin, scope)) ?? null;
        const anchorAt = freshGate?.last_manual_at != null ? Date.parse(freshGate.last_manual_at) : nowMs;
        const nextAllowedAt = new Date(anchorAt + PROVIDER_MANUAL_MIN_INTERVAL_MS).toISOString();
        logEvent('replies', 'provider_run_blocked', {
          ...runScopedTrace(runId, trigger),
          reason: 'manual_spacing',
          nextAllowedAt,
          lastRunStatus: freshGate?.last_run_status ?? null,
        });
        return { outcome: blockedOutcome(freshGate, nextAllowedAt), disposition: 'blocked', ownRepliesWalked: false };
      }
    }
    return executeProviderRun(deps, account, runId, trigger, opts.windowHours);
  })()
    .then(async ({ outcome, disposition, ownRepliesWalked }) => {
      await recordGateOutcome(deps, scope, runId, trigger, outcome, disposition);
      if (ownRepliesWalked && deps.ownParentBackfill) {
        // Last, after the gate is finalized; the same stable run scope accounts for these
        // contained reads without changing Mentions reconciliation on an own-stage failure.
        await deps.ownParentBackfill(scope, 'own_replies', runId).catch((error: unknown) => {
          logWarn('replies', 'own_parent_backfill_failed', { ...runScopedTrace(runId, trigger), ...classifyThrown(error) });
        });
      }
      return outcome;
    })
    .finally(async () => {
       
      // after the outcome is recorded and before this process accepts the next auto request
      // for the account. A failed release is not fatal: the lease expires on its own after
      // PROVIDER_AUTO_LEASE_MS.
      if (autoLease !== null) {
        await store.releaseProviderAutoRun(deps.admin, scope, autoLease).catch((error: unknown) => {
          logWarn('replies', 'provider_lease_release_failed', { ...runScopedTrace(runId, trigger), ...classifyThrown(error) });
        });
      }
      inflightProviderRuns.delete(coalesceKey);
    });
  inflightProviderRuns.set(coalesceKey, run);
  return run;
}

async function executeProviderRun(
  deps: ProviderSyncDeps,
  account: RepliesAccountContext,
  runId: string,
  trigger: RepliesRunTrigger,
  windowHours: number | undefined,
): Promise<{ outcome: ProviderSyncOutcome; disposition: GateDisposition; ownRepliesWalked: boolean }> {
  const scope = scopeOf(account);
  const stats: RunStats = {
    postsStored: 0,
    pagesDone: 0,
    hydrationCalls: 0,
    hydratedPosts: 0,
     
    startedAtMs: deps.now().getTime(),
    // The ordinary bound; narrowed below once the run knows it is a bootstrap first run.
    slicePages: deps.runSlicePages ?? PROVIDER_RUN_SLICE_PAGES,
    unresolvedContextIds: new Set(),
    unresolvedContextReason: null,
    admittedIds: [],
    outgoingRecertify: false,
  };
  const cache: HydrationCache = { requested: new Set(), walked: new Set(), isolationSplits: 0, hydrationFailures: 0 };
  const usage: XScope = { ...scope, feature: 'replies_sync', scopeId: runId, deadlineAtMs: stats.startedAtMs + PROVIDER_RUN_HARD_CAP_MS };
   
  // start: older unfinished walks do not run ahead of it, and the outgoing walks are not needed for mentions.
  const recentStartMs = windowHours === undefined ? null : stats.startedAtMs - windowHours * HOUR_MS;
  const gate: ProviderRunCapGate = {
    pauseReason: null,
    check: async () => {
      if (gate.pauseReason === null) {
        const reason = await checkRepliesCaps(deps.admin, usage);
        if (reason !== null) {
          gate.pauseReason = reason;
          logEvent('replies', 'provider_cap_paused', { ...runScopedTrace(runId, trigger), reason });
        }
      }
      return gate.pauseReason;
    },
  };
  let paused = false;
  let failed = false;
  let firstError: string | null = null;
   
  // slice yield is neutral only while it is the run's ONLY stop cause: at least one walk
  // yielded on the bound AND no walk stopped for anything else. `firstError` alone cannot say
  // that - a cap pause in a LATER walk (reachable whenever a concurrent instance crosses the
  // shared daily cap between two walks) leaves `firstError` on the slice reason. The run's last state is
   
  let sliceYielded = false;
   
  // (no failure recorded), but it ENDS the run: every further call would meet the same 429.
  let rateLimitedStop = false;
  let nonNeutralStop = false;
  const runStopped = (): boolean => gate.pauseReason !== null || rateLimitedStop;
   
  // COMMITTED and whether that lane finished - the two inputs of the persisted coverage
  // summary this run writes once, after its recomputes.
  const laneCommitted: Record<store.RepliesLane, WalkWindow | null> = { incoming: null, outgoing: null };
  const laneFinished: Record<store.RepliesLane, boolean> = { incoming: true, outgoing: true };
   
  // windows this run intended to walk. A cap pause stops the run before the remaining walks
  // get their turn; a lane whose walk never ran has an entirely unread window, which the
  // sweep after the walks records - a lane whose walk did run recorded its own remainder.
  const certifyingRan = new Set<store.RepliesLane>();
  const intendedWindows: Array<{ lane: store.RepliesLane; window: WalkWindow }> = [];

  const record = (result: WalkResult): void => {
     
    // one stopped on standing rate limiting is a neutral pause; anything else is a real stop.
    // All are recorded, because the run is neutral only if NOTHING else stopped.
    if (result.paused && !result.failed && result.error === PROVIDER_SLICE_PAUSE_REASON) sliceYielded = true;
    else if (result.paused && !result.failed && result.error === PROVIDER_RATE_LIMIT_PAUSE_REASON) rateLimitedStop = true;
    else if (result.paused || result.failed) nonNeutralStop = true;
    if (result.paused && !paused) {
      paused = true;
      firstError ??= result.error;
    }
    if (result.failed) {
      failed = true;
      firstError ??= result.error;
    }
    // Only the walk that ENUMERATES a lane decides that lane's persisted coverage - its
    // range and its completeness alike. A walk that certifies none (own_posts, per-root
    // comment pages) still sets the run status above, which gates `complete` and
    // `last_successful_sync_at` on its own.
    const lane = result.certifiedLane;
    if (lane === null) return;
    certifyingRan.add(lane);
    if (result.paused || result.failed) laneFinished[lane] = false;
    if (result.committed !== null) laneCommitted[lane] = unionWindow(laneCommitted[lane], result.committed);
  };

  // Phase R - resume: every UNFINISHED PROVIDER checkpoint (active/paused, with or without
  // a pending token - a paused row whose token is exhausted restarts its frozen window)
  // continues FIRST, from its frozen bounds; a fresh walk never races a live one for the
  // same identity. Official-plane rows (different query-hash namespace) are not this
  // engine's walks and are ignored, not warned about.
  const resumable = (await store.selectResumableCheckpoints(deps.admin, scope))
    .filter((row) => row.query_hash.startsWith('provider:'))
    .filter((row) => recentStartMs === null || (row.lane === 'incoming' && Date.parse(row.window_end) >= recentStartMs));
  logEvent('replies', 'provider_run_start', { ...runScopedTrace(runId, trigger), resumable: resumable.length });
  // An account-wide provider walk KIND that is unfinished (any token state) was just
  // resumed above; that kind never starts a second, competing fresh walk. The kind comes
  // from the frozen hash identity (account-wide OUTGOING holds two kinds); account-wide
  // hashes bind their window bounds, so this kind-level check - not a lane-level one - is
  // the correct guard since own_posts and own_replies share the outgoing lane.
  const pendingAccountWideKinds = new Set<ProviderWalkKind>();
  for (const row of resumable) {
    if (row.root_id !== '') continue;
    if (row.lane === 'incoming') {
      pendingAccountWideKinds.add('inbox');
      continue;
    }
    const kind = accountWideOutgoingKind(row);
    if (kind !== null) pendingAccountWideKinds.add(kind);
  }
  const resumedHashes = new Set<string>();
  for (const row of resumable) {
     
    // by the cap-pause sweep below when this row never gets its turn.
    const certifiedLane = accountWideCertifiedLane(row);
    if (certifiedLane !== null) {
      intendedWindows.push({
        lane: certifiedLane,
        window: { startMs: Date.parse(row.window_start), endMs: Date.parse(row.window_end) },
      });
    }
     
    // further walk starts - remaining unfinished checkpoints keep their rows and resume later.
    if (runStopped()) break;
    const plan = planFromCheckpointRow(deps, account, row, usage);
    if (plan === null) {
      logWarn('replies', 'provider_walk_failed', {
        runId,
        lane: row.lane,
        // The frozen identity no longer re-derives, so the walk kind is genuinely unknown -
        // naming a guess here would be worse than naming the ignorance.
        kind: 'unknown',
        walkRef: row.query_hash,
        windowFrom: row.window_start,
        windowTo: row.window_end,
        page: 0,
        attempt: 0,
        cause: 'identity_underivable',
        checkpointStatus: row.status,
      });
      // The identity is no longer derivable, so the walk KIND is unknown. Only a row that
      // could still be a lane-CERTIFYING walk blocks that lane's completeness: an
      // account-wide incoming row (a stale `inbox` walk) or an outgoing row whose frozen
      // identity still reads as `own_replies`. An `own_posts` row or a per-root comment row
      // certifies no lane, so it never decides a coverage claim.
      if (row.root_id === '' && (row.lane === 'incoming' || accountWideOutgoingKind(row) === 'own_replies')) {
        laneFinished[row.lane] = false;
      }
      continue;
    }
    resumedHashes.add(row.query_hash);
    record(await runProviderWalk(deps, account, runId, trigger, stats, cache, usage, gate, plan));
  }

  // Phase N - fresh/delta account-wide walks. The high-water reads see EXHAUSTED rows only:
  // later failed/paused rows never roll the delta window back onto the full 7-day history
   
  // KIND - the newest exhausted `provider:%` row whose frozen-hash identity matches THAT
  // kind, read ONCE before any walk of this run commits (a mid-run commit must never
  // shrink the sibling kind's window). A lane-level latest row was the review finding: one
  // kind's commit - or one kind's permanent failure, which nothing ever resumes - let the
  // sibling start AFTER the window it never walked, skipped across runs. A kind with NO
  // exhausted commit of its own walks the FULL initial window; there is deliberately NO
  // lane-level fallback, or the two kinds would alternate into full re-walks.
  const incomingHighWater = await store.selectLatestProviderCheckpoint(deps.admin, scope, 'incoming');
  const incomingWindow = recentStartMs === null ? freshWindowFor(deps, incomingHighWater)
    : { startMs: recentStartMs, endMs: stats.startedAtMs - PROVIDER_END_MARGIN_MS };
   
  // started an incoming walk (no account-wide provider incoming checkpoint in ANY status:
  // exhausted, paused, active or FAILED) and no provider walk is unfinished (so nothing was
  // resumed above and the fresh inbox walk below is this run's first walk) - yields after
  // ONE inbox page plus its hydration. A failed row counts as started: a retry after a
  // definite page-2 rejection re-walks with the ordinary slice, never another one-page
  // bootstrap that yields at page 1. Both facts are persisted checkpoint state: the yield
  // itself leaves a paused inbox row, so the next run is no longer "first". The yield is the
  // ordinary neutral slice yield (no failure recorded); a yielded run is `paused`, so
  // it never certifies a lane complete. The any-status read only decides this bound; it
  // never steers a window.
  if (
    incomingHighWater === null
    && resumable.length === 0
    && (await store.selectLatestProviderWalkCheckpoint(deps.admin, scope, 'incoming')) === null
  ) {
    stats.slicePages = deps.bootstrapSlicePages ?? PROVIDER_BOOTSTRAP_SLICE_PAGES;
  }
  const exhaustedOutgoing = await store.selectExhaustedProviderCheckpoints(deps.admin, scope, 'outgoing');
  const outgoingWindowFor = (kind: ProviderWalkKind): WalkWindow | null =>
    freshWindowFor(deps, exhaustedOutgoing.find((row) => accountWideOutgoingKind(row) === kind) ?? null);
  const ownPostsWindow = recentStartMs === null ? outgoingWindowFor('own_posts') : null;
  const ownRepliesWindow = recentStartMs === null ? outgoingWindowFor('own_replies') : null;
   
  // cap-pause sweep below. Both are derived from the high-water rows read just above, once,
  // before any walk of this run commits.
  if (incomingWindow !== null) intendedWindows.push({ lane: 'incoming', window: incomingWindow });
  if (ownRepliesWindow !== null) intendedWindows.push({ lane: 'outgoing', window: ownRepliesWindow });

  if (!runStopped() && !pendingAccountWideKinds.has('inbox') && incomingWindow !== null) {
    record(await runProviderWalk(deps, account, runId, trigger, stats, cache, usage, gate, buildWalkPlan(deps, account, 'inbox', '', incomingWindow, usage)));
  }

  if (!runStopped() && !pendingAccountWideKinds.has('own_posts') && ownPostsWindow !== null) {
    const ownResult = await runProviderWalk(deps, account, runId, trigger, stats, cache, usage, gate, buildWalkPlan(deps, account, 'own_posts', '', ownPostsWindow, usage));
    record(ownResult);

     
    // Per-root identity is bounds-free, so runProviderWalk skips roots whose walk is
    // already exhausted - a delta refresh walks only NEW roots and never re-fetches a
    // finished conversation's pages.
    for (const rootId of ownResult.discoveredOwnPostIds) {
      if (runStopped()) break;  
      const perRootKey = providerCheckpointKey('post_replies', rootId);
      if (resumedHashes.has(perRootKey.queryHash)) continue; // resumed above this run
      record(await runProviderWalk(deps, account, runId, trigger, stats, cache, usage, gate, buildWalkPlan(deps, account, 'post_replies', rootId, ownPostsWindow, usage)));
    }
  }

   
  // ingestion the evidence pass pairs against stored targets. Its window was derived above,
  // beside its sibling kind's, from the same pre-run high-water read.
  if (!runStopped() && !pendingAccountWideKinds.has('own_replies') && ownRepliesWindow !== null) {
    record(await runProviderWalk(deps, account, runId, trigger, stats, cache, usage, gate, buildWalkPlan(deps, account, 'own_replies', '', ownRepliesWindow, usage)));
  }

   
   
  // is left wholly unread - and the recompute below reads the coverage in force THIS run,
  // which would otherwise certify a target inside that window from the stale `complete`
  // flag. A lane whose walk DID run recorded its own unread remainder inside the walk.
  if (runStopped()) {
    for (const intended of intendedWindows) {
      if (certifyingRan.has(intended.lane)) continue;
       
      // hole carries the LANE envelope - page/attempt 0, no walkRef, and the frozen window
      // itself, which is precisely what was never fetched.
      const recertify = await recordUnreadWindow(deps, scope, {
        trigger,
        runId,
        lane: intended.lane,
        kind: intended.lane === 'incoming' ? 'inbox' : 'own_replies',
        walkRef: null,
        windowFrom: new Date(intended.window.startMs).toISOString(),
        windowTo: new Date(intended.window.endMs).toISOString(),
        page: 0,
        attempt: 0,
      }, intended.lane, intended.window, null, gate.pauseReason !== null ? 'budget' : 'error');
      if (recertify && intended.lane === 'outgoing') stats.outgoingRecertify = true;
    }
  }

   
  // outranks failed because the paused walk resumes; failed names a definite rejection.
  const status: ProviderSyncOutcome['status'] = paused ? 'paused' : failed ? 'failed' : 'completed';
   
  // standing rate limit is NEUTRAL. The moment ANY walk stops for another reason (a cap decision,
  // a wire rejection, a hydration failure), the run ends with that status and reports it as its
   
  // `gate.pauseReason` is included because a cap decision is the one stop whose cause belongs to the RUN.
  const neutralStop = (sliceYielded || rateLimitedStop) && !nonNeutralStop && gate.pauseReason === null;
   
  // correctness/visibility work - its checkpoints and unread-window holes were written inside
  // the walks. Full coverage persistence, evidence and the observation reconcile run when the
  // run FINISHES or a certifying walk COMMITTED this run (a commit is new proof coverage must
  // take in). Skipping them loses nothing: with no commit and a non-completed status, the
  // coverage row would be rewritten unchanged, and a neutral run never certifies `complete`.
  const lightTail = neutralStop && laneCommitted.incoming === null && laneCommitted.outgoing === null;
  if (lightTail) {
    // Page-scoped refine already ran per page; this catches the targets whose root a LATER
    // page of this run hydrated. Both steps are scoped to what this run admitted.
    await refineUnresolvedTargets({ admin: deps.admin }, account, { postIds: stats.admittedIds });
    await store.reconcileInboxEligibility(deps.admin, scope, { postIds: stats.admittedIds });
    // An OUTGOING hole filed over a `complete` lane can turn a stored `no_reply_found` into
    // uncertainty; that certification must not wait for the run that finishes.
    if (stats.outgoingRecertify) await store.reconcileInboxObservations(deps.admin, scope);
  } else {
     
    // per-page admission classifies a reply whose root is unknown as `unresolved` (exactly
    // what the official admission does at its own page boundary); the roots this run HYDRATED
    // are stored by now, so this upgrades every target whose root/parent arrived - one
    // implementation, `refineUnresolvedTargets`, keeps the provider and official lanes
    // identical. It reads and writes `replies_inbox_items` only: no provider call, and the
    // refine-only guard in `store.upsertInboxTargets` means a resolved target never regresses.
    await refineUnresolvedTargets({ admin: deps.admin }, account);

     
    // target id (exact parent, own author). Confirmed official send ids already land in the
     
    const pairs = await collectProviderEvidencePairs(deps, account);
    if (pairs.length > 0) {
      await store.recordResponseEvidence(deps.admin, scope, pairs, deps.now().toISOString());
      logEvent('replies', 'evidence_recorded', { ...runScopedTrace(runId, trigger), jobStep: 'provider_outgoing', pairs: pairs.length });
    }
    const runPhaseInput = {
      status,
       
      // without a call, so NO lane finished this run whatever the walks that did run reported.
      committed: laneCommitted,
      finished: runStopped() ? { incoming: false, outgoing: false } : laneFinished,
    };
     
    // recompute, so the certification this run persists is computed against the intervals
    // it actually read. The ROW still lands after it (phase 2 below), which is what keeps
     
    // coverage row that does not exist yet, so absence in a window the run did not finish is
    // never `no_reply_found` (a paused or failed run leaves those targets unknown + qualified).
    await persistProviderCoverage(deps, scope, runId, trigger, runPhaseInput, 'gaps');
    // Recompute answered/eligibility from the same persisted evidence after each writer.
    await store.reconcileInboxObservations(deps.admin, scope);
    await store.reconcileInboxEligibility(deps.admin, scope);
     
    // sync status read. Before this the provider engine wrote none, so a fully synced
    // account reported lastSuccessfulSyncAt null and "still filling in" forever (canary-2).
    await persistProviderCoverage(deps, scope, runId, trigger, runPhaseInput, 'range');
  }
  // RUN-scoped terminal (see provider_cap_paused): the per-walk envelope is joined through
   
  // failing walk already logged its bounded class and HTTP code.
  logEvent('replies', 'provider_run_done', {
    ...runScopedTrace(runId, trigger, { page: stats.pagesDone, attempt: stats.pagesDone + stats.hydrationCalls }),
    status,
    pages: stats.pagesDone,
    posts: stats.postsStored,
    hydrationCalls: stats.hydrationCalls,
    unresolvedContextIds: stats.unresolvedContextIds.size,
    capPauseReason: gate.pauseReason,
    tail: lightTail ? 'light' : 'full',
  });
  const estimates = await readXUsageEstimates(deps.admin, usage);
  lastProviderRunDiagnostics.set(
    scopeKey(scope),
    { usage: estimates === null ? null : usageTotals(estimates), pauseReason: status === 'paused' ? firstError : null },
  );
  // A slice yield reports WHEN the next run may start (`now`, a client hint); a standing rate
  // limit reports PROVIDER_RATE_LIMIT_RESUME_MS as a client hint only. Nothing is persisted as a
   
  const settledMs = deps.now().getTime();
  const disposition: GateDisposition = neutralStop && !rateLimitedStop ? 'slice' : 'settled';
  return {
    disposition,
    // The outgoing-certifying walk is own_replies (resumed or fresh): it ran this run.
    ownRepliesWalked: certifyingRan.has('outgoing'),
    outcome: {
      status,
      postsStored: stats.postsStored,
      pagesDone: stats.pagesDone,
      hydrationCalls: stats.hydrationCalls,
      hydratedPosts: stats.hydratedPosts,
      unresolvedContextIds: stats.unresolvedContextIds.size,
      unresolvedContextReason: stats.unresolvedContextReason,
      error: firstError,
      nextAllowedAt: neutralStop
        ? new Date(settledMs + (rateLimitedStop ? PROVIDER_RATE_LIMIT_RESUME_MS : 0)).toISOString()
        : null,
    },
  };
}

/**
 * Outgoing evidence pairs are a stored post whose immediate_parent_id equals a stored
 * incoming target id, authored by the connected account. A reply to the ROOT
 * answers only the exact parent id, never a child; another author's reply is no evidence.
 */
async function collectProviderEvidencePairs(
  deps: ProviderSyncDeps,
  account: RepliesAccountContext,
): Promise<Array<{ targetPostId: string; ourPostId: string }>> {
  const scope = scopeOf(account);
  const targets = await store.selectInboxTargets(deps.admin, scope, ['mine', 'other', 'unresolved']);
  if (targets.length === 0) return [];
  const targetIds = new Set(targets.map((target) => target.x_post_id));
  const children = await store.selectPostRowsByParentIds(deps.admin, scope, [...targetIds]);
  const pairs: Array<{ targetPostId: string; ourPostId: string }> = [];
  for (const [parentId, rows] of children) {
    for (const row of rows) {
      if (!targetIds.has(parentId)) continue;
      if (row.author_id !== account.xAccountId) continue;
      pairs.push({ targetPostId: parentId, ourPostId: row.x_post_id });
    }
  }
  return pairs;
}
