


import 'server-only';

import { logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { createXGateway, type XGateway } from '@/lib/x-gateway';
import type { XScope } from '@/lib/x-gateway/ledger';
import type { TwitterApiRawAuthor, TwitterApiRawTweet } from '@/lib/x-gateway/types';

import { liveHandle, rpc, type Admin } from './db';
import type { CollectionJob, OwnPostKind, OwnPostsCoverage, XAnalyticsScope } from './types';
import { ownPostMediaUrls } from './own-post-media';

export const COLLECTOR_VERSION = 1;
export const INITIAL_WINDOW_DAYS = 7;
export const INITIAL_TOP_UP = 100;
/** Ranges starting within this many days of now are read from the timeline, older ones by search. */
export const TIMELINE_RANGE_DAYS = 28;
const DAY_MS = 86_400_000;
const LEASE_MS = 300_000;
/** Stop before the lease deadline with room for one more provider call (30 s pinned timeout). */
const STOP_MARGIN_MS = 40_000;
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

export type EligibilityGuard = () => Promise<boolean>;

export type RefreshOutcome = {
  status: 'fresh' | 'refreshed' | 'busy' | 'suspended' | 'unavailable';
  corpusVersion: number;
  refreshedAt: string | null;
  code: string | null;
};

type ScanParams =
  | { kind: 'initial' }
  | { kind: 'window'; days: 7 | 28 }
  | { kind: 'range'; from: string; to: string };

interface Checkpoint {
  params: ScanParams;
  /** DB time of the scan's first head page; the success marker. */
  epoch: string;
  runId: string;
  pages?: number;
  cursor?: string | null;
  windowDone?: boolean;
  runStored?: number;
  profile?: boolean;
  statusesCount?: number | null;
  oldestKept?: string | null;
  dropped?: boolean;
  windowStart?: string;
}

type Claim =
  | { claimed: true; token: string; checkpoint: Checkpoint }
  | { claimed: false; busy?: boolean; fresh?: boolean; complete?: boolean; lastSuccessAt?: string };

interface ScanSpec {
  job: CollectionJob;
  rangeKey: string;
  source: 'timeline' | 'advanced_search';
  handle: string;
  windowStart: number;
  windowEnd: number | null;
  topUp: number;
}

type ScanEnd = { status: 'complete' | 'partial' | 'unavailable' | 'suspended' | 'lost'; code: string | null };

interface IngestResult {
  live: boolean;
  changed?: number;
  runStored?: number;
  corpusVersion?: number;
  remainingMs?: number;
}

/** Present non-negative integer counters pass through (0 stays 0); anything else is unknown. */
function counter(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

interface MappedRow {
  createdMs: number;
  post: Record<string, unknown>;
  media: string[];
  author: TwitterApiRawAuthor;
}

/**
 * One provider row -> an own post, or null. Plain reposts (retweeted_tweet present) and rows of
 * any other author are never stored. A quote keeps only its own text and counters plus the
 * quoted ids; the quoted text and quoted metrics are never read. A reply never carries parent
 * metrics. A missing or non-numeric counter is null.
 */
function mapRow(raw: TwitterApiRawTweet, xUserId: string, source: ScanSpec['source']): MappedRow | null {
  if (raw.retweeted_tweet && typeof raw.retweeted_tweet === 'object') return null;
  const author = raw.author;
  if (!author || idOf(author.id) !== xUserId) return null;
  const postId = idOf(raw.id);
  const createdMs = typeof raw.createdAt === 'string' ? Date.parse(raw.createdAt) : NaN;
  if (postId === null || Number.isNaN(createdMs)) return null;
  const quoted = raw.quoted_tweet && typeof raw.quoted_tweet === 'object' ? raw.quoted_tweet : null;
  const quotedPostId = quoted ? idOf(quoted.id) : null;
  const inReplyToId = idOf(raw.inReplyToId);
  const kind: OwnPostKind = raw.isReply === true || inReplyToId !== null ? 'reply' : quotedPostId ? 'quote' : 'original';
  return {
    createdMs,
    author,
    media: ownPostMediaUrls(raw),
    post: {
      postId,
      kind,
      createdAt: new Date(createdMs).toISOString(),
      text: typeof raw.text === 'string' ? raw.text : '',
      // TwitterAPI.io gives no long-post completeness signal: never asserted.
      textComplete: null,
      quotedPostId,
      quotedAuthorId: quoted?.author ? idOf(quoted.author.id) : null,
      inReplyToId,
      inReplyToUserId: idOf(raw.inReplyToUserId),
      conversationId: idOf(raw.conversationId),
      mediaCount: arrayLength(raw.extendedEntities?.media),
      urlEntityCount: arrayLength(raw.entities?.urls),
      source,
      collectorVersion: COLLECTOR_VERSION,
      metrics: {
        views: counter(raw.viewCount),
        likes: counter(raw.likeCount),
        replies: counter(raw.replyCount),
        reposts: counter(raw.retweetCount),
        quotes: counter(raw.quoteCount),
        bookmarks: counter(raw.bookmarkCount),
      },
    },
  };
}

function authorProfile(author: TwitterApiRawAuthor, handle: string): Record<string, unknown> {
  return {
    followers: counter(author.followers),
    following: counter(author.following),
    statusesCount: counter(author.statusesCount),
    name: typeof author.name === 'string' ? author.name : '',
    handle: typeof author.userName === 'string' ? author.userName : handle,
    bio: typeof author.description === 'string' ? author.description : '',
    source: 'timeline_author',
  };
}


export function lease(admin: Admin, scope: XAnalyticsScope, job: CollectionJob, rangeKey: string, action: 'claim' | 'finish', token: string | null, data: Record<string, unknown>) {
  return rpc<Record<string, unknown>>(admin, 'x_analytics_lease', {
    p_workspace: scope.workspaceId, p_x: scope.xUserId, p_job: job, p_range_key: rangeKey,
    p_action: action, p_token: token, p_data: data,
  });
}

/** Runs one leased scan to an end state. Every provider call is preceded by the guard. */
async function runScan(admin: Admin, scope: XAnalyticsScope, spec: ScanSpec, token: string, checkpoint: Checkpoint, guard?: EligibilityGuard): Promise<ScanEnd> {
  const state = {
    pages: checkpoint.pages ?? 0,
    cursor: checkpoint.cursor ?? null,
    windowDone: checkpoint.windowDone ?? false,
    runStored: checkpoint.runStored ?? 0,
    profile: checkpoint.profile ?? false,
    statusesCount: checkpoint.statusesCount ?? null,
    oldestKept: checkpoint.oldestKept ?? null,
    dropped: checkpoint.dropped ?? false,
    windowStart: new Date(spec.windowStart).toISOString(),
  };
  const finish = async (status: Exclude<ScanEnd['status'], 'lost'>, code: string | null, covered: Record<string, unknown> = {}): Promise<ScanEnd> => {
    const result = await lease(admin, scope, spec.job, spec.rangeKey, 'finish', token, { status, code, ...covered });
    const end: ScanEnd = result.live === true ? { status, code } : { status: 'lost', code: 'lease_lost' };
    logEvent('x-analytics', 'scan_end', { job: spec.job, source: spec.source, status: end.status, code: end.code, pages: state.pages, stored: state.runStored });
    return end;
  };
  const allowed = async () => !guard || await guard();
  const gateway = createXGateway({ admin });
  let firstAttemptAuthorized = false;
  let guardSuspended = false;
  const wireScope: XScope = { feature: `x_analytics_${spec.job}`, workspaceId: scope.workspaceId,
    xAccountId: scope.xUserId, scopeId: checkpoint.runId, deadlineAtMs: Date.now() + LEASE_MS,
    onBeforeWire: async () => {
      if (firstAttemptAuthorized) { firstAttemptAuthorized = false; return; }
      if (!(await allowed())) { guardSuspended = true; throw new Error('guard_suspended'); }
    },
  };

  try {
    for (;;) {
      if (!(await allowed())) return await finish('suspended', 'guard_suspended');
      firstAttemptAuthorized = true;
      const cursor = state.pages > 0 && state.cursor ? state.cursor : undefined;
      const page = spec.source === 'timeline'
        ? await gateway.userTimeline({ userId: scope.xUserId, cursor, includeReplies: true, scope: wireScope })
        : await gateway.searchTweets({
          query: { from: spec.handle, since: Math.floor(spec.windowStart / 1000), until: Math.floor((spec.windowEnd ?? spec.windowStart) / 1000) },
          cursor, scope: wireScope,
        });
      if (!page.ok) {
        if (guardSuspended) return await finish('suspended', 'guard_suspended');
        logWarn('x-analytics', 'provider_failed', { job: spec.job, source: spec.source, reason: page.reason, httpStatus: page.httpStatus, pages: state.pages });
        return await finish(state.runStored > 0 ? 'partial' : 'unavailable', `provider_${page.reason}`);
      }

      const rows = page.tweets;
      const posts = new Map<string, Record<string, unknown>>();
      const mediaByPost = new Map<string, string[]>();
      const older: MappedRow[] = [];
      let profile: Record<string, unknown> | null = null;
      for (const raw of rows) {
        const mapped = mapRow(raw, scope.xUserId, spec.source);
        if (!mapped) continue;
        mediaByPost.set(mapped.post.postId as string, mapped.media);
        const statuses = counter(mapped.author.statusesCount);
        if (statuses !== null) state.statusesCount = Math.max(state.statusesCount ?? 0, statuses);
        if (!state.profile && !profile) profile = authorProfile(mapped.author, spec.handle);
        const inWindow = mapped.createdMs >= spec.windowStart && (spec.windowEnd === null || mapped.createdMs < spec.windowEnd);
        if (inWindow) posts.set(mapped.post.postId as string, mapped.post);
        else if (spec.topUp > 0 && mapped.createdMs < spec.windowStart) older.push(mapped);
      }
      if (spec.topUp > 0) {
        older.sort((a, b) => b.createdMs - a.createdMs);
        const need = Math.max(0, spec.topUp - state.runStored - posts.size);
        for (const row of older.slice(0, need)) {
          posts.set(row.post.postId as string, row.post);
          const created = row.post.createdAt as string;
          if (state.oldestKept === null || created < state.oldestKept) state.oldestKept = created;
        }
        if (older.length > need) state.dropped = true;
      }
      const allOlder = rows.length > 0 && rows.every((raw) => {
        const created = typeof raw.createdAt === 'string' ? Date.parse(raw.createdAt) : NaN;
        return !Number.isNaN(created) && created < spec.windowStart;
      });
      if (allOlder) state.windowDone = true;
      state.pages += 1;
      state.cursor = page.nextCursor;
      if (profile) state.profile = true;

      const ingest = await rpc<IngestResult>(admin, 'x_analytics_ingest', {
        p_workspace: scope.workspaceId, p_x: scope.xUserId, p_job: spec.job, p_range_key: spec.rangeKey,
        p_token: token, p_posts: [...posts.values()], p_profile: profile, p_checkpoint: state,
      });
      if (!ingest.live) return { status: 'lost', code: 'lease_lost' };
      // CHANGE 68: the ingest stored these posts above, so every media row's post exists.
      const pageMedia = new Map<string, string[]>();
      for (const id of posts.keys()) {
        const urls = mediaByPost.get(id);
        if (urls && urls.length > 0) pageMedia.set(id, urls);
      }
      await writeOwnPostMedia(admin, scope, pageMedia);
      state.runStored = ingest.runStored ?? state.runStored;

      // ingest.runStored is the run's distinct persisted own posts (DB truth, saved with the cursor);
      // billed raw rows are usage only and never prove completeness.
      const reachedEnd = rows.length === 0
        || (spec.source === 'timeline' && state.statusesCount !== null && state.runStored >= state.statusesCount);
      const complete = spec.source === 'advanced_search'
        ? rows.length === 0
        : reachedEnd || (state.windowDone && state.runStored >= spec.topUp);
      if (complete) {
        let code: string | null = null;
        if (!state.profile) {
          if (!(await allowed())) return await finish('suspended', 'guard_suspended');
          firstAttemptAuthorized = true;
          code = await profileFallback(admin, scope, spec, token, wireScope, gateway);
          if (guardSuspended) return await finish('suspended', 'guard_suspended');
          if (code === 'daily_credit_cap' || code === 'run_credit_cap' || code === 'ledger_unavailable') {
            return await finish(state.runStored > 0 ? 'partial' : 'unavailable', `provider_${code}`);
          }
        }
        const covered = spec.job === 'range'
          ? { coveredFrom: new Date(spec.windowStart).toISOString(), coveredTo: new Date(spec.windowEnd!).toISOString(), coveredAll: false }
          : {
            coveredFrom: state.oldestKept !== null && state.oldestKept < state.windowStart ? state.oldestKept : state.windowStart,
            coveredAll: reachedEnd && !state.dropped && spec.topUp > 0,
          };
        return await finish('complete', code, covered);
      }
      if (!page.nextCursor) return await finish('partial', 'provider_no_cursor');
      if ((ingest.remainingMs ?? 0) < STOP_MARGIN_MS) return await finish('partial', 'time_budget');
      wireScope.deadlineAtMs = Date.now() + (ingest.remainingMs ?? 0);
    }
  } catch (error) {
    logWarn('x-analytics', 'scan_failed', { job: spec.job, message: error instanceof Error ? error.message : 'unknown' });
    return await finish(state.runStored > 0 ? 'partial' : 'unavailable', 'storage_unavailable')
      .catch(() => ({ status: 'lost', code: 'storage_unavailable' }) as ScanEnd);
  }
}

/** No own row was seen in the whole scan: one user/info call for the profile snapshot. */
async function profileFallback(admin: Admin, scope: XAnalyticsScope, spec: ScanSpec, token: string,
  wireScope: XScope, gateway: Pick<XGateway, 'userProfile'>): Promise<string | null> {
  if (!HANDLE_RE.test(spec.handle)) return 'profile_unavailable';
  const profile = await gateway.userProfile({ username: spec.handle, scope: wireScope });
  if (!profile.ok) return profile.kind === 'pause' ? profile.reason : 'profile_unavailable';
  if (profile.id !== scope.xUserId) return 'profile_unavailable';
  const ingest = await rpc<IngestResult>(admin, 'x_analytics_ingest', {
    p_workspace: scope.workspaceId, p_x: scope.xUserId, p_job: spec.job, p_range_key: spec.rangeKey,
    p_token: token, p_posts: [], p_checkpoint: { profile: true },
    p_profile: {
      followers: profile.followers, following: profile.following, statusesCount: profile.tweets,
      name: profile.name ?? '', handle: profile.username, bio: profile.bio ?? '', source: 'user_info',
    },
  });
  return ingest.live ? null : 'lease_lost';
}

export async function readCoverage(admin: Admin, scope: XAnalyticsScope): Promise<OwnPostsCoverage> {
  const coverage = await rpc<OwnPostsCoverage>(admin, 'x_analytics_coverage', { p_workspace: scope.workspaceId, p_x: scope.xUserId });
  return { ...coverage, storedCount: Number(coverage.storedCount), corpusVersion: Number(coverage.corpusVersion) };
}

/**
 * Claims the initial-load lease and returns the work to run in the background (after()), or null
 * when there is nothing to do: already complete, a live lease, or no live connected account.
 */
export async function startInitialLoad(admin: Admin, scope: XAnalyticsScope): Promise<(() => Promise<void>) | null> {
  if (!await canStartXRead(scope, admin)) return null;
  const handle = await liveHandle(admin, scope);
  if (handle === null) return null;
  const claim = await lease(admin, scope, 'initial', '', 'claim', null, { params: { kind: 'initial' }, leaseMs: LEASE_MS, handle }) as Claim;
  if (!claim.claimed) return null;
  const epoch = Date.parse(claim.checkpoint.epoch);
  const spec: ScanSpec = {
    job: 'initial', rangeKey: '', source: 'timeline', handle,
    windowStart: epoch - INITIAL_WINDOW_DAYS * DAY_MS, windowEnd: null, topUp: INITIAL_TOP_UP,
  };
  return async () => { await runScan(admin, scope, spec, claim.token, claim.checkpoint); };
}

async function leasedRefresh(
  scope: XAnalyticsScope,
  job: CollectionJob,
  rangeKey: string,
  params: ScanParams,
  freshAfter: string,
  window: { days: 7 | 28 } | { from: string; to: string },
  plan: (epoch: number, handle: string) => Omit<ScanSpec, 'job' | 'rangeKey' | 'handle'> | { code: string },
  guard: EligibilityGuard | undefined,
  extra: Record<string, unknown> = {},
): Promise<RefreshOutcome> {
  const admin = createAdminSupabase();
  const settle = async (status: RefreshOutcome['status'], code: string | null): Promise<RefreshOutcome> => {
    const [coverage, freshness] = await Promise.all([readCoverage(admin, scope), readFreshness(admin, scope, window)]);
    return { status, corpusVersion: coverage.corpusVersion, refreshedAt: freshness.lastSuccessAt, code };
  };
  if (!await canStartXRead(scope, admin)) return settle('unavailable', 'provider_missing_key');
  const handle = await liveHandle(admin, scope);
  if (handle === null) return settle('unavailable', 'account_not_connected');
  const claim = await lease(admin, scope, job, rangeKey, 'claim', null, { params, freshAfter, leaseMs: LEASE_MS, handle, ...extra }) as Claim;
  if (!claim.claimed) return settle(claim.fresh ? 'fresh' : 'busy', null);
  const planned = plan(Date.parse(claim.checkpoint.epoch), handle);
  if ('code' in planned) {
    await lease(admin, scope, job, rangeKey, 'finish', claim.token, { status: 'unavailable', code: planned.code });
    return settle('unavailable', planned.code);
  }
  const end = await runScan(admin, scope, { ...planned, job, rangeKey, handle }, claim.token, claim.checkpoint, guard);
  const status = end.status === 'complete' ? 'refreshed' : end.status === 'suspended' ? 'suspended' : 'unavailable';
  return settle(status, end.code);
}

function isoOrNull(value: string): string | null {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/**
 * Paid. 7 or 28 days back from the scan epoch, under the scope's ONE 'window' lease. Fresh
 * (zero provider calls) when the newest success epoch - of either window for days=7, of the
 * 28-day window for days=28 - is newer than freshAfter.
 */
export async function refreshWindow(input: { workspaceId: string; xUserId: string; days: 7 | 28; freshAfter: string; guard?: EligibilityGuard }): Promise<RefreshOutcome> {
  const freshAfter = isoOrNull(input.freshAfter);
  if ((input.days !== 7 && input.days !== 28) || freshAfter === null) throw new Error('x-analytics refreshWindow: invalid input');
  const scope = { workspaceId: input.workspaceId, xUserId: input.xUserId };
  return leasedRefresh(scope, 'window', '', { kind: 'window', days: input.days }, freshAfter, { days: input.days },
    (epoch) => ({ source: 'timeline', windowStart: epoch - input.days * DAY_MS, windowEnd: null, topUp: 0 }), input.guard);
}

/**
 * Paid. Explicit [from,to): the timeline when the range starts within 28 days, else the
 * `from:<handle>` search (handle resolved fresh at run start; rows of other authors dropped).
 */
export async function refreshRange(input: { workspaceId: string; xUserId: string; from: string; to: string; freshAfter: string; guard?: EligibilityGuard }): Promise<RefreshOutcome> {
  const from = isoOrNull(input.from);
  const to = isoOrNull(input.to);
  const freshAfter = isoOrNull(input.freshAfter);
  if (from === null || to === null || freshAfter === null || from >= to) throw new Error('x-analytics refreshRange: invalid input');
  const scope = { workspaceId: input.workspaceId, xUserId: input.xUserId };
  return leasedRefresh(scope, 'range', `${from}|${to}`, { kind: 'range', from, to }, freshAfter, { from, to },
    (epoch, handle) => {
      const fromMs = Date.parse(from);
      const source = fromMs >= epoch - TIMELINE_RANGE_DAYS * DAY_MS ? 'timeline' : 'advanced_search';
      if (source === 'advanced_search' && !HANDLE_RE.test(handle)) return { code: 'invalid_handle' };
      return { source, windowStart: fromMs, windowEnd: Date.parse(to), topUp: 0 };
    }, input.guard, { rangeFrom: from, rangeTo: to });
}

async function readFreshness(admin: Admin, scope: XAnalyticsScope, window: { days: 7 | 28 } | { from: string; to: string }) {
  const range = 'days' in window ? null : { from: isoOrNull(window.from), to: isoOrNull(window.to) };
  const result = await rpc<{ lastSuccessAt: string | null; leaseLive: boolean; cursorSaved: boolean }>(admin, 'x_analytics_freshness', {
    p_workspace: scope.workspaceId, p_x: scope.xUserId,
    p_job: range ? 'range' : 'window',
    p_range_key: range ? `${range.from}|${range.to}` : '',
    p_days: 'days' in window ? window.days : null,
  });
  return result;
}

/** DB-only: last successful (token-fenced) scan epoch of a window or range, and lease state. */


/**
 * CHANGE 68: the image URLs of this page's stored own posts. The ingest stored the posts first, so each row's post
 * exists (foreign key). A failed write keeps the posts and loses only their images; the run goes on.
 */
async function writeOwnPostMedia(admin: Admin, scope: XAnalyticsScope, media: Map<string, string[]>): Promise<void> {
  if (media.size === 0) return;
  const { error } = await admin.from('x_own_post_media').upsert([...media].map(([postId, urls]) => ({
    workspace_id: scope.workspaceId, x_user_id: scope.xUserId, post_id: postId, media_urls: urls,
  })), { onConflict: 'workspace_id,x_user_id,post_id' });
  if (error) logWarn('x-analytics', 'own_post_media_failed', { workspaceId: scope.workspaceId, code: error.code ?? null });
}
