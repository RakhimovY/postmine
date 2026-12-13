


import 'server-only';

import { randomUUID } from 'node:crypto';

import { logEvent, logWarn } from '@/lib/log';
import type { EvalRedisLike } from '@/lib/x-gateway/types';
import type { XRepliesPostsLookupPage, XRepliesRawTweet, XRepliesUsersPage } from '@/lib/x-gateway/types';
import type { XGateway } from '@/lib/x-gateway';
import { readXUsageReceipts } from '@/lib/x-gateway/ledger';
import type { XScope } from '@/lib/x-gateway/ledger';
import { X_OPERATIONS } from '@/lib/x-gateway/operations';
import { listOwnPosts } from '@/lib/x-analytics/store';

import { parentAuthorsOf, type ParentAuthor } from './my-replies';
import { normalizeXPost, normalizeAuthors, type NormalizedXPost } from './normalize';
import * as store from './store';
import { BOOTSTRAP_CONTEXT_MAX } from './sync';

/** ONE total bound for the whole own stage (metadata, owner, wire, persistence). */
export const OWN_PARENT_STAGE_MS = 8_000;

/** The account owner lease outlives the stage it guards; the owner releases it on every exit. */
const OWN_PARENT_OWNER_TTL_MS = 2 * OWN_PARENT_STAGE_MS;
/** A waiter re-checks the owner lease this often until the stage deadline. */
const OWN_PARENT_OWNER_POLL_MS = 250;

/** Preserve the existing own-stage total author ceiling independently of user wire batches. */
const OWN_PARENT_AUTHOR_MAX = 20;

const X_ID = /^\d{1,20}$/;

export interface OwnParentRedis extends Pick<EvalRedisLike, 'eval'> {
  set(key: string, value: unknown, opts?: { ex?: number; nx?: boolean; px?: number }): Promise<unknown>;
}

export interface OwnParentDeps {
  admin: store.AdminClient;
  now: () => Date;
  /** The shared Redis for the account owner lease; null keeps this stage cache-only. */
  redis: OwnParentRedis | null;
  postsLookup: XGateway['lookupPosts'];
  usersLookup: XGateway['lookupUsers'];
}

export type OwnParentSeam = 'my_replies' | 'outgoing' | 'own_replies';

/** One owned gateway attempt; legacy units fields now contain estimated provider credits. */
export interface OwnParentSpend {
  purpose: 'context_batch' | 'identity_lookup';
  ledgerId: string;
  ids: number;
  reservedUnits: number;
  /** Finalized estimated credits; null while the gateway receipt remains unknown/reserved. */
  billedUnits: number | null;
  state: 'reconciled' | 'held';
}

export interface OwnParentStageResult {
  /** Cached (and freshly acquired) identities for every requested author id. */
  authors: Map<string, ParentAuthor>;
  spend: OwnParentSpend[];
  /** Why the stage stopped early, or null. */
  stopped: string | null;
  /** Census of the trusted parent ids considered; null when completion metadata was never read. */
  frontier: OwnParentFrontier | null;
}

/**
 * Progressive frontier census: every considered parent id falls in exactly one bucket.
 * `eligibleUnprobed` counts the absent or ambiguous rows this stage could acquire.
 */
export interface OwnParentFrontier {
  available: number;
  /** Unavailable originals, including silently omitted IDs with a completed probe. */
  classifiedUnavailable: number;
  /** Retained diagnostic field; an omitted ID is now classifiedUnavailable, not this bucket. */
  terminalUnresolved: number;
  /** Absent or ambiguous marker-less rows this or a later pass may probe. */
  eligibleUnprobed: number;
}

class OwnStageAborted extends Error {}

/** Race a non-cancellable operation against the stage signal; a late result is discarded. */
function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  operation.catch(() => undefined);
  if (signal.aborted) return Promise.reject(new OwnStageAborted('own stage deadline'));
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(new OwnStageAborted('own stage deadline'));
  signal.addEventListener('abort', onAbort, { once: true });
  operation.then(
    (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
    (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
  );
  return promise;
}

function validIds(ids: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || !X_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Compare-and-delete: only the holder of the token can release the owner lease. */
const RELEASE_OWNER = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

interface StageContext {
  deps: OwnParentDeps;
  /** True only while this request holds the account owner lease: the sole condition for a paid call. */
  wire: boolean;
  scope: store.RepliesScope;
  gatewayScope: XScope;
  signal: AbortSignal;
  spend: OwnParentSpend[];
  stopped: string | null;
  frontier: OwnParentFrontier | null;
}

function stop(ctx: StageContext, reason: string): void {
  ctx.stopped ??= reason;
}

/** Attribute each gateway reservation, including retries, without another usage writer. */
function spendScope(ctx: StageContext, purpose: OwnParentSpend['purpose'], ids: number): XScope {
  const contract = X_OPERATIONS[purpose === 'context_batch' ? 'tweets_by_ids' : 'users_by_ids'];
  return {
    ...ctx.gatewayScope,
     
    retryEmpty: purpose === 'context_batch',
    onBeforeWire: async (ledgerId) => {
      if (ctx.signal.aborted) throw new OwnStageAborted('own stage deadline');
      ctx.spend.push({ purpose, ledgerId, ids, reservedUnits: ids * contract.credits / contract.batchSize!,
        billedUnits: null, state: 'held' });
    },
  };
}

/** Reconcile this stage's paid reservations; the caller decides what the reconciliation allows. */
async function confirmSpend(ctx: StageContext, purpose: OwnParentSpend['purpose'], committed: boolean): Promise<boolean> {
  const entries = ctx.spend.filter((entry) => entry.purpose === purpose);
  if (entries.length === 0) return true; // No successful admission: no wire was dispatched.
  try {
    const receipts = await bounded(readXUsageReceipts(ctx.deps.admin, ctx.gatewayScope, entries.map((entry) => entry.ledgerId)), ctx.signal);
    if (receipts === null || receipts.length !== entries.length) return false;
    const byId = new Map(receipts.map((receipt) => [receipt.id, receipt]));
    let confirmed = true;
    for (const entry of entries) {
      const receipt = byId.get(entry.ledgerId);
      if (!receipt || receipt.outcome === 'reserved') { confirmed = false; continue; }
      entry.billedUnits = receipt.estimatedCredits;
      const safe = committed || receipt.estimatedCredits === 0;
      entry.state = safe ? 'reconciled' : 'held';
      confirmed &&= safe;
    }
    return confirmed;
  } catch { return false; }
}

function needsOwnProbe(state: store.OwnParentProbeState | undefined): boolean {
  return state === undefined || (state.availability === 'unavailable' && state.completedAt === null);
}

/** Owner key: one acquisition per account across instances, scoped by the server-resolved tenant triple. */
function ownerKeyOf(scope: store.RepliesScope): string {
  return `replies:own-parent-owner:${scope.workspaceId}:${scope.userId}:${scope.xAccountId}`;
}

/** Compare-and-delete the owner lease held under `token`; a failed release is not fatal (the TTL bounds it). */
async function releaseOwnerToken(redis: OwnParentRedis, key: string, token: string): Promise<void> {
  await redis.eval(RELEASE_OWNER, [key], [token]).catch(() => undefined);
}

/**
 * Wait for, then take, the account owner lease (SET NX PX), bounded by the stage deadline. A SET that
 * is still in flight when the deadline fires may acknowledge AFTER this stage gave up: that late
 * acknowledgement releases the lease it took, so no owner is ever leaked.
 */
async function acquireAccountOwner(ctx: StageContext, redis: OwnParentRedis): Promise<string> {
  const key = ownerKeyOf(ctx.scope);
  for (;;) {
    const token = randomUUID();
    const attempt = redis.set(key, token, { nx: true, px: OWN_PARENT_OWNER_TTL_MS });
    let acquired: unknown;
    try {
      acquired = await bounded(attempt, ctx.signal);
    } catch (error) {
      attempt.then((value) => (value === 'OK' ? releaseOwnerToken(redis, key, token) : undefined)).catch(() => undefined);
      throw error;
    }
    if (acquired === 'OK') return token;
    await bounded(new Promise<void>((resolve) => { setTimeout(resolve, OWN_PARENT_OWNER_POLL_MS); }), ctx.signal);
  }
}

/** One gateway lookup of the owned ids. A thrown lookup (deadline or unknown outcome) stops the stage; null. */
async function lookupOwnedPosts(ctx: StageContext, ids: readonly string[]): Promise<XRepliesPostsLookupPage | null> {
  try {
    return await bounded(ctx.deps.postsLookup({ ids, scope: spendScope(ctx, 'context_batch', ids.length) }), ctx.signal);
  } catch {
    await confirmSpend(ctx, 'context_batch', false);
    stop(ctx, ctx.signal.aborted ? 'deadline' : 'post_lookup_unknown');
    return null;
  }
}

/**
 * Post pass, run under the account owner (or cache-only when this request does not hold it). Returns the
 * author ids of available parents (cached and acquired). Throws only when completion metadata is unreadable.
 */
async function acquireParentPosts(ctx: StageContext, parentIds: readonly string[]): Promise<string[]> {
  if (parentIds.length === 0) return [];
  const { admin } = ctx.deps;
  const states = await bounded(store.selectOwnParentProbeStates(admin, ctx.scope, parentIds, ctx.signal), ctx.signal);
  const authorIds: string[] = [];
  const frontier: OwnParentFrontier = { available: 0, classifiedUnavailable: 0, terminalUnresolved: 0, eligibleUnprobed: 0 };
  ctx.frontier = frontier;
  for (const state of states.values()) {
    if (state.availability === 'available') {
      frontier.available += 1;
      if (state.authorId !== null) authorIds.push(state.authorId);
    } else if (state.availability !== 'unavailable' || state.completedAt !== null) frontier.classifiedUnavailable += 1;
  }
  // Absent rows first, then ambiguous marker-less rows; known available/negative/completed never.
  const candidates = [
    ...parentIds.filter((id) => !states.has(id)),
    ...parentIds.filter((id) => states.has(id) && needsOwnProbe(states.get(id))),
  ];
  frontier.eligibleUnprobed = candidates.length;
  if (candidates.length === 0 || !ctx.wire) return authorIds;
  const ids = candidates.slice(0, BOOTSTRAP_CONTEXT_MAX);
  const page = await lookupOwnedPosts(ctx, ids);
  if (page === null) return authorIds;
  if (page.failure) {
    // The gateway already retried the retriable failures inside its attempt budget.
    await confirmSpend(ctx, 'context_batch', false);
    stop(ctx, page.failure.error === 'daily_credit_cap' || page.failure.error === 'run_credit_cap' || page.failure.error === 'ledger_unavailable'
      ? page.failure.error : 'post_lookup_unknown');
    return authorIds;
  }
  if (page.tweets.length === 0) {
     
    // marker is written and the next load fetches these parents again.
    await confirmSpend(ctx, 'context_batch', true);
    stop(ctx, 'post_lookup_empty');
    return authorIds;
  }
  const requested = new Set(ids);
  const tweets = page.tweets.filter((tweet) => typeof tweet.id === 'string' && requested.has(tweet.id));
  const mediaByKey = new Map(page.media.map((item) => [String(item.media_key), item]));
  const normalized: NormalizedXPost[] = [];
  for (const tweet of tweets) {
    const outcome = normalizeXPost(tweet as XRepliesRawTweet, mediaByKey);
    if (outcome.ok) normalized.push(outcome.post);
  }
  const available = new Set(normalized.map((post) => post.xPostId));
  const outcomes = ids.filter((id) => !available.has(id)).map((xPostId) => ({
    xPostId, availability: 'unavailable' as const,
  }));
  let committed = false;
  try {
    if (ctx.signal.aborted) throw new OwnStageAborted('own stage deadline');
    const completedAt = ctx.deps.now().toISOString();
    await bounded(store.upsertOwnParentPosts(admin, ctx.scope, normalized, completedAt, ctx.signal), ctx.signal);
    await bounded(store.upsertRepliesAuthors(admin, ctx.scope, normalizeAuthors(page.users)), ctx.signal);
    await bounded(store.persistOwnParentProbeOutcomes(admin, ctx.scope, outcomes, completedAt, ctx.signal), ctx.signal);
    committed = true;
  } catch {
    committed = false;
  }
  await confirmSpend(ctx, 'context_batch', committed);
  if (!committed) {
    stop(ctx, ctx.signal.aborted ? 'deadline' : 'post_persist_failed');
    return authorIds;
  }
  frontier.available += normalized.length;
  frontier.classifiedUnavailable += outcomes.length;
  frontier.eligibleUnprobed = Math.max(0, frontier.eligibleUnprobed - ids.length);
  for (const post of normalized) authorIds.push(post.authorId);
  return authorIds;
}

/**
 * THE strict own-reply parent identity pass (My Replies and own backfill). Trusted ids only; cache-first;
 * at most OWN_PARENT_AUTHOR_MAX distinct uncached authors per pass. Cache-only when this request does not
 * hold the account owner, so it dispatches no request then.
 */
async function hydrateOwnReplyParentIdentities(ctx: StageContext, authorIds: readonly string[]): Promise<Map<string, ParentAuthor>> {
  const authors = new Map<string, ParentAuthor>();
  const ids = validIds(authorIds);
  if (ids.length === 0) return authors;
  const { admin } = ctx.deps;
  const addCached = (rows: Map<string, store.AuthorRow>) => {
    for (const [id, author] of parentAuthorsOf(rows)) authors.set(id, author);
  };
  try {
    addCached(await bounded(store.selectAuthorRows(admin, ctx.scope, ids), ctx.signal));
  } catch {
    return authors;
  }
  const missing = ids.filter((id) => !authors.has(id));
  // An EMPTY parent lookup (`post_lookup_empty`) is a parent-only answer: the author's identity is a separate, separately
  // accounted read. Any other stop (unknown/paid outcome, deadline, budget, owner) still ends this stage's paid reads.
  const blocked = ctx.stopped !== null && ctx.stopped !== 'post_lookup_empty';
  if (!ctx.wire || blocked || missing.length === 0) return authors;
  const chunk = missing.slice(0, OWN_PARENT_AUTHOR_MAX);
  try {
    let page: XRepliesUsersPage;
    try {
      page = await bounded(ctx.deps.usersLookup({ ids: chunk, scope: spendScope(ctx, 'identity_lookup', chunk.length) }), ctx.signal);
    } catch {
      await confirmSpend(ctx, 'identity_lookup', false);
      stop(ctx, ctx.signal.aborted ? 'deadline' : 'identity_lookup_unknown');
      return authors;
    }
    if (page.failure) {
      await confirmSpend(ctx, 'identity_lookup', false);
      stop(ctx, page.failure.error === 'daily_credit_cap' || page.failure.error === 'run_credit_cap' || page.failure.error === 'ledger_unavailable'
        ? page.failure.error : 'identity_lookup_unknown');
      return authors;
    }
    const requested = new Set(chunk);
    const users = page.users.filter((user) => requested.has(user.id));
    const unavailable = page.unavailableIds.filter((id) => requested.has(id));
    let committed = false;
    try {
      if (ctx.signal.aborted) throw new OwnStageAborted('own stage deadline');
      await bounded(store.upsertRepliesAuthors(admin, ctx.scope, [
        ...users.map((user) => ({
          authorId: user.id, username: user.username, name: user.name,
          avatarUrl: user.profileImageUrl, followersCount: user.followersCount, verified: user.verified,
        })),
        ...unavailable.map((authorId) => ({ authorId, username: null, name: null, avatarUrl: null, followersCount: null, verified: null })),
      ]), ctx.signal);
      if (unavailable.length > 0) {
        await bounded(store.markAuthorsIdentityState(admin, ctx.scope, unavailable, 'unavailable'), ctx.signal);
      }
      committed = true;
    } catch {
      committed = false;
    }
    await confirmSpend(ctx, 'identity_lookup', committed);
    if (!committed) {
      stop(ctx, ctx.signal.aborted ? 'deadline' : 'identity_persist_failed');
      return authors;
    }
    addCached(await bounded(store.selectAuthorRows(admin, ctx.scope, chunk), ctx.signal));
  } catch {
    stop(ctx, ctx.signal.aborted ? 'deadline' : 'identity_stage_failed');
  }
  return authors;
}

/**
 * Run ONE contained own stage. `resolveIds` supplies the server-trusted parent and known parent-author ids
 * (inside the same deadline). Never throws.
 */
export async function runOwnParentStage(
  deps: OwnParentDeps,
  scope: store.RepliesScope,
  seam: OwnParentSeam,
  resolveIds: (signal: AbortSignal) => Promise<{ parentIds: readonly string[]; authorIds: readonly string[] }>,
  callerSignal?: AbortSignal,
  runScopeId?: string,
): Promise<OwnParentStageResult> {
  const invocationId = randomUUID();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OWN_PARENT_STAGE_MS);
  const onCallerAbort = () => controller.abort();
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  if (callerSignal?.aborted) controller.abort();
  const now = deps.now();
  const ctx: StageContext = {
    deps,
    wire: false,
    scope,
    gatewayScope: { ...scope, feature: 'own_parents', scopeId: runScopeId ?? invocationId,
      signal: controller.signal, deadlineAtMs: now.getTime() + OWN_PARENT_STAGE_MS },
    signal: controller.signal,
    spend: [],
    stopped: null,
    frontier: null,
  };
  let authors = new Map<string, ParentAuthor>();
  let parentCount = 0;
  let owner: string | null = null;
  try {
    let input: { parentIds: readonly string[]; authorIds: readonly string[] } = { parentIds: [], authorIds: [] };
    try {
      input = await bounded(resolveIds(controller.signal), controller.signal);
    } catch {
      stop(ctx, controller.signal.aborted ? 'deadline' : 'own_history_unreadable');
    }
    const parentIds = validIds(input.parentIds);
    parentCount = parentIds.length;
    const authorIds = [...input.authorIds];
     
    // it (busy past the deadline, or the lease store unavailable) the stage reads the cache only.
    if (deps.redis !== null) {
      try {
        owner = await acquireAccountOwner(ctx, deps.redis);
        ctx.wire = true;
      } catch {
        stop(ctx, controller.signal.aborted ? 'owner_busy' : 'owner_unavailable');
      }
    }
    try {
      authorIds.push(...await acquireParentPosts(ctx, parentIds));
    } catch (error) {
      // Unreadable completion metadata: deny EVERY paid request of this stage.
      ctx.wire = false;
      stop(ctx, error instanceof OwnStageAborted ? 'deadline'
        : error instanceof store.OwnParentProbeColumnMissing ? 'metadata_column_missing' : 'metadata_unreadable');
    }
    authors = await hydrateOwnReplyParentIdentities(ctx, authorIds);
  } catch {
    stop(ctx, 'own_stage_failed');
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
    // Every exit releases the owner, after the cache writes above (the waiter re-reads the cache).
    if (owner !== null && deps.redis !== null) await releaseOwnerToken(deps.redis, ownerKeyOf(scope), owner);
  }
  if (ctx.spend.length > 0 || ctx.stopped !== null) {
    const line = {
      invocationId,
      seam,
      parents: parentCount,
      frontier: ctx.frontier,
      stopped: ctx.stopped,
      spend: ctx.spend.map((entry) => ({ ...entry })),
      postReads: ctx.spend.filter((entry) => entry.purpose === 'context_batch').reduce((sum, entry) => sum + (entry.billedUnits ?? entry.reservedUnits) / 15, 0),
      userReads: ctx.spend.filter((entry) => entry.purpose === 'identity_lookup').reduce((sum, entry) => sum + (entry.billedUnits ?? entry.reservedUnits) / 18, 0),
    };
    if (ctx.stopped === null || ctx.stopped.startsWith('budget_')) logEvent('replies', 'own_parent_stage', line);
    else logWarn('replies', 'own_parent_stage', line);
  }
  return { authors, spend: ctx.spend, stopped: ctx.stopped, frontier: ctx.frontier };
}

/** Every stored own reply's parent and parent author ids: analytics history (all of it) + outgoing rows. */
export async function readOwnReplyParentRefs(
  admin: store.AdminClient,
  scope: store.RepliesScope,
  signal: AbortSignal,
): Promise<{ parentIds: string[]; authorIds: string[] }> {
  const parentIds: string[] = [];
  const authorIds: string[] = [];
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await listOwnPosts({ workspaceId: scope.workspaceId, xUserId: scope.xAccountId, kinds: ['reply'], limit: 100, cursor });
    for (const post of page.posts) {
      if (post.inReplyToId !== null) parentIds.push(post.inReplyToId);
      if (post.inReplyToUserId !== null) authorIds.push(post.inReplyToUserId);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  for (const ref of await store.selectOwnReplyParentRefs(admin, scope, signal)) {
    parentIds.push(ref.parentId);
    if (ref.parentAuthorId !== null) authorIds.push(ref.parentAuthorId);
  }
  return { parentIds, authorIds };
}

/** Background own backfill runs after the provider own-replies walk. */
export type OwnParentBackfill = (scope: store.RepliesScope, seam: Exclude<OwnParentSeam, 'my_replies'>, runScopeId: string) => Promise<void>;

export function ownParentBackfill(
  deps: OwnParentDeps,
  readRefs: (scope: store.RepliesScope, signal: AbortSignal) => Promise<{ parentIds: readonly string[]; authorIds: readonly string[] }>,
): OwnParentBackfill {
  return async (scope, seam, runScopeId) => {
    await runOwnParentStage(deps, scope, seam, (signal) => readRefs(scope, signal), undefined, runScopeId);
  };
}
