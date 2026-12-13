


import { expectedContentSteps } from '@/lib/publish-core';
import { xExpectsReply } from '@/lib/platforms/x/links';
import { productLinkReplyWithheld, withoutProductLink } from '@/lib/platforms/x/product-link';
import { productLinkEnabled } from '@/lib/dashboard-flags';
import type { StepKind, PublishedStep, TargetPayload } from '@/lib/platforms/types';
import {
  type LinkChoice,
  type OrderedAsset,
  type PlanAction,
  type PlanOutcome,
  type PlanReason,
  type PlanRetryability,
  type PlanStatus,
  type PlanView,
  type PublicationIntent,
  type InputLocal,
  type AutoConstraints,
  type OrderedAssetInput,
} from '@/lib/posts/schedule-wire';

/** `post_schedule_plans` as this module reads it. */
export type SchedulePlanRow = {
  id: string;
  post_id: string;
  user_id: string;
  workspace_id: string;
  project_id: string;
  account_id: string;
  plan_revision: number;
  approved_revision: number;
  approved_media_revision: number;
  approved_link_revision: number;
  instant_utc: string;
  display_timezone: string;
  input_local: InputLocal | null;
  auto_constraints: AutoConstraints | null;
  content: string;
  ordered_assets: OrderedAssetInput[];
  publication_intent: PublicationIntent;
  link_choice: LinkChoice;
  payload: TargetPayload;
  preview_digest: string;
  lifecycle: 'scheduled' | 'canceled' | 'missed';
  working_revision: number | null;
  working_content: string | null;
};

export type SchedulePostRow = {
  id: string;
  status: string;
  draft_revision: number | null;
  media_revision: number;
  product_link_revision: number;
  source_text: string | null;
};

export type ScheduleTargetRow = {
  id: string;
  account_id: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  segment_state: PublishedStep[] | null;
  dispatch_state: { kind: StepKind; index: number } | null;
  remote_post_id: string | null;
  permalink: string | null;
  published_at: string | null;
};

export type SegmentOutcomeState = 'not_attempted' | 'confirmed_sent' | 'confirmed_not_sent' | 'unknown';

export type SegmentOutcome = {
  kind: StepKind;
  index: number;
  state: SegmentOutcomeState;
  externalId: string | null;
};

/**
 * Error codes that are ONLY written on a path with no external side effect: a rejected
 * create call (the adapter clears `dispatch_state` before rethrowing these), a fast-fail
 * before any attempt, or a readiness/billing skip.
 *
 * MUST stay identical to `private.post_schedule_proven_not_sent_code()` in
 * `20260909120000_post_schedule_plans.sql`: the projection promises an action and that SQL
 * predicate permits it, so a divergence would advertise a mutation the database rejects.
 * The DB suite proves the parity by executing every advertised action through its route.
 */
const PROVEN_NOT_SENT_ERROR_CODES: Record<string, true> = {
  validation: true,
  rate_limited: true,
  account_disconnected: true,
  account_expired: true,
  billing: true,
  x_auth: true,
  x_bad_request: true,
  x_duplicate: true,
  x_rate_limited: true,
  x_media_capability_missing: true,
  native_quota_exhausted: true,
};

/**
 * A terminal failure whose code PROVES no external request took effect, with no persisted
 * step and no unresolved dispatch marker. This is the only shape that may be cancelled,
 * rescheduled, applied or retried after a failed dispatch.
 */
export function isSafePreDispatchFailure(target: ScheduleTargetRow | null): boolean {
  if (!target || (target.status !== 'failed' && target.status !== 'skipped')) return false;
  if (target.dispatch_state !== null) return false;
  if ((target.segment_state ?? []).length > 0) return false;
  return Boolean(target.error_code && PROVEN_NOT_SENT_ERROR_CODES[target.error_code]);
}

/** The full approved step plan, including the trailing link/first-comment reply. */
export function approvedSegments(payload: TargetPayload): Array<{ kind: StepKind; index: number }> {
  const content = expectedContentSteps(payload, 'x');
  return xExpectsReply(payload)
    ? [...content, { kind: 'first_comment' as StepKind, index: 0 }]
    : content;
}

/** Per-segment delivery evidence for one target. */
export function segmentOutcomes(
  payload: TargetPayload,
  target: ScheduleTargetRow | null,
): SegmentOutcome[] {
  const completed = target?.segment_state ?? [];
  const terminal = target ? ['failed', 'skipped', 'published'].includes(target.status) : false;
  const durableUnknown = target?.error_code === 'publish_outcome_unknown';
  const provenNotSent = Boolean(target?.error_code && PROVEN_NOT_SENT_ERROR_CODES[target.error_code]);
  // A confirmed rejection of the trailing reply: publish-core terminates the target as
  // `published` with this exact marker, which PROVES the root is live and the reply is not.
  const replyRejected = target?.status === 'published' && target.error_code === 'first_comment_failed';
  return approvedSegments(payload).map((step) => {
    const sent = completed.find((done) => done.kind === step.kind && done.index === step.index);
    if (sent) {
      return { ...step, state: 'confirmed_sent' as SegmentOutcomeState, externalId: sent.remotePostId ?? null };
    }
    const dispatching = target?.dispatch_state
      && target.dispatch_state.kind === step.kind
      && target.dispatch_state.index === step.index;
    if (dispatching || durableUnknown) return { ...step, state: 'unknown', externalId: null };
    if (replyRejected && step.kind === 'first_comment') {
      return { ...step, state: 'confirmed_not_sent', externalId: null };
    }
    if (terminal && provenNotSent) return { ...step, state: 'confirmed_not_sent', externalId: null };
    // FAIL CLOSED: a terminal failure whose code does not prove "no request" leaves the
    // outcome unknown rather than claiming the segment was never attempted.
    if (terminal && target?.status !== 'published') return { ...step, state: 'unknown', externalId: null };
    return { ...step, state: 'not_attempted', externalId: null };
  });
}

type Derived = {
  status: PlanStatus;
  outcome: PlanOutcome;
  retryability: PlanRetryability;
  reason: PlanReason;
  actions: PlanAction[];
};

function derive(
  plan: SchedulePlanRow,
  post: SchedulePostRow,
  target: ScheduleTargetRow | null,
  outcomes: SegmentOutcome[],
  accountReason: Extract<
    PlanReason,
    'account_not_ready' | 'account_identity_unproven' | 'different_x_account'
  > | null,
  recoveryAccountId: string | null,
  now: number,
): Derived {
  // Apply re-approves the plan for its EXISTING time, and the server refuses a past
  // instant, so it is advertised only while that instant is still in the future. A
  // dispatch failure happens at or after the scheduled moment, so this is the difference
   
  const applicable = plan.working_revision !== null && Date.parse(plan.instant_utc) > now;
  if (plan.lifecycle === 'canceled') {
    return { status: 'Draft', outcome: 'known', retryability: 'none', reason: 'none', actions: [] };
  }
  const anyUnknown = outcomes.some((segment) => segment.state === 'unknown');
  const anySent = outcomes.some((segment) => segment.state === 'confirmed_sent');
  const working: PlanAction[] = ['editWorking'];

  const accountRecovery: PlanAction[] = accountReason === 'account_not_ready'
    ? [recoveryAccountId ? 'recoverAccount' : 'reconnect']
    : [];
  const partial: Derived = {
    status: 'NeedsAttention',
    outcome: 'known',
    retryability: 'safeRemaining',
    reason: 'partial',
    // G-S1: a partial publication allows sending ONLY the remaining segments - never
    // Cancel, Reschedule or Apply of the whole Post, and never an edit that can never
    // be applied.
    actions: ['retryRemaining', 'checkStatus', 'openExternal'],
  };

  if (target?.status === 'published') {
    // A confirmed rejection of the trailing link/first-comment reply is NOT a clean
    // publication: the root is live, the reply provably is not, so the card offers
    // "send the remaining" instead of a false Published.
    if (target.error_code === 'first_comment_failed') {
      return { ...partial, actions: [...partial.actions, 'use'] };
    }
    // A confirmed publication is terminal: no drag, no reschedule, only reuse.
    return {
      status: 'Published',
      outcome: 'known',
      retryability: 'none',
      reason: 'none',
      actions: ['use', 'openExternal'],
    };
  }
  if (target?.status === 'failed' && target.error_code === 'native_quota_exhausted' && target.dispatch_state === null) {
    return {
      status: 'NeedsAttention', outcome: 'known',
      retryability: anySent ? 'safeRemaining' : 'safePreDispatch',
      reason: 'native_quota_exhausted',
      actions: anySent ? ['retryRemaining', 'checkStatus', 'openExternal'] : ['retry', 'checkStatus'],
    };
  }
  if (anyUnknown) {
    return {
      status: 'NeedsAttention',
      outcome: 'unknown',
      retryability: 'reconcileOnly',
      reason: 'outcome_unknown',
      actions: [...working, 'checkStatus', 'openExternal'],
    };
  }
  // A CONFIRMED terminal target outcome outranks the Post's transient `publishing` flag:
  // a proven delivery failure is never presented as "still sending".
  if (target && (target.status === 'failed' || target.status === 'skipped')) {
    if (anySent) return partial;
    // Every action below is permitted by `private.assert_post_schedule_mutable` for exactly
    // this evidence shape, so nothing advertised here is rejected by the mutation SQL.
    const safe = isSafePreDispatchFailure(target);
    if (safe && accountReason) {
      return {
        status: 'NeedsAttention',
        outcome: 'known',
        retryability: 'safePreDispatch',
        reason: accountReason,
        actions: applicable
          ? [...working, ...accountRecovery, 'apply', 'cancel', 'reschedule', 'checkStatus']
          : [...working, ...accountRecovery, 'cancel', 'reschedule', 'checkStatus'],
      };
    }
    const capabilityRefusal = target.error_code === 'x_media_capability_missing';
    return {
      status: 'NeedsAttention',
      outcome: 'known',
      retryability: safe ? 'safePreDispatch' : 'reconcileOnly',
      reason: safe
        ? (capabilityRefusal ? 'media_permission_required' : 'delivery_failed')
        : 'outcome_unknown',
      actions: safe
        ? (applicable
          ? [...working, 'retry', 'apply', 'cancel', 'reschedule', 'checkStatus']
          // The time has passed: a new time (reschedule) or an explicit publish is the
          // honest offer, per G-S7's expired-time rule.
          : [...working, 'retry', 'cancel', 'reschedule', 'checkStatus'])
        : [...working, 'checkStatus', 'openExternal'],
    };
  }
  if (post.status === 'publishing') {
    return {
      status: 'Publishing',
      outcome: 'known',
      retryability: 'none',
      reason: 'none',
      actions: [...working, 'checkStatus'],
    };
  }
  if (accountReason) {
    return {
      status: 'NeedsAttention',
      outcome: 'known',
      retryability: 'none',
      reason: accountReason,
      actions: applicable
        ? [...working, ...accountRecovery, 'apply', 'cancel', 'reschedule']
        : [...working, ...accountRecovery, 'cancel', 'reschedule'],
    };
  }
  if (plan.lifecycle === 'missed') {
    // G-S6: no automatic catch-up. A new time, or explicit consent to publish now.
    return {
      status: 'NeedsAttention',
      outcome: 'known',
      retryability: 'none',
      reason: 'missed_time',
      actions: [...working, 'cancel', 'reschedule', 'publishNow'],
    };
  }
  if (post.status === 'scheduled') {
    // r10: an unclaimed approved plan may be dispatched immediately by explicit consent.
    // `publishNow` is never offered for unknown/Publishing/partial/Published - each of
    // those returns above, before this branch.
    return {
      status: 'Scheduled',
      outcome: 'known',
      retryability: 'none',
      reason: 'none',
      actions: applicable
        ? [...working, 'apply', 'cancel', 'reschedule', 'publishNow']
        : [...working, 'cancel', 'reschedule', 'publishNow'],
    };
  }
  return { status: 'Draft', outcome: 'known', retryability: 'none', reason: 'none', actions: [] };
}

/** `https://x.com/<handle>` - the fallback when no permalink was captured. */
function accountProfileUrl(accountRef: string): string {
  return `https://x.com/${accountRef.replace(/^@/, '')}`;
}

/**
 * Project one plan. `assets` is the owner-scoped signed projection minted by the caller;
 * it is presentation-only and deliberately NOT part of `previewDigest`, so a rotating
 * signed URL can never invalidate a valid preview.
 */
export function projectPlanView(input: {
  plan: SchedulePlanRow;
  post: SchedulePostRow;
  target: ScheduleTargetRow | null;
  accountRef: string;
  accountReason: Extract<
    PlanReason,
    'account_not_ready' | 'account_identity_unproven' | 'different_x_account'
  > | null;
  recoveryAccountId: string | null;
  assets: OrderedAsset[];
  /** Injectable clock; `apply` is only advertised while the approved instant is future. */
  now?: Date;
}): PlanView {
   
  // publish: no product-link reply step and no link URL. A reply the adapter already withheld (its
  // recorded step has no remote id) stays unsent after the flag is turned back on, so the plan
  // keeps projecting the one post that went out. The stored plan row is untouched.
  const linkShown = productLinkEnabled() && !productLinkReplyWithheld(input.target?.segment_state);
  const outcomes = segmentOutcomes(linkShown ? input.plan.payload : withoutProductLink(input.plan.payload), input.target);
  const derived = derive(
    input.plan,
    input.post,
    input.target,
    outcomes,
    input.accountReason,
    input.recoveryAccountId,
    (input.now ?? new Date()).getTime(),
  );
  return {
    planId: input.plan.id,
    planRevision: input.plan.plan_revision,
    postId: input.plan.post_id,
    approvedRevision: input.plan.approved_revision,
    workingRevision: input.plan.working_revision,
    accountId: input.plan.account_id,
    recoveryAccountId: input.recoveryAccountId,
    content: input.plan.content,
    orderedAssets: input.assets,
    publicationIntent: input.plan.publication_intent,
    linkChoice: linkShown ? input.plan.link_choice : { kind: 'none' },
    instantUtc: new Date(input.plan.instant_utc).toISOString(),
    displayTimezone: input.plan.display_timezone,
    status: derived.status,
    outcome: derived.outcome,
    retryability: derived.retryability,
    reason: derived.reason,
    allowedActions: derived.actions,
    previewDigest: input.plan.preview_digest,
    externalUrl: derived.actions.includes('openExternal') || derived.status === 'Published'
      ? input.target?.permalink ?? accountProfileUrl(input.accountRef)
      : null,
    workingContent: input.plan.working_content,
  };
}
