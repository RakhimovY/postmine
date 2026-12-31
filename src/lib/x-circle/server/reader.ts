


import 'server-only';

import { randomUUID } from 'node:crypto';
import { xGateway, type XGateway } from '@/lib/x-gateway';
import type { XScope } from '@/lib/x-gateway/ledger';
import type { XResult } from '@/lib/x-gateway/reads';
import type { TwitterApiPage } from '@/lib/x-gateway/types';
import { X_WIRE_TIMEOUT_MS } from '@/lib/x-gateway/types';
import { extractApi } from '@/lib/x-circle/extract';
import { scoreCircle } from '@/lib/x-circle/score';

import {
  trimTweets,
  trimUsers,
  type XCirclePart,
  type XCircleResponse,
  type XCircleTweet,
  type XCircleUser,
} from './trim';

export const X_CIRCLE_WINDOW_MS = 120 * 24 * 60 * 60 * 1000;
export const X_CIRCLE_TIMELINE_MAX_PAGES = 10;
/** TweetAPI allows 10 searches a minute per account. */
export const X_CIRCLE_MENTIONS_MAX_PAGES = 5;
/**
 * Request-wide provider budget inside the route's 60 s maxDuration: every provider call's
 * timeout is min(pinned per-call timeout, time left), so the reader always settles a typed
 * result with ~10 s to spare for the response.
 */
export const X_CIRCLE_DEADLINE_MS = 50_000;
/** In `all`, the mention walk leaves this much of the budget for the one batch lookup. */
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
 * Walk one paged read until `untilMs`. Returns the in-window trimmed rows. When a page fails
 * or the time runs out before the walk ends, returns null, or with `keepPartial` the rows of
 * the pages already read (null only if there are none). The age stop reads the RAW createdAt,
 * so rows too old for the window end the walk even when they are too malformed to be returned.
 */
async function walkPages(
  fetchPage: (cursor: string | undefined, budget: CallBudget) => Promise<XResult<TwitterApiPage>>,
  maxPages: number,
  cutoffMs: number,
  untilMs: number,
  keepPartial = false,
): Promise<XCircleTweet[] | null> {
  const rows: XCircleTweet[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const budget = callBudget(untilMs);
    const page = budget && await fetchPage(cursor, budget);
    if (!page?.ok) return keepPartial && pageIndex > 0 ? rows : null;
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

/** Gateway scope of one provider call: anonymous (no user/workspace), one attempt, no cache, bounded by its budget. */
function scopeFor(read: XCircleRead, budget: CallBudget): XScope {
  return { feature: 'x_circle', scopeId: read.scopeId, userId: null, workspaceId: null, deadlineAtMs: budget.deadlineAtMs, maxAttempts: 1, boundedWaits: true };
}

/**
 * One Latest search over the whole window, newest first, one page at a time: TweetAPI refuses
 * parallel searches. A refused page gets the gateway's one retry anywhere before `untilMs`.
 */
function readMentions(read: XCircleRead, userName: string, nowMs: number, untilMs: number): Promise<XCircleTweet[] | null> {
  const cutoffMs = nowMs - X_CIRCLE_WINDOW_MS;
  return walkPages(
    (cursor, budget) => read.gateway.userMentions({ userName, sinceTime: cutoffMs / 1000, untilTime: nowMs / 1000, cursor, timeoutMs: budget.timeoutMs, scope: { ...scopeFor(read, budget), deadlineAtMs: untilMs, maxAttempts: 2 } }),
    X_CIRCLE_MENTIONS_MAX_PAGES,
    cutoffMs,
    untilMs,
    true,
  );
}

/** One batch lookup of people's profiles (at most `usersByIds.batchLimit` ids); null when it could not be made or failed. */
async function readUsers(read: XCircleRead, ids: readonly string[], untilMs: number): Promise<XCircleUser[] | null> {
  const budget = callBudget(untilMs);
  if (budget === null) return null;
  const lookup = await read.gateway.usersByIds({ ids, timeoutMs: budget.timeoutMs, scope: scopeFor(read, budget) });
  return lookup.ok ? trimUsers(lookup.users) : null;
}

/** The photos the browser asks for when FxTwitter gave none. */
export function readXCircleAvatars(ids: readonly string[], nowMs: number, gateway: XCircleRead['gateway'] = xGateway): Promise<XCircleUser[] | null> {
  return readUsers({ gateway, scopeId: randomUUID() }, ids, nowMs + X_CIRCLE_DEADLINE_MS);
}

export async function readXCircle(input: {
  handle: string;
  part: XCirclePart;
  nowMs: number;
}, gateway: XCircleRead['gateway'] = xGateway): Promise<XCircleReadResult> {
  const read: XCircleRead = { gateway, scopeId: randomUUID() };
  const deadlineMs = input.nowMs + X_CIRCLE_DEADLINE_MS;
  if (input.part === 'mentions') {
    const mentions = await readMentions(read, input.handle, input.nowMs, deadlineMs);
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
    readMentions(read, profile.username, input.nowMs, deadlineMs - X_CIRCLE_BATCH_RESERVE_MS),
  ]);
  if (timeline === null) return { ok: false, error: 'unavailable' };

  // The ranking the browser will draw, so the one batch lookup asks for exactly its people with no photo.
  const ids = scoreCircle(extractApi(profile.username, timeline, mentions ?? []), input.nowMs / 1000)
    .flatMap((member) => (!member.avatar && member.id ? [member.id] : []));
  // A failed lookup costs only photos: the people keep their letters.
  const users = ids.length ? await readUsers(read, ids, deadlineMs) ?? [] : [];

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
