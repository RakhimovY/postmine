


import 'server-only';

import { randomUUID } from 'node:crypto';
import { TWITTERAPI_ENDPOINTS } from '@/lib/services/twitterapi-replies';
import { xGateway, type XGateway } from '@/lib/x-gateway';
import type { XScope } from '@/lib/x-gateway/ledger';
import type { XResult } from '@/lib/x-gateway/reads';
import type { TwitterApiPage } from '@/lib/x-gateway/types';
import { X_WIRE_TIMEOUT_MS } from '@/lib/x-gateway/types';

import {
  trimTweets,
  trimUsers,
  type XCirclePart,
  type XCircleResponse,
  type XCircleTweet,
} from './trim';

export const X_CIRCLE_WINDOW_MS = 120 * 24 * 60 * 60 * 1000;
export const X_CIRCLE_TIMELINE_MAX_PAGES = 10;


export const X_CIRCLE_MENTION_WINDOWS_DAYS: readonly (readonly [number, number])[] = [[0, 3], [3, 10], [10, 30], [30, 60], [60, 120]];
export const X_CIRCLE_MENTIONS_MAX_CALLS = 8;
/** Observed page size of the mention search: a page this full may have more behind it. */
const MENTIONS_PAGE_SIZE = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Request-wide provider budget inside the route's 60 s maxDuration: every provider call's
 * timeout is min(pinned per-call timeout, time left), so the reader always settles a typed
 * result with ~10 s to spare for the response.
 */
export const X_CIRCLE_DEADLINE_MS = 50_000;
/** In `all`, the mention windows leave this much of the budget for the one batch lookup. */
export const X_CIRCLE_BATCH_RESERVE_MS = 8_000;
/** Below this much time left a provider call is not started. */
const MIN_CALL_MS = 1_000;

/**
 * One provider call's budget (r3 F2): min(the pinned per-call timeout, the time left in the walk). Its absolute deadline is
 * taken once here and is the one deadline the reservation, the wire attempt and the settlement all observe; nothing is
 * dispatched after it. Null when too little is left to start a call.
 */
interface CallBudget {
  timeoutMs: number;
  deadlineAtMs: number;
}

function callBudget(untilMs: number): CallBudget | null {
  const nowMs = Date.now();
  const left = untilMs - nowMs;
  if (left < MIN_CALL_MS) return null;
  const timeoutMs = Math.min(X_WIRE_TIMEOUT_MS, left);
  return { timeoutMs, deadlineAtMs: nowMs + timeoutMs };
}

export type XCircleReadError = 'not_found' | 'suspended' | 'protected' | 'unavailable';

export type XCircleReadResult =
  | { ok: true; body: XCircleResponse }
  | { ok: false; error: XCircleReadError };

/**
 * Walk one paged timeline until `untilMs`. Returns the in-window trimmed rows,
 * or null when any page failed or the time ran out before the walk ended (a partial walk is
 * not reported as complete). The age stop reads the RAW createdAt, so rows too old for the
 * window end the walk even when they are too malformed to be returned.
 */
async function walkPages(
  fetchPage: (cursor: string | undefined, budget: CallBudget) => Promise<XResult<TwitterApiPage>>,
  maxPages: number,
  cutoffMs: number,
  untilMs: number,
): Promise<XCircleTweet[] | null> {
  const rows: XCircleTweet[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const budget = callBudget(untilMs);
    if (budget === null) return null;
    const page = await fetchPage(cursor, budget);
    if (!page.ok) return null;
    if (page.tweets.length === 0) break;
    // Rows are not strictly newest-first (pinned posts, thread replies): the walk ends on a page that is old throughout.
    const dated = page.tweets.filter((raw) => raw.isPinned !== true);
    const reachedWindowEnd = dated.length > 0 && dated.every(
      (raw) => typeof raw.createdAt === 'string' && Date.parse(raw.createdAt) < cutoffMs,
    );
    rows.push(...trimTweets(page.tweets).filter((tweet) => Date.parse(tweet.createdAt) >= cutoffMs));
    if (reachedWindowEnd || !page.hasMore || page.nextCursor === null || seenCursors.has(page.nextCursor)) break;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return rows;
}

/** One X Circle read: the gateway it runs through and the id every provider attempt of that read shares. */
interface XCircleRead {
  gateway: Pick<XGateway, 'userProfile' | 'userMentions' | 'userTimeline' | 'usersByIds'>;
  scopeId: string;
}

/** Gateway scope of one provider call: anonymous (no user/workspace), exactly one attempt, no cache, bounded by its budget. */
function scopeFor(read: XCircleRead, budget: CallBudget): XScope {
  return { feature: 'x_circle', scopeId: read.scopeId, userId: null, workspaceId: null, deadlineAtMs: budget.deadlineAtMs, maxAttempts: 1, boundedWaits: true };
}

/**
 * Every mention window's first page concurrently, then further pages of the windows whose
 * page came back full, round by round (recent windows first) until the call cap. Rows are
 * merged newest window first and de-duplicated by id. Null when any call failed or had no
 * time left (the same "partial is not complete" rule as a walk).
 */
async function readMentionWindows(read: XCircleRead, userName: string, nowMs: number, untilMs: number): Promise<XCircleTweet[] | null> {
  const windows = X_CIRCLE_MENTION_WINDOWS_DAYS.map(([fromDays, toDays]) => ({
    sinceTime: (nowMs - toDays * DAY_MS) / 1000,
    untilTime: (nowMs - fromDays * DAY_MS) / 1000,
    pages: [] as TwitterApiPage[],
    cursor: undefined as string | undefined,
    more: true,
  }));
  let calls = 0;
  for (;;) {
    const due = windows.filter((window) => window.more).slice(0, X_CIRCLE_MENTIONS_MAX_CALLS - calls);
    if (due.length === 0) break;
    calls += due.length;
    const pages = await Promise.all(due.map((window) => {
      const budget = callBudget(untilMs);
      if (budget === null) return null;
      return read.gateway.userMentions({ userName, sinceTime: window.sinceTime, untilTime: window.untilTime, cursor: window.cursor, timeoutMs: budget.timeoutMs, scope: scopeFor(read, budget) });
    }));
    for (const [index, page] of pages.entries()) {
      if (!page?.ok) return null;
      const window = due[index];
      window.pages.push(page);
      window.more = page.tweets.length >= MENTIONS_PAGE_SIZE && page.hasMore && page.nextCursor !== null && page.nextCursor !== window.cursor;
      window.cursor = page.nextCursor ?? undefined;
    }
  }
  const cutoffMs = nowMs - X_CIRCLE_WINDOW_MS;
  const seen = new Set<string>();
  const rows: XCircleTweet[] = [];
  for (const tweet of windows.flatMap((window) => window.pages.flatMap((page) => trimTweets(page.tweets)))) {
    if (Date.parse(tweet.createdAt) < cutoffMs || seen.has(tweet.id)) continue;
    seen.add(tweet.id);
    rows.push(tweet);
  }
  return rows;
}

/**
 * Distinct reply targets of the owner's own replies that no author in the payload already
 * carries an avatar for, capped at one batch call.
 */
function replyTargetsWithoutAvatar(ownerId: string, timeline: XCircleTweet[], mentions: XCircleTweet[]): string[] {
  const withAvatar = new Set<string>();
  for (const tweet of [...timeline, ...mentions]) {
    for (const author of [tweet.author, tweet.quoted_tweet?.author, tweet.retweeted_tweet?.author]) {
      if (author?.profilePicture) withAvatar.add(author.id);
    }
  }
  const targets = new Set<string>();
  for (const tweet of timeline) {
    const target = tweet.inReplyToUserId;
    if (!tweet.isReply || tweet.author.id !== ownerId || target === null) continue;
    if (target === ownerId || withAvatar.has(target)) continue;
    targets.add(target);
    if (targets.size === TWITTERAPI_ENDPOINTS.usersByIds.batchLimit) break;
  }
  return [...targets];
}

export async function readXCircle(input: {
  handle: string;
  part: XCirclePart;
  nowMs: number;
}, gateway: XCircleRead['gateway'] = xGateway): Promise<XCircleReadResult> {
  const read: XCircleRead = { gateway, scopeId: randomUUID() };
  const deadlineMs = input.nowMs + X_CIRCLE_DEADLINE_MS;
  if (input.part === 'mentions') {
    const mentions = await readMentionWindows(read, input.handle, input.nowMs, deadlineMs);
    if (mentions === null) return { ok: false, error: 'unavailable' };
    return { ok: true, body: { part: 'mentions', owner: null, timeline: [], mentions, mentionsOk: true, users: [] } };
  }

  const profileBudget = callBudget(deadlineMs);
  if (profileBudget === null) return { ok: false, error: 'unavailable' };
  // Uncached: the profile is read fresh on every X Circle request (no profile cache read or write).
  const profile = await gateway.userProfile({ username: input.handle, timeoutMs: profileBudget.timeoutMs, noCache: true, scope: scopeFor(read, profileBudget) });
  if (!profile.ok) {
    return { ok: false, error: profile.reason === 'not_found' || profile.reason === 'suspended' ? profile.reason : 'unavailable' };
  }
  if (profile.availability !== 'available') return { ok: false, error: profile.availability };

  // The two walks are independent cursor chains, so they run side by side: at most two
  // TweetAPI timeline and mention calls in flight per request; the account's plan sets the rate limits.
  const cutoffMs = input.nowMs - X_CIRCLE_WINDOW_MS;
  const [timeline, mentions] = await Promise.all([
    walkPages(
      (cursor, budget) => gateway.userTimeline({ userId: profile.id, cursor, includeReplies: true, timeoutMs: budget.timeoutMs, scope: scopeFor(read, budget) }),
      X_CIRCLE_TIMELINE_MAX_PAGES,
      cutoffMs,
      deadlineMs,
    ),
    readMentionWindows(read, profile.username, input.nowMs, deadlineMs - X_CIRCLE_BATCH_RESERVE_MS),
  ]);
  if (timeline === null) return { ok: false, error: 'unavailable' };

  const targets = replyTargetsWithoutAvatar(profile.id, timeline, mentions ?? []);
  let users: XCircleResponse['users'] = [];
  if (targets.length > 0) {
    const batchBudget = callBudget(deadlineMs);
    if (batchBudget === null) return { ok: false, error: 'unavailable' };
    const lookup = await gateway.usersByIds({ ids: targets, timeoutMs: batchBudget.timeoutMs, scope: scopeFor(read, batchBudget) });
    if (!lookup.ok) return { ok: false, error: 'unavailable' };
    users = trimUsers(lookup.users);
  }

  return {
    ok: true,
    body: {
      part: 'all',
      owner: {
        userName: profile.username,
        name: profile.name,
        profilePicture: profile.avatarUrl,
        protected: false,
        coverPicture: profile.coverUrl,
        description: profile.bio,
        location: profile.location,
        createdAt: profile.joinedAt,
        followers: profile.followers,
        following: profile.following,
        isBlueVerified: profile.verified,
      },
      timeline,
      mentions: mentions ?? [],
      mentionsOk: mentions !== null,
      users,
    },
  };
}
