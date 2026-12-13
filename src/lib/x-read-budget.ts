import 'server-only';
import { RATE_LIMITS, rateLimit, rateLimitRemaining, tooManyRequestsResponse } from '@/lib/rate-limit';




 
export type RefreshKind = 'feeds' | 'mentions' | 'authors';

 
export type DailyLeft = { remaining: number; limit: number; resetsAt: string };

const DAILY_LIMITS = { feeds: RATE_LIMITS.feedsRefreshDaily, mentions: RATE_LIMITS.mentionsSyncDaily,
  authors: RATE_LIMITS.authorAnalysisDaily } as const;

/** Per user, per minute, for every X-reading load-more route. A human scrolling never reaches 30. */
export async function xReadMinuteRefusal(userId: string): Promise<Response | null> {
  const limit = await rateLimit(RATE_LIMITS.xReadMinute, `user:${userId}`);
  return limit.success ? null : tooManyRequestsResponse(limit);
}

function dailyKey(userId: string, now: Date): string {
  return `user:${userId}:${now.toISOString().slice(0, 10)}`;
}

function nextUtcMidnight(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

/** One refresh start per user per UTC day. The refusal names the kind and the next UTC midnight, when the count starts again. */
export async function xRefreshDailyRefusal(kind: RefreshKind, userId: string, now = new Date()): Promise<Response | null> {
  const limit = await rateLimit(DAILY_LIMITS[kind], dailyKey(userId, now));
  if (limit.success) return null;
  return Response.json({ error: 'daily_refresh_limit', kind, resetsAt: nextUtcMidnight(now) }, { status: 429, headers: { 'Cache-Control': 'private, no-store' } });
}

 
export async function xRefreshDailyLeft(kind: RefreshKind, userId: string, now = new Date()): Promise<DailyLeft> {
  const config = DAILY_LIMITS[kind];
  return { remaining: await rateLimitRemaining(config, dailyKey(userId, now)), limit: config.limit, resetsAt: nextUtcMidnight(now) };
}
