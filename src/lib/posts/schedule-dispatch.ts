/**
 * posts/schedule-dispatch.ts - the G-S6 late-dispatch decision at the executor boundary.
 *
 * `claim_due_posts` already refuses to claim a plan more than
 * SCHEDULE_LATE_DISPATCH_LIMIT_MINUTES late. This is the second half of the rule: the
 * check immediately BEFORE the first external POST, for a tick that was itself slow
 * between claim and dispatch.
 *
 * FAIL CLOSED. The decision is one transactional SQL call
 * (`guard_post_schedule_late_dispatch`), and only three provable situations authorize an
 * external attempt: there is no plan at all (a retained non-Calendar publish path), the
 * plan is scheduled and within the limit, or an attempt already began - which is G-S1's
 * unknown outcome and must be allowed to finish, never relabelled `missed_time`.
 *
 * Every other answer - a canceled plan, an already missed plan, a late plan, a lost CAS,
 * or ANY database uncertainty (error, missing row, unexpected value) - yields `hold`, and
 * the caller posts nothing. Database doubt must never authorize an irreversible POST.
 */

import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

import { logWarn } from '@/lib/log';

/** `dispatch` = proven allowed; `missed` = transitioned to NeedsAttention; `hold` = do nothing. */
export type LateDispatchDecision = 'dispatch' | 'missed' | 'hold';

const DECISIONS: Record<string, LateDispatchDecision> = {
  dispatch: 'dispatch',
  missed: 'missed',
  hold: 'hold',
};

export async function guardLateDispatch(
  admin: SupabaseClient,
  postId: string,
  now: Date,
): Promise<LateDispatchDecision> {
  const { data, error } = await admin.rpc('guard_post_schedule_late_dispatch', {
    p_post_id: postId,
    p_now: now.toISOString(),
  });
  if (error) {
    logWarn('schedule', 'late_guard_unavailable', { postId, code: error.code ?? 'unknown' });
    return 'hold';
  }
  const decision = typeof data === 'string' ? DECISIONS[data] : undefined;
  if (!decision) {
    logWarn('schedule', 'late_guard_unavailable', { postId, code: 'unexpected_decision' });
    return 'hold';
  }
  if (decision === 'missed') {
    logWarn('schedule', 'missed_time', { postId });
  }
  return decision;
}
