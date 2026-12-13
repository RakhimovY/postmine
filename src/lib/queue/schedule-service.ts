import 'server-only';
import { createHash } from 'node:crypto';
import { logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import type { ScheduleScope } from '@/lib/posts/schedule-service';
import { slotLabel } from '@/lib/composer-drafts/mapping';
import type { PutQueueScheduleRequest, PutQueueScheduleResponse, QueueSchedule, SlotsResponse } from './contract';
import { expandSlots, planReflow, QueueScheduleError, scheduleRowsEqual, validateSchedule, type ReflowAssignment, type ReflowPlan } from './schedule-model';

export async function readQueueSchedule(scope: ScheduleScope, accountId: string): Promise<QueueSchedule | null> {
  const { data, error } = await createAdminSupabase().from('queue_schedules').select('rows,time_zone,revision')
    .eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId)
    .eq('account_id', accountId).maybeSingle();
  if (error) throw new Error(`queue schedule read failed: ${error.message}`);
  return data ? { rows: data.rows, timeZone: data.time_zone, revision: data.revision } as QueueSchedule : null;
}

export async function readQueueSlots(scope: ScheduleScope, accountId: string, fromUtc: string, toUtc: string): Promise<SlotsResponse> {
  const schedule = await readQueueSchedule(scope, accountId);
  return { slots: schedule ? expandSlots(schedule.rows, schedule.timeZone, fromUtc, toUtc)
    .map((at) => ({ at, label: slotLabel(at, schedule.timeZone) })) : [] };
}

/** Rows per canonical Scheduled page and per `in (...)` read: every scheduled instant is read, the pages only bound each request. */
const BOOKED_PAGE = 500;
const BOOKED_CHUNK = 200;

/** The Scheduled tab's canonical ids, every page of them (`list_composer_entries`, the same set the Queue list walks). */
async function scheduledIds(scope: ScheduleScope): Promise<string[]> {
  const admin = createAdminSupabase();
  const ids: string[] = [];
  for (let offset = 0; ; offset += BOOKED_PAGE) {
    const { data, error } = await admin.rpc('list_composer_entries', {
      p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId,
      p_tab: 'scheduled', p_offset: offset, p_limit: BOOKED_PAGE,
    });
    if (error) throw new Error(`queue bookings read failed: ${error.message}`);
    const page = (data as { ids?: string[] } | null)?.ids ?? [];
    ids.push(...page);
    if (page.length < BOOKED_PAGE) return ids;
  }
}

/**
 * Every Scheduled instant, each at the instant `toEntry` shows (a live schedule plan wins over `posts.scheduled_at`).
 * Keeps the skeleton's booked rows exact at first paint, with no cap: the set is read in full.
 */
export async function readQueueBookedAt(scope: ScheduleScope): Promise<string[]> {
  const admin = createAdminSupabase();
  const ids = await scheduledIds(scope);
  const instants: string[] = [];
  for (let start = 0; start < ids.length; start += BOOKED_CHUNK) {
    const chunk = ids.slice(start, start + BOOKED_CHUNK);
    const [posts, plans] = await Promise.all([
      admin.from('posts').select('id,scheduled_at').eq('author_id', scope.userId).eq('workspace_id', scope.workspaceId)
        .eq('project_id', scope.projectId).in('id', chunk),
      admin.from('post_schedule_plans').select('post_id,instant_utc,lifecycle').eq('user_id', scope.userId).in('post_id', chunk),
    ]);
    if (posts.error || plans.error) throw new Error('queue bookings read failed');
    const livePlanAt = new Map<string, string>();
    for (const plan of (plans.data ?? []) as { post_id: string; instant_utc: string; lifecycle: string }[]) {
      if (plan.lifecycle !== 'canceled') livePlanAt.set(plan.post_id, plan.instant_utc);
    }
    for (const post of (posts.data ?? []) as { id: string; scheduled_at: string | null }[]) {
      const at = livePlanAt.get(post.id) ?? post.scheduled_at;
      if (at) instants.push(new Date(at).toISOString());
    }
  }
  return instants;
}

 
export function queueSeed(accountId: string): string {
  return createHash('sha256').update(`queue-seed:${accountId}`).digest('hex').slice(0, 16);
}



export async function planQueueReflow(
  scope: ScheduleScope, accountId: string, previous: QueueSchedule | null,
  next: { rows: QueueSchedule['rows']; timeZone: string }, now: string,
): Promise<{ fingerprint: ReflowPlan[]; assignments: ReflowAssignment[] }> {
  let fingerprint: ReflowPlan[] = [];
  if (previous && !scheduleRowsEqual(previous.rows, next.rows) && next.rows.length > 0) {
    const snapshot = await createAdminSupabase().rpc('read_queue_account_snapshot', {
      p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId, p_account_id: accountId,
    });
    if (snapshot.error) throw new Error(`queue occupancy read failed: ${snapshot.error.message}`);
    fingerprint = snapshot.data as ReflowPlan[];
  }
  return { fingerprint, assignments: planReflow({ previous, next, plans: fingerprint, now }) };
}

/** Planning is advisory. SQL re-derives eligibility and compares the whole account snapshot. */
export async function putQueueSchedule(
  scope: ScheduleScope, accountId: string, request: PutQueueScheduleRequest,
  deps: { now: () => Date } = { now: () => new Date() },
): Promise<PutQueueScheduleResponse> {
  const started = performance.now();
  const rows = validateSchedule(request.rows, request.timeZone);
  const previous = await readQueueSchedule(scope, accountId);
  if ((previous?.revision ?? 0) !== request.expectedRevision) throw new QueueScheduleError('schedule_revision_conflict', 409);
  const now = deps.now().toISOString();
  const admin = createAdminSupabase();
  const { fingerprint, assignments } = await planQueueReflow(scope, accountId, previous, { rows, timeZone: request.timeZone }, now);
  const rpcStarted = performance.now();
  const { data, error } = await admin.rpc('put_queue_schedule', {
    p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId, p_account_id: accountId,
    p_rows: rows, p_time_zone: request.timeZone, p_expected_revision: request.expectedRevision,
    p_fingerprint: fingerprint, p_assignments: assignments, p_now: now,
  });
  const rpc = Math.round(performance.now() - rpcStarted);
  const total = () => Math.round(performance.now() - started);
  if (error) {
    // A failed RPC has no SQL timings and no message is logged: only the SQLSTATE, rpc and total time.
    logWarn('queue-save', 'put', { outcome: error.code ?? 'unknown', rpc, total: total() });
    // Lock timeout (55P03) or statement timeout (57014): the save is retryable, nothing was committed.
    if (error.code === '55P03' || error.code === '57014') throw new QueueScheduleError('schedule_busy', 503);
    if (['schedule_invalid_timezone', 'schedule_invalid_rows', 'schedule_invalid_time', 'schedule_duplicate_time', 'schedule_invalid_days', 'schedule_gap'].includes(error.message)) {
      throw new QueueScheduleError(error.message);
    }
    if (['schedule_revision_conflict', 'queue_reflow_stale', 'schedule_claimed', 'schedule_slot_conflict', 'schedule_stale_preview',
      'schedule_asset_not_ready', 'schedule_account_not_ready', 'schedule_link_unavailable', 'schedule_not_mutable',
      'schedule_outcome_unknown', 'schedule_action_conflict'].includes(error.message)) {
      throw new QueueScheduleError(error.message, 409);
    }
    throw new Error(`queue schedule commit failed: ${error.message}`);
  }
  const ids = { userId: scope.userId, workspaceId: scope.workspaceId, accountId };
  if (data?.refused) {
    const refusedTimings = data.timings as Record<string, number> | undefined;
    logEvent('queue-save', 'put', { ...ids, outcome: String(data.refused), ...refusedTimings, rpc, total: total() });
    throw new QueueScheduleError('queue_reflow_stale', 409);
  }
  // `timings` is the SQL phase clock of put_queue_schedule; it is logged here and never reaches the route.
  const { timings, ...response } = data as PutQueueScheduleResponse & { timings?: Record<string, number> };
  logEvent('queue-save', 'put', { ...ids, outcome: 'ok', ...timings, rpc, total: total() });
  return response;
}
