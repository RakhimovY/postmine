


import 'server-only';

import { after } from 'next/server';

import { logEvent, logWarn } from '@/lib/log';
import { firstInstantOfLocalDate, localDateOf } from '@/lib/posts/schedule-time';
import { createAdminSupabase } from '@/lib/services/supabase';

import { refreshRange, refreshWindow, TIMELINE_RANGE_DAYS, type EligibilityGuard, type RefreshOutcome } from './collector';
import { rpc, type Admin, XAnalyticsStorageError } from './db';
import type { XAnalyticsScope } from './types';
import { refreshFollowerPreview, type FollowerPreviewOutcome } from './follower-previews';
import { followerPreviewDue } from './follower-avatars';
import { refreshAuthorMemoryDaily } from './author-memory';

const DAY_MS = 86_400_000;
/** Older-period freshness: a range refreshed within 7 days is fresh. */
export const PERIOD_FRESH_DAYS = 7;
/** Candidates read per tick (pending returns first, then the oldest window success). */
const CANDIDATE_LIMIT = 200;
/** Accounts refreshed concurrently in one batch. */
const BATCH_SIZE = 8;
/** A new batch starts only this early in the tick, so one batch fits the route's 300 s. */
const BATCH_START_BUDGET_MS = 30_000;

export interface SchedulerCandidate extends XAnalyticsScope {
  timezone: string | null;
  state: 'active' | 'paused' | 'resuming';
  pendingReturnRefresh: boolean;
  returnRequestedAt: string | null;
  lastActiveAt: string;
  inactive: boolean;
  lastSuccessAt: string | null;
  lastSuccess28At: string | null;
  /** DB clock of the candidate read; every due decision uses it. */
  dbNow: string;
}

export type Dispatch = { kind: 'return' | 'weekly' | 'daily'; days: 7 | 28; freshAfter: string };

/** First instant of the metric day `daysBack` days before the one containing `nowMs`. */
export function metricDayStart(nowMs: number, timeZone: string | null, daysBack: number): string {
  const zone = timeZone && localDateOf(nowMs, timeZone) ? timeZone : 'UTC';
  const [year, month, day] = localDateOf(nowMs, zone)!.split('-').map(Number);
  // A calendar date a zone skipped entirely has no instants: step to the previous one.
  for (let back = daysBack; back < daysBack + 3; back += 1) {
    const date = new Date(Date.UTC(year, month - 1, day - back)).toISOString().slice(0, 10);
    const start = firstInstantOfLocalDate(date, zone);
    if (start) return start;
  }
  throw new Error('x-analytics metricDayStart: no instant found');
}

/** Freshness is "success epoch newer than freshAfter", exactly the collector lease's rule. */
function freshSince(marker: string | null, freshAfter: string): boolean {
  return marker !== null && Date.parse(marker) > Date.parse(freshAfter);
}

export function decideDispatch(candidate: SchedulerCandidate): Dispatch | null {
  if (candidate.state === 'resuming' && candidate.pendingReturnRefresh) {
    const requested = candidate.returnRequestedAt ?? candidate.lastActiveAt;
    // Only a 7-day success completes a return. A 28-day success at or after the request would make
    // the 7-day request fresh under the shared-lease rule, so the return asks for a scan newer
    // than that 28-day success instead (+1 ms: markers carry microseconds, freshAfter milliseconds).
    const newest28 = candidate.lastSuccessAt !== null && candidate.lastSuccessAt === candidate.lastSuccess28At
      && Date.parse(candidate.lastSuccessAt) >= Date.parse(requested);
    const freshAfter = newest28 ? new Date(Date.parse(candidate.lastSuccessAt!) + 1).toISOString() : requested;
    return { kind: 'return', days: 7, freshAfter };
  }
  if (candidate.inactive) return null;
  const now = Date.parse(candidate.dbNow);
  const weekStart = metricDayStart(now, candidate.timezone, 6);
  if (!freshSince(candidate.lastSuccess28At, weekStart)) return { kind: 'weekly', days: 28, freshAfter: weekStart };
  const dayStart = metricDayStart(now, candidate.timezone, 0);
  if (!freshSince(candidate.lastSuccessAt, dayStart)) return { kind: 'daily', days: 7, freshAfter: dayStart };
  return null;
}

/**
 * Re-read before EVERY provider call (DB clock): 'period' = live account; 'return' = and real
 * activity within 7 days; 'scheduled' = and no pending return, so a daily/weekly dispatch read
 * before a return appeared stops before its next provider call.
 */
function eligibilityGuard(admin: Admin, scope: XAnalyticsScope, mode: 'period' | 'return' | 'scheduled'): EligibilityGuard {
  return () => rpc<boolean>(admin, 'x_analytics_scope_eligible', {
    p_workspace: scope.workspaceId, p_x: scope.xUserId, p_mode: mode,
  });
}

export async function runDispatch(admin: Admin, scope: XAnalyticsScope, dispatch: Dispatch): Promise<RefreshOutcome> {
  const outcome = await refreshWindow({
    ...scope, days: dispatch.days, freshAfter: dispatch.freshAfter,
    guard: eligibilityGuard(admin, scope, dispatch.kind === 'return' ? 'return' : 'scheduled'),
  });
  if (dispatch.kind === 'return' && (outcome.status === 'refreshed' || outcome.status === 'fresh')) {
    await rpc<boolean>(admin, 'x_analytics_complete_return', { p_workspace: scope.workspaceId, p_x: scope.xUserId });
  }
  return outcome;
}

interface CandidateRow {
  workspace_id: string; x_user_id: string; timezone: string | null; state: SchedulerCandidate['state'];
  pending_return_refresh: boolean; return_requested_at: string | null; last_active_at: string; inactive: boolean;
  last_success_at: string | null; last_success_28_at: string | null; db_now: string;
}

async function readCandidates(admin: Admin): Promise<SchedulerCandidate[]> {
  const rows = await rpc<CandidateRow[]>(admin, 'x_analytics_scheduler_candidates', { p_limit: CANDIDATE_LIMIT });
  return (rows ?? []).map((row) => ({
    workspaceId: row.workspace_id, xUserId: row.x_user_id, timezone: row.timezone, state: row.state,
    pendingReturnRefresh: row.pending_return_refresh, returnRequestedAt: row.return_requested_at,
    lastActiveAt: row.last_active_at, inactive: row.inactive, lastSuccessAt: row.last_success_at,
    lastSuccess28At: row.last_success_28_at, dbNow: row.db_now,
  }));
}



export async function readAccountCandidate(admin: Admin, scope: XAnalyticsScope, nowMs: number = Date.now()): Promise<SchedulerCandidate | null> {
  const activity = await admin.from('x_workspace_activity')
    .select('state,pending_return_refresh,return_requested_at,last_active_at')
    .eq('workspace_id', scope.workspaceId).maybeSingle();
  if (activity.error) throw new XAnalyticsStorageError('x_workspace_activity', activity.error.message);
  if (!activity.data) return null;
  const workspace = await admin.from('workspaces').select('timezone').eq('id', scope.workspaceId).maybeSingle();
  if (workspace.error) throw new XAnalyticsStorageError('workspaces', workspace.error.message);
  const coverage = await admin.from('x_collection_coverage').select('last_success_at,last_success_28_at')
    .eq('workspace_id', scope.workspaceId).eq('x_user_id', scope.xUserId).eq('job', 'window').eq('range_key', '').maybeSingle();
  if (coverage.error) throw new XAnalyticsStorageError('x_collection_coverage', coverage.error.message);
  const row = activity.data;
  const lastActiveAt = new Date(row.last_active_at).toISOString();
  return {
    workspaceId: scope.workspaceId, xUserId: scope.xUserId,
    timezone: (workspace.data?.timezone as string | null | undefined) ?? null,
    state: row.state, pendingReturnRefresh: row.pending_return_refresh,
    returnRequestedAt: row.return_requested_at === null ? null : new Date(row.return_requested_at).toISOString(),
    lastActiveAt, inactive: Date.parse(lastActiveAt) < nowMs - 7 * DAY_MS,
    lastSuccessAt: coverage.data?.last_success_at ?? null, lastSuccess28At: coverage.data?.last_success_28_at ?? null,
    dbNow: new Date(nowMs).toISOString(),
  };
}

export interface TickSummary {
  paused: number;
  dispatched: Record<Dispatch['kind'], number>;
  outcomes: Record<RefreshOutcome['status'] | 'failed', number>;
  avatars: Record<FollowerPreviewOutcome, number>;
}

/** The follower avatar observation times of the candidates' accounts, or null when that read fails (avatars are then skipped for this tick; windows never depend on them). */
async function readFollowerPreviewTimes(admin: Admin, candidates: SchedulerCandidate[]): Promise<Map<string, string> | null> {
  const workspaceIds = [...new Set(candidates.map((candidate) => candidate.workspaceId))];
  if (workspaceIds.length === 0) return new Map();
  const { data, error } = await admin.from('x_follower_previews').select('workspace_id,x_user_id,observed_at').in('workspace_id', workspaceIds);
  if (error) {
    logWarn('x-analytics', 'followers_schedule_skipped', { code: error.code ?? null });
    return null;
  }
  return new Map((data ?? []).map((row: { workspace_id: string; x_user_id: string; observed_at: string }) => [`${row.workspace_id}|${row.x_user_id}`, row.observed_at]));
}

/** One account in one tick: its due window refresh (if any), then its follower avatars (if due), which never depend on the window refresh. */
async function runAccount(admin: Admin, candidate: SchedulerCandidate, dispatch: Dispatch | null, avatarsFreshAfter: string | null): Promise<{ status: RefreshOutcome['status'] | null; avatars: FollowerPreviewOutcome | null }> {
  const scope = { workspaceId: candidate.workspaceId, xUserId: candidate.xUserId };
  const status = dispatch ? (await runDispatch(admin, scope, dispatch)).status : null;
  // The posts are current only after a fresh or refreshed window: merge the new ones into the author memory.
  if (status === 'fresh' || status === 'refreshed') {
    await refreshAuthorMemoryDaily(admin, scope, metricDayStart(Date.now(), candidate.timezone, 0));
  }
  if (avatarsFreshAfter === null) return { status, avatars: null };
  const avatars = await refreshFollowerPreview({ admin, scope, freshAfter: avatarsFreshAfter,
    guard: eligibilityGuard(admin, scope, candidate.pendingReturnRefresh ? 'return' : 'scheduled') })
    .catch((error: unknown) => {
      logWarn('x-analytics', 'followers_failed', { workspaceId: scope.workspaceId, error: error instanceof Error ? error.name : 'unknown' });
      return 'failed' as const;
    });
  return { status, avatars };
}

/** One cron tick: persist pauses, then per account (in bounded concurrent batches) its due window refresh and its due follower avatars. */
export async function runSchedulerTick(): Promise<TickSummary> {
  const started = Date.now();
  const admin = createAdminSupabase();
  const paused = await rpc<number>(admin, 'x_analytics_pause_inactive', {});
  const candidates = await readCandidates(admin);
  const observed = await readFollowerPreviewTimes(admin, candidates);
  const work = candidates.map((candidate) => {
    const dayStart = metricDayStart(Date.parse(candidate.dbNow), candidate.timezone, 0);
    const observedAt = observed?.get(`${candidate.workspaceId}|${candidate.xUserId}`) ?? null;
    const avatarsDue = observed !== null && followerPreviewDue({ inactive: candidate.inactive, observedAt, metricDayStart: dayStart });
    return { candidate, dispatch: decideDispatch(candidate), avatarsFreshAfter: avatarsDue ? dayStart : null };
  }).filter((entry) => entry.dispatch !== null || entry.avatarsFreshAfter !== null);

  const summary: TickSummary = {
    paused,
    dispatched: { return: 0, weekly: 0, daily: 0 },
    outcomes: { fresh: 0, refreshed: 0, busy: 0, suspended: 0, unavailable: 0, failed: 0 },
    avatars: { stored: 0, fresh: 0, attempted: 0, no_handle: 0, suspended: 0, failed: 0 },
  };
  for (let index = 0; index < work.length; index += BATCH_SIZE) {
    if (index > 0 && Date.now() - started > BATCH_START_BUDGET_MS) break;
    const batch = work.slice(index, index + BATCH_SIZE);
    const settled = await Promise.allSettled(batch.map(({ candidate, dispatch, avatarsFreshAfter }) => {
      if (dispatch) summary.dispatched[dispatch.kind] += 1;
      return runAccount(admin, candidate, dispatch, avatarsFreshAfter);
    }));
    settled.forEach((result, position) => {
      if (result.status === 'fulfilled') {
        if (result.value.status !== null) summary.outcomes[result.value.status] += 1;
        if (result.value.avatars !== null) summary.avatars[result.value.avatars] += 1;
        return;
      }
      summary.outcomes.failed += 1;
      const { candidate, dispatch } = batch[position]!;
      logWarn('x-analytics', 'schedule_failed', {
        workspaceId: candidate.workspaceId,
        kind: dispatch?.kind ?? 'followers',
        error: result.reason instanceof XAnalyticsStorageError ? result.reason.fn : result.reason instanceof Error ? result.reason.name : 'unknown',
      });
    });
  }
  const dispatched = summary.dispatched.return + summary.dispatched.weekly + summary.dispatched.daily;
  if (dispatched > 0 || paused > 0) {
    logEvent('x-analytics', 'schedule_tick', { paused, ...summary.dispatched, ...summary.outcomes });
  }
  return summary;
}

/** The live X id of a workspace, or null when no X account with a numeric id is connected. */
export async function liveXUserId(admin: Admin, workspaceId: string): Promise<string | null> {
  const { data, error } = await admin
    .from('social_accounts')
    .select('meta')
    .eq('workspace_id', workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .limit(1);
  if (error) throw new XAnalyticsStorageError('social_accounts', error.message);
  const xUserId = (data?.[0]?.meta as { xUserId?: unknown } | undefined)?.xUserId;
  return typeof xUserId === 'string' && /^[0-9]+$/.test(xUserId) ? xUserId : null;
}

/**
 * The return path of the ONE activity write that started a return: the 7-day refresh of the
 * workspace's live X account runs after the response. A crash before or during it is recovered
 * by cron (the pending intent, with or without a saved cursor).
 */
export async function launchReturnRefresh(workspaceId: string, returnRequestedAt: string): Promise<boolean> {
  const admin = createAdminSupabase();
  const xUserId = await liveXUserId(admin, workspaceId);
  if (xUserId === null) return false;
  const scope = { workspaceId, xUserId };
  after(async () => {
    try {
      await runDispatch(admin, scope, { kind: 'return', days: 7, freshAfter: returnRequestedAt });
    } catch (error) {
      logWarn('x-analytics', 'return_refresh_failed', { workspaceId, error: error instanceof Error ? error.name : 'unknown' });
    }
  });
  return true;
}



export function requestPeriodFreshness(input: XAnalyticsScope & { from: string; to: string }): 'requested' | 'scheduled_window' {
  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  if (Number.isNaN(from) || Number.isNaN(to) || from >= to) throw new Error('x-analytics requestPeriodFreshness: invalid input');
  const now = Date.now();
  if (from >= now - TIMELINE_RANGE_DAYS * DAY_MS) return 'scheduled_window';
  const scope = { workspaceId: input.workspaceId, xUserId: input.xUserId };
  const freshAfter = new Date(now - PERIOD_FRESH_DAYS * DAY_MS).toISOString();
  after(async () => {
    try {
      const admin = createAdminSupabase();
      await refreshRange({
        ...scope, from: new Date(from).toISOString(), to: new Date(to).toISOString(), freshAfter,
        guard: eligibilityGuard(admin, scope, 'period'),
      });
    } catch (error) {
      logWarn('x-analytics', 'period_refresh_failed', { workspaceId: scope.workspaceId, error: error instanceof Error ? error.name : 'unknown' });
    }
  });
  return 'requested';
}
