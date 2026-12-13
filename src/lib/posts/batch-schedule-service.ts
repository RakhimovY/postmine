


import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logEvent, logWarn } from '@/lib/log';
import {
  batchEligibility,
  type BatchConfirmInput,
  type BatchConfirmResult,
  type BatchEligibility,
  type BatchError,
  type BatchIneligibilityReason,
  type BatchPlanProposal,
  type BatchPreviewInput,
  type BatchPreviewResult,
  type BatchSlot,
} from '@/lib/composer/batch-contract';
import { loadBatchCollection } from '@/lib/composer/batch-store';
import { clearDisabledProductLink } from '@/lib/services/post-link';
import {
  allocateBatchPlan,
  rerollBatchPlan,
  validateBatchPlan,
  BatchPlanInputError,
} from '@/lib/posts/batch-plan';
import { ScheduleError, bookedInstants, requireXScheduleSend, type ScheduleScope } from '@/lib/posts/schedule-service';

/** Same scope object as the single-post path; the batch adds no second authorization model. */
export type BatchScheduleScope = ScheduleScope;

/**
 * The refusal the SQL function decided, carried as a parsed JSON `DETAIL` rather than a scraped
 * message. Postgres gives us one `P0001` per decision; PostgREST surfaces its DETAIL in `details`.
 */
type BatchRejection = {
  code: BatchError['code'];
  slotId?: string;
  reason?: BatchIneligibilityReason;
  current?: string | null;
};

type PostgrestLikeError = { message: string; details?: string | null };

/**
 * The connected X account of this workspace. The frozen batch inputs carry no `accountId`, so the
 * server resolves it - never the client. Occupancy and the commit lock are both account-scoped,
 * exactly like the single-post path: widening either to the whole workspace would silently make
 * one account's plans block another's.
 */
async function resolveBatchAccount(scope: BatchScheduleScope): Promise<string> {
  const { data, error } = await createAdminSupabase()
    .from('social_accounts').select('id,status,disconnected_at,created_at')
    .eq('workspace_id', scope.workspaceId).eq('platform', 'x')
    .is('disconnected_at', null).neq('status', 'expired')
    .order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (error) throw new Error(`batch schedule account read failed: ${error.message}`);
  if (!data) throw new ScheduleError('ACCOUNT_NOT_READY');
  return data.id as string;
}

/**
 * The SQL vocabulary that stays in the S envelope: a request precondition, not a slot verdict.
 *
 * These are the EXACT mappings `schedule-service.ts` already applies to the same three SQL
 * exceptions (`SQL_ERROR_CODES` / `SQL_ERROR_REASONS`), reason included - a missing project URL
 * keeps its own `project_url_missing` cause instead of being flattened into "an asset is not
 * ready", which is a different fact.
 */
const SCHEDULE_PRECONDITIONS: Record<string, { code: 'ACCOUNT_NOT_READY' | 'ASSET_NOT_READY'; reason?: string }> = {
  schedule_account_not_ready: { code: 'ACCOUNT_NOT_READY' },
  schedule_asset_not_ready: { code: 'ASSET_NOT_READY' },
  schedule_link_unavailable: { code: 'ASSET_NOT_READY', reason: 'project_url_missing' },
};

/**
 * Classify what the RPC answered. A DECIDED refusal carries its JSON detail; a precondition keeps
 * the S code; anything else is a real failure and must NOT be dressed up as a product verdict.
 */
function classifyRpcError(error: PostgrestLikeError): BatchRejection | 'unknown' {
  for (const [needle, precondition] of Object.entries(SCHEDULE_PRECONDITIONS)) {
    if (error.message.includes(needle)) {
      throw new ScheduleError(precondition.code, precondition.reason ? { reason: precondition.reason } : undefined);
    }
  }
  if (error.message.includes('batch_schedule_rejected') && error.details) {
    try {
      const parsed = JSON.parse(error.details) as BatchRejection;
      if (typeof parsed.code === 'string') return parsed;
    } catch {
      // A malformed detail is a contract break in our own SQL, not a user outcome.
      // The detail is our own SQL's JSON, but a malformed one is arbitrary text: the stage alone
      // says everything an operator needs (this function's contract broke), with nothing to leak.
      logWarn('batch-schedule', 'reject_detail_unparseable', {});
    }
  }
  return 'unknown';
}

function toBatchError(rejection: BatchRejection): BatchError {
  switch (rejection.code) {
    case 'stale_revision':
      return { code: 'stale_revision', slotId: rejection.slotId as string, current: rejection.current ?? null };
    case 'not_eligible':
      return {
        code: 'not_eligible',
        slotId: rejection.slotId as string,
        reason: rejection.reason as BatchIneligibilityReason,
      };
    case 'conflict':
      return { code: 'conflict', slotId: rejection.slotId as string };
    case 'no_fit':
      return { code: 'no_fit' };
    case 'unknown_result':
      return { code: 'unknown_result', actionId: '' };
    default:
      return { code: 'foreign_owner' };
  }
}



export async function previewBatchSchedule(
  scope: BatchScheduleScope,
  input: BatchPreviewInput,
  deps: { random?: () => number } = {},
): Promise<BatchPreviewResult> {
  // The account is a PRE-CONDITION of the whole request (contract r3), so it is resolved BEFORE
  // any batch-vocabulary evaluation: a workspace with no usable X account cannot plan anything,
  // and answering `foreign_owner` or `not_eligible` first would report a slot verdict for a
  // request that never had a publisher to schedule against.
  const accountId = await resolveBatchAccount(scope);

  let collection = await loadBatchCollection(scope, input.groupId);
  if (!collection) return { ok: false, error: { code: 'foreign_owner' } };
   
  // readiness check would refuse a Post whose project lost its URL. A clear moves the Post's link
  // counter, so the collection is re-read to plan against the current composite revisions.
  const cleared = await Promise.all(collection.slots
    .flatMap((slot) => (slot.postId ? [clearDisabledProductLink(scope, { id: slot.postId })] : [])));
  if (cleared.some(Boolean)) {
    collection = await loadBatchCollection(scope, input.groupId);
    if (!collection) return { ok: false, error: { code: 'foreign_owner' } };
  }

  const ineligible: BatchEligibility[] = [];
  const plannable: BatchSlot[] = [];
  for (const slot of collection.slots) {
    const eligibility = batchEligibility(slot);
    if (eligibility.eligible) plannable.push(slot);
    else ineligible.push(eligibility);
  }
  // Nothing to plan is not a plan of nothing: the collection is fully settled, skipped or still
  // generating, and the editor shows its completion/Retry state instead of Confirm.
  if (plannable.length === 0) {
    const first = ineligible[0];
    return {
      ok: false,
      error: { code: 'not_eligible', slotId: first?.slotId ?? '', reason: first?.reason ?? 'generation_pending' },
    };
  }

  // The EXISTING S per-post rules, read-only and before anything is proposed: empty text, ordered
  // asset readiness/scope, the included-link project URL, and an existing live plan. Without this
  // preview could bless a plan that confirm refuses a second later (round 1, finding 4). It
  // raises the same S errors and the same batch `conflict` the commit would.
  const readiness = await createAdminSupabase().rpc('check_composer_batch_schedule_readiness', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_group_id: input.groupId,
    p_slot_ids: plannable.map((slot) => slot.slotId),
  });
  if (readiness.error) {
    const classified = classifyRpcError(readiness.error);
    if (classified === 'unknown') throw new Error(`batch schedule readiness failed: ${readiness.error.message}`);
    return { ok: false, error: toBatchError(classified) };
  }

  const nowMs = Date.parse(input.nowUtc);
  const booked = await bookedInstants(scope, accountId, plannable.map((slot) => slot.postId as string));

  const manualAtUtc = input.manualAtUtc ?? {};
  const previous: BatchPlanProposal[] = plannable
    .filter((slot) => manualAtUtc[slot.slotId] !== undefined)
    .map((slot) => ({
      slotId: slot.slotId,
      postId: slot.postId as string,
      compositeRevision: slot.compositeRevision as string,
      proposedAtUtc: manualAtUtc[slot.slotId],
      timeZone: input.timeZone,
      manual: true,
    }));

  const planInput = {
    nowMs,
    timeZone: input.timeZone,
    slots: plannable,
    bookedInstants: booked,
    ...(deps.random ? { random: deps.random } : { random: Math.random }),
  };
  let planned;
  try {
    planned = previous.length > 0
      ? rerollBatchPlan({ ...planInput, previous })
      : allocateBatchPlan(planInput);
  } catch (error) {
    // A caller contract violation (unsupported zone, unparseable instant) is a real bug, not a
    // product verdict - except that a client-supplied manual instant reaches it, so an
    // unparseable manual time is that row's conflict rather than a 500.
    if (error instanceof BatchPlanInputError && previous.length > 0) {
      return { ok: false, error: { code: 'conflict', slotId: previous[0].slotId } };
    }
    throw error;
  }
  if (!planned.ok) return { ok: false, error: planned.error };

  // The same validator the server runs again inside the commit: one rule, two enforcement points.
  const validation = validateBatchPlan(planned.proposals, booked, nowMs);
  if (!validation.ok) return { ok: false, error: validation.error };

  logEvent('batch-schedule', 'preview', {
    groupId: input.groupId,
    planned: planned.proposals.length,
    ineligible: ineligible.length,
  });
  return { ok: true, proposals: planned.proposals, ineligible };
}



export async function confirmBatchSchedule(
  scope: BatchScheduleScope,
  input: BatchConfirmInput,
  deps: { now?: () => Date } = {},
): Promise<BatchConfirmResult> {
  requireXScheduleSend();
  const now = deps.now?.() ?? new Date();
  const { data, error } = await createAdminSupabase().rpc('confirm_composer_batch_schedule', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_group_id: input.groupId,
    p_action_id: input.actionId,
    p_proposals: input.proposals,
    p_now: now.toISOString(),
  });
  if (error) {
    const classified = classifyRpcError(error as PostgrestLikeError);
    if (classified === 'unknown') {
      // NEVER the actionId: the frozen schema accepts any 1-128 character string, so it is
      // caller-controlled free text and could carry content, an address or a token shape. The
      // groupId identifies the collection for an operator, and it is a UUID.
      logWarn('batch-schedule', 'confirm_unknown', { groupId: input.groupId });
      return { ok: false, error: { code: 'unknown_result', actionId: input.actionId } };
    }
    logEvent('batch-schedule', 'confirm_rejected', { groupId: input.groupId, code: classified.code });
    const mapped = toBatchError(classified);
    return {
      ok: false,
      error: mapped.code === 'unknown_result' ? { code: 'unknown_result', actionId: input.actionId } : mapped,
    };
  }
  const committed = data as {
    actionId: string;
    scheduled: Array<{ slotId: string; postId: string; scheduledAtUtc: string }>;
  } | null;
  // A null body from a function declared `returns jsonb` is an unacknowledged commit, not a
  // success with nothing scheduled: it is replayable, never silently reported as done.
  if (!committed) return { ok: false, error: { code: 'unknown_result', actionId: input.actionId } };
  logEvent('batch-schedule', 'confirm', {
    groupId: input.groupId,
    scheduled: committed.scheduled.length,
  });
  return { ok: true, actionId: committed.actionId, scheduled: committed.scheduled };
}
