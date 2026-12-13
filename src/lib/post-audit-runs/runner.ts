


import 'server-only';

import { after } from 'next/server';

import { logEvent, logWarn } from '@/lib/log';
import { TYPESAFE_PINNED_MODEL } from '@/lib/jev';
import {
  evaluateBatchWithProvider,
  needsSingleCallFallback,
  planEvaluationBatches,
} from '@/lib/jev/batch-evaluation';
import { isBatchDecisionProvider } from '@/lib/jev/provider';
import type {
  BatchDecisionProvider,
  BatchDecisionResult,
  DecisionCallResult,
  DecisionProvider,
} from '@/lib/jev/provider';
import { EditorialEvaluator } from '@/lib/jev/evaluator';
import { ROAST_BINARY_RUBRIC } from '@/lib/jev/roast-binary-rubric';
import { ROAST_POLICY_VERSION, roastBinaryPolicy, type RoastOutcome } from '@/lib/jev/roast-policy';
import type { JevEnvelope } from '@/lib/jev/types';
import type { PublicAuditPost } from '@/lib/post-audit/public-audit-reader';

import { POST_AUDIT_RESULT_VERSION, POST_AUDIT_RUN_DEFAULTS } from './defaults';
import type { PostAuditDeps, RunEvaluationProvider } from './deps';
import { LIVE_ADMISSION_RESERVATION, readLiveCapConfig } from './live-cap';
import { resolveExecutionProviderMode } from './mode';
import { selectEligibleTextPosts } from './selection';
import { projectReaderFailure, projectSnapshotPosts, projectSnapshotProfile } from './snapshot';
import {
  appendEvent,
  applyDeferredPosts,
  cancelRun,
  checkpointPostDone,
  checkpointPostFailed,
  markBatchFallback,
  checkpointReader,
  claimRuns,
  createLiveRunAdmitted,
  createRunIdempotent,
  finalizeRun,
  getRunById,
  listRunPosts,
  reconcileOrphanReservations,
  releaseLease,
  reservePostEvaluation,
  reserveReaderCredits,
  touchLease,
} from './store';
import type { LiveRunRefusalReason } from './store';
import { bigintOf, fenceTokenOf, isTerminalRunStatus, postBatchFallbackOf, postDeferralsOf } from './types';
import type {
  PostAuditEventType,
  PostAuditPostRow,
  PostAuditRunProviderMode,
  PostAuditRunRow,
  PostBatchFallback,
} from './types';

export type DriveOutcome =
  | 'not_claimable'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'advanced'
  | 'cancelled';



export const POST_AUDIT_VERSIONS = {
  rubric: ROAST_BINARY_RUBRIC.version,
  model: TYPESAFE_PINNED_MODEL,
  policy: ROAST_POLICY_VERSION,
} as const;

function remainingTokens(run: PostAuditRunRow, tokenCap: number): number {
  return tokenCap - bigintOf(run.spent_input_tokens) - bigintOf(run.reserved_input_tokens);
}

function remainingCredits(run: PostAuditRunRow, creditCap: number): number {
  return creditCap - run.spent_credits - run.reserved_credits;
}

 
export function jevInputOf(post: PublicAuditPost) {
  return {
    postId: post.id,
    text: post.text,
    textComplete: post.textComplete,
    // The provider wire carries no language field; the evaluator's gate abstains only
    // on KNOWN unsupported languages, so null reaches the provider as designed.
    language: null,
    hasMedia: post.media.length > 0,
    // Quoted/parent TEXT is not collected by the public reader; posts stand alone.
    suppliedContext: null,
  };
}



async function upsertPostRows(
  admin: PostAuditDeps['admin'],
  runId: string,
  posts: PublicAuditPost[],
  collectedAt: number,
): Promise<void> {
  if (posts.length === 0) return;
  const inserted = await admin
    .from('post_audit_run_posts')
    .upsert(
      posts.map((post, position) => ({
        run_id: runId,
        post_id: post.id,
        result_version: POST_AUDIT_RESULT_VERSION,
        status: 'pending',
        payload: post,
        created_at: new Date(collectedAt + position).toISOString(),
      })),
      { onConflict: 'run_id,post_id,result_version', ignoreDuplicates: true },
    );
  if (inserted.error) throw new Error(`post_audit_run_posts upsert failed: ${inserted.error.message}`);
}

/**
 * Bounds for ONE invocation's driving. Defaults: every pending post (the in-flight limit
 * and the remaining budget size each wave), the default wall-clock invocation budget.
 */
export interface DriveOptions {
  /** Hard cap on posts evaluated by THIS invocation; 0 stops after the reader phase. */
  maxPosts?: number;
  /** Evaluator requests in flight at once, clamped to `evaluationConcurrency`. */
  concurrency?: number;
  /** Wall-clock budget for this invocation, checked between batches. */
  invocationBudgetMs?: number;
}

/** Claim-and-advance one run by id: the observer kick and the create-time start. */
export async function driveRunOnce(
  admin: PostAuditDeps['admin'],
  runId: string,
  deps: PostAuditDeps,
  opts: DriveOptions & { worker?: string } = {},
): Promise<DriveOutcome> {
  const claimed = await claimRuns(admin, {
    owner: opts.worker ?? 'post-audit-runner',
    limit: 1,
    leaseSeconds: POST_AUDIT_RUN_DEFAULTS.leaseSeconds,
    // Only runs recorded under THIS deployment's composition are claimable, so the
    // observer kick can never drive a foreign-mode run with paid providers.
    providerMode: resolveExecutionProviderMode(),
    runId,
  });
  if (claimed.length === 0) return 'not_claimable';
  return advanceClaimedRun(claimed[0]!, deps, opts);
}



export async function advanceClaimedRun(
  claimed: PostAuditRunRow,
  deps: PostAuditDeps,
  opts: DriveOptions = {},
): Promise<DriveOutcome> {
  const admin = deps.admin;
  const fence = fenceTokenOf(claimed);
  const invocationDeadline =
    deps.now().getTime() + (opts.invocationBudgetMs ?? POST_AUDIT_RUN_DEFAULTS.invocationBudgetMs);
  try {
    // Wall-clock budget first: an expired run is finalized honestly, not driven.
    if (new Date(claimed.deadline_at).getTime() <= deps.now().getTime()) {
      return await finalizeDeadlineExceeded(admin, claimed, fence);
    }

    if (claimed.stage === 'collecting') {
      const collected = await runCollectingStage(claimed, fence, deps);
      if (collected !== 'advanced') return collected;
      const fresh = await getRunByIdOrThrow(admin, claimed.id);
      if (isTerminalRunStatus(fresh.status) || fresh.stage !== 'evaluating') {
        await releaseLease(admin, claimed.id, fence);
        return 'advanced';
      }
      return await runEvaluatingStage(fresh, fence, deps, opts, invocationDeadline);
    }
    if (claimed.stage === 'evaluating') {
      return await runEvaluatingStage(claimed, fence, deps, opts, invocationDeadline);
    }
    return 'not_claimable';
  } catch (err) {
    logWarn('post-audit', 'drive_failed', { runId: claimed.id, error: String(err) });
    try {
      const fresh = await getRunById(admin, claimed.id);
      if (fresh !== null && !isTerminalRunStatus(fresh.status)) {
        await releaseLease(admin, claimed.id, fence);
      }
    } catch {
      // The lease TTL expiry remains the safety net.
    }
    return 'advanced';
  }
}

async function finalizeDeadlineExceeded(
  admin: PostAuditDeps['admin'],
  claimed: PostAuditRunRow,
  fence: number,
): Promise<DriveOutcome> {
  const posts = await listRunPosts(admin, claimed.id);
  const done = posts.filter((p) => p.status === 'done').length;
  const status = done > 0 ? 'partial' : 'failed';
  const finalized = await finalizeRun(admin, claimed.id, fence, status, 'deadline_exceeded', {
    postsDone: done,
    postsPlanned: claimed.posts_planned,
  });
  if (finalized) {
    await appendEvent(admin, claimed.id, 'run.completed', { status, stopCause: 'deadline_exceeded' });
    logEvent('post-audit', 'finalized', { runId: claimed.id, status, stopCause: 'deadline_exceeded' });
    return status;
  }
  return 'not_claimable';
}

/** Reader phase: one bounded, internally-capped read with a full-ceiling reservation. */
async function runCollectingStage(
  claimed: PostAuditRunRow,
  fence: number,
  deps: PostAuditDeps,
): Promise<DriveOutcome> {
  const admin = deps.admin;

  const fresh = await getRunById(admin, claimed.id);
  // A standing reservation with no collected posts means a previous holder died inside
  // the reader phase: the outcome is unknown, the reservation already counts the worst
   
  // the guest's explicit retry may requeue it within remaining (zero) budget. Decided
  // on a FRESH read so any standing reservation is seen, never a stale row.
  if (fresh !== null && fresh.reserved_credits > 0) {
    await appendEvent(admin, claimed.id, 'reader.uncertain', {});
    const finalized = await finalizeRun(admin, claimed.id, fence, 'failed', 'reader_uncertain', {
      postsDone: 0,
      postsPlanned: 0,
    });
    logEvent('post-audit', 'finalized', { runId: claimed.id, status: 'failed', stopCause: 'reader_uncertain' });
    return finalized ? 'failed' : 'not_claimable';
  }

  if (
    fresh === null ||
    isTerminalRunStatus(fresh.status) ||
    fresh.stage !== 'collecting' ||
    remainingCredits(fresh, POST_AUDIT_RUN_DEFAULTS.readerCreditCap) <
      POST_AUDIT_RUN_DEFAULTS.readerCreditCap
  ) {
    return 'not_claimable';
  }
  if (!(await reserveReaderCredits(admin, fresh, fence, POST_AUDIT_RUN_DEFAULTS.readerCreditCap))) {
    return 'not_claimable';
  }
   
  // immediately before the reader call, so the read is provably covered through its
  // documented worst case and a live holder is never reclaimed mid-flight.
  if (!(await touchLease(admin, claimed.id, fence, POST_AUDIT_RUN_DEFAULTS.collectingLeaseSeconds))) {
    return 'not_claimable';
  }
  await appendEvent(admin, claimed.id, 'reader.started', { handle: claimed.handle });

   
  // the 202 -> reader gap that no server measurement covered before. `now()` is the composed
  // clock, so the measurement uses the same time source as every other stage decision here.
  const ageMs = Math.max(0, deps.now().getTime() - new Date(claimed.created_at).getTime());

  // Failures are data: the reader always resolves a typed snapshot, never throws for
  // provider state. Its own contract already bounds pages, calls and credits.
  const readerStartedAt = deps.now().getTime();
  const snapshot = await deps.reader({ username: claimed.handle, scopeId: claimed.id });
  const readerMs = deps.now().getTime() - readerStartedAt;
   
  const readerFailure = projectReaderFailure(snapshot);

   
  // included) - enough to tell a not-found handle from a suspended one, an unreadable timeline
  // or a spend anomaly from Vercel logs alone. Codes and counters only: no key, no vendor
  // message, no post text.
  logEvent('post-audit', 'reader_terminal', {
    runId: claimed.id,
    status: snapshot.status,
    stopCause: snapshot.stopCause,
    code: readerFailure?.code ?? null,
    availability: snapshot.profile?.availability ?? null,
    counters: {
      calls: snapshot.counters.calls,
      pages: snapshot.counters.pages,
      fetched: snapshot.counters.fetched,
      eligible: snapshot.counters.eligible,
    },
    credits: snapshot.estimatedCredits,
  });

   
  // empty-text/media-only post carries no binary evidence and is never a row of the run.
  const selected = selectEligibleTextPosts(snapshot.posts);

   
  // FIRST - the moment the data exists - because the surface's header and timeline hang off
  // it. The heavy writes then follow: the post-row upsert and the reader checkpoint are
  // exactly the measured ~4.6s the event used to wait behind, and neither of them blocks the
  // wire any more. Order and idempotency are unchanged: `reader.started` still precedes it,
  // the checkpoint rpc still refuses a cancelled run, and a retry after a lost fence still
  // meets the standing reader reservation and finalizes `reader_uncertain` rather than
  // reading again.
  const eventStartedAt = deps.now().getTime();
  await appendEvent(admin, claimed.id, 'reader.completed', {
    status: snapshot.status,
    stopCause: snapshot.stopCause,
     
    // collected feed itself - the surface renders the header and the timeline from THIS event,
    // without a snapshot round-trip.
    postsSelected: selected.length,
    credits: snapshot.estimatedCredits,
    profile: projectSnapshotProfile(snapshot.profile, claimed.provider_mode),
     
    failure: readerFailure,
    posts: projectSnapshotPosts(
      selected.map((post) => ({ post_id: post.id, status: 'pending' as const, payload: post, outcome: null })),
    ),
  });
  const eventMs = deps.now().getTime() - eventStartedAt;

  const upsertStartedAt = deps.now().getTime();
  await upsertPostRows(admin, claimed.id, selected, upsertStartedAt);
  const upsertMs = deps.now().getTime() - upsertStartedAt;

  const checkpointStartedAt = deps.now().getTime();
  const advanced = await checkpointReader(admin, claimed.id, fence, {
    postsPlanned: selected.length,
    readerResult: {
      ok: snapshot.ok,
      status: snapshot.status,
      stopCause: snapshot.stopCause,
      estimatedCredits: snapshot.estimatedCredits,
      counters: snapshot.counters,
      failure: snapshot.failure,
      profile: snapshot.profile,
      fetchedAt: snapshot.fetchedAt,
    },
    creditsReserved: POST_AUDIT_RUN_DEFAULTS.readerCreditCap,
    creditsSpent: snapshot.estimatedCredits,
  });
  const checkpointMs = deps.now().getTime() - checkpointStartedAt;

   
  // including a phase whose checkpoint lost its fence, which is precisely the case where the
  // unmeasured remainder used to be guessed at.
  logEvent('post-audit', 'reader_timing', {
    runId: claimed.id,
    providerMode: claimed.provider_mode,
    ageMs,
    readerMs,
    eventMs,
    upsertMs,
    checkpointMs,
  });

  if (!advanced) return 'not_claimable';

  // The profile could not be read, or the timeline produced no selectable text post: an
  // honest terminal state (failed for provider-side stops, completed-empty for a
  // naturally exhausted timeline). Either way the batch ends here - and a run with no
   
  if (selected.length === 0) {
    const status = snapshot.ok ? 'completed' : 'failed';
    const finalized = await finalizeRun(
      admin,
      claimed.id,
      fence,
      status,
      snapshot.stopCause,
      { postsDone: 0, postsPlanned: 0 },
    );
    if (finalized) {
      await appendEvent(admin, claimed.id, 'run.completed', {
        status,
        stopCause: snapshot.stopCause,
      });
    }
    return finalized ? status : 'not_claimable';
  }

   
  // continues straight into evaluation under the same fence.
  return 'advanced';
}

async function getRunByIdOrThrow(admin: PostAuditDeps['admin'], runId: string): Promise<PostAuditRunRow> {
  const run = await getRunById(admin, runId);
  if (run === null) throw new Error(`post_audit_runs row vanished: ${runId}`);
  return run;
}

/** A batch's shared stop: the first fence loss or cancel ends the whole wave. */
interface BatchStop {
  stopped: boolean;
  outcome: DriveOutcome | null;
  readonly controller: AbortController;
  

  readonly deadlineAt: number;
}

/**
 * Stop the batch: no further request starts, in-flight provider calls are aborted
 * through the shared signal, and no settled result checkpoints after this point.
 */
function stopBatch(stop: BatchStop, outcome: DriveOutcome): void {
  if (stop.stopped) return;
  stop.stopped = true;
  stop.outcome = outcome;
  stop.controller.abort();
}

/** Cancelled by the owner, or the fence was taken over: read once, on the stop path. */
async function stopOutcomeFor(admin: PostAuditDeps['admin'], runId: string): Promise<DriveOutcome> {
  const run = await getRunById(admin, runId);
  return run !== null && run.status === 'cancelled' ? 'cancelled' : 'not_claimable';
}

type EventAppender = (type: PostAuditEventType, payload: Record<string, unknown>) => Promise<void>;



async function resolveRunEvaluation(deps: PostAuditDeps, runId: string): Promise<RunEvaluationProvider> {
  if (deps.evaluationProviderFor === undefined) {
    return {
      provider: deps.provider,
      admissionGated: false,
      evaluationConcurrency: POST_AUDIT_RUN_DEFAULTS.evaluationConcurrency,
      // No per-run composition means no resolved phrase either: the demo and the injected
      // suites keep the per-post request shape they have always made.
      batched: false,
    };
  }
  return await deps.evaluationProviderFor(runId);
}



function recordingProvider(
  inner: DecisionProvider,
): { provider: DecisionProvider; lastResult: () => DecisionCallResult | null } {
  let last: DecisionCallResult | null = null;
  const provider: DecisionProvider = {
    get providerName(): string {
      return inner.providerName;
    },
    get modelVersion(): string {
      return inner.modelVersion;
    },
    evaluate: async (request, options) => {
      const result = await inner.evaluate(request, options);
      last = result;
      return result;
    },
  };
  return { provider, lastResult: () => last };
}



function evaluationFailureFields(
  runId: string,
  call: unknown,
  outcome: string,
  fallback: boolean,
): Record<string, unknown> {
  // The block is read back from jsonb on the fallback path, so every field is narrowed.
  const info: Record<string, unknown> = typeof call === 'object' && call !== null ? { ...call } : {};
  return {
    runId,
    callId: typeof info.id === 'string' ? info.id : null,
    outcome,
    httpAttempts: typeof info.httpAttempts === 'number' ? info.httpAttempts : 0,
    batch: typeof info.posts === 'number' ? info.posts : null,
    fallback,
  };
}

/** The `[jev] call` outcome of one provider result: `ok`, the adapter failure kind, or `threw`. */
function callOutcomeOf(result: DecisionCallResult | BatchDecisionResult | null): string {
  if (result === null) return 'threw';
  return result.ok ? 'ok' : result.kind;
}



function isRateLimitDeferral(result: DecisionCallResult | BatchDecisionResult | null): boolean {
  return (
    result !== null
    && !result.ok
    && result.kind === 'transient_exhausted'
    && (result.status === 429 || result.status === 529)
  );
}



type PostEvaluationOutcome = 'done' | 'failed' | 'deferred' | 'stopped' | 'fallback';



async function evaluateAndCheckpoint(
  post: PostAuditPostRow,
  run: PostAuditRunRow,
  fence: number,
  deps: PostAuditDeps,
  stop: BatchStop,
  appendRunEvent: EventAppender,
  provider: DecisionProvider,
): Promise<PostEvaluationOutcome> {
  const admin = deps.admin;
  if (stop.stopped) return 'stopped';
   
  // only updates a non-terminal run under THIS fence, so a cancelled or taken-over run
  // stops the request before it starts.
  if (!(await touchLease(admin, run.id, fence, POST_AUDIT_RUN_DEFAULTS.leaseSeconds))) {
    stopBatch(stop, await stopOutcomeFor(admin, run.id));
    return 'stopped';
  }

  const attempt = recordingProvider(provider);
  const evaluator = new EditorialEvaluator<RoastOutcome>({
    provider: attempt.provider,
    policy: roastBinaryPolicy,
    rubric: ROAST_BINARY_RUBRIC,
  });
  let envelope: JevEnvelope<RoastOutcome> | null = null;
  let failure: string | null = null;
  try {
    envelope = await evaluator.evaluatePost(jevInputOf(post.payload), {
      signal: stop.controller.signal,
      deadlineAt: stop.deadlineAt,
      runId: run.id,
    });
  } catch (err) {
    // Unknown outcome: the reservation converts to spend; the post stays retryable.
    failure = err instanceof Error ? err.message.slice(0, 200) : String(err);
  }
  // A cancel or fence loss a sibling already observed: nothing lands after the stop.
  if (stop.stopped) return 'stopped';

  if (envelope !== null && envelope.outcome.status === 'classified') {
    const progressed = await checkpointPostDone(
      admin,
      run,
      fence,
      post.post_id,
      POST_AUDIT_RESULT_VERSION,
      envelope as unknown as Record<string, unknown>,
      { reserved: POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation, used: envelope.usage.inputTokens },
    );
    if (!progressed) {
      stopBatch(stop, await stopOutcomeFor(admin, run.id));
      return 'stopped';
    }
    await appendRunEvent('post.completed', { postId: post.post_id, verdict: envelope.outcome.verdict });
    return 'done';
  }

   
  // releases exactly this post's reservation without spend and journals the deferral. The
  // durable event belongs to the wave close, not to this function: a cancel or takeover that
  // lands while the wave is in flight must leave NO record behind, exactly like a checkpoint.
  const deferrals = postDeferralsOf(post);
  if (isRateLimitDeferral(attempt.lastResult()) && deferrals < POST_AUDIT_RUN_DEFAULTS.rateLimitDeferralLimit) {
    logWarn('post-audit', 'post_deferred', { runId: run.id, postId: post.post_id, deferrals: deferrals + 1 });
    return 'deferred';
  }

  const call = envelope?.call ?? evaluator.lastCall ?? undefined;
  const progressed = await checkpointPostFailed(
    admin,
    run,
    fence,
    post.post_id,
    POST_AUDIT_RESULT_VERSION,
    {
      error: failure ?? (envelope?.outcome.status === 'error' ? envelope.outcome.reason : 'provider_error'),
       
      call,
    },
    POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
  );
  if (!progressed) {
    stopBatch(stop, await stopOutcomeFor(admin, run.id));
    return 'stopped';
  }
  await appendRunEvent('post.failed', { postId: post.post_id });
  logWarn('post-audit', 'post_failed', {
    postId: post.post_id,
    ...evaluationFailureFields(
      run.id,
      call,
      failure !== null ? 'threw' : callOutcomeOf(attempt.lastResult()),
      postBatchFallbackOf(post) !== null,
    ),
  });
  return 'failed';
}



async function evaluateBatchAndCheckpoint(
  batch: PostAuditPostRow[],
  run: PostAuditRunRow,
  fence: number,
  deps: PostAuditDeps,
  stop: BatchStop,
  appendRunEvent: EventAppender,
  provider: BatchDecisionProvider,
  fallbackFailures: Map<string, PostBatchFallback>,
): Promise<PostEvaluationOutcome[]> {
  const admin = deps.admin;
  if (stop.stopped) return batch.map(() => 'stopped');
  if (!(await touchLease(admin, run.id, fence, POST_AUDIT_RUN_DEFAULTS.leaseSeconds))) {
    stopBatch(stop, await stopOutcomeFor(admin, run.id));
    return batch.map(() => 'stopped');
  }

  const result = await evaluateBatchWithProvider(
    provider,
    batch.map((post) => jevInputOf(post.payload)),
    { signal: stop.controller.signal, deadlineAt: stop.deadlineAt, runId: run.id },
  );
  if (stop.stopped) return batch.map(() => 'stopped');

  const refusedByRateLimit = isRateLimitDeferral(result.call);
  if (needsSingleCallFallback(result)) {
    // A whole-call failure decides no post, so every post's outcome is the policy's error.
    batch.forEach((post, index) => {
      fallbackFailures.set(post.post_id, {
        error: result.failureDetail ?? 'provider_error',
        call: result.envelopes[index]!.call,
      });
    });
     
    logWarn(
      'post-audit',
      'batch_fallback',
      evaluationFailureFields(run.id, result.envelopes[0]?.call, callOutcomeOf(result.call), true),
    );
    return batch.map(() => 'fallback');
  }
  const outcomes: PostEvaluationOutcome[] = [];
  for (let index = 0; index < batch.length; index += 1) {
    if (stop.stopped) {
      outcomes.push('stopped');
      continue;
    }
    const post = batch[index]!;
    const envelope = result.envelopes[index]!;
    const deferrals = postDeferralsOf(post);

    // A refused call assessed NOTHING and billed nothing, so its posts go back to the queue -
    // each within its own deferral budget, which is what keeps a saturated limiter bounded.
    if (refusedByRateLimit && deferrals < POST_AUDIT_RUN_DEFAULTS.rateLimitDeferralLimit) {
      logWarn('post-audit', 'post_deferred', { runId: run.id, postId: post.post_id, deferrals: deferrals + 1 });
      outcomes.push('deferred');
      continue;
    }

    if (envelope.outcome.status === 'classified') {
      const progressed = await checkpointPostDone(
        admin,
        run,
        fence,
        post.post_id,
        POST_AUDIT_RESULT_VERSION,
        envelope as unknown as Record<string, unknown>,
        {
          reserved: POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
          used: envelope.usage.inputTokens,
        },
      );
      if (!progressed) {
        stopBatch(stop, await stopOutcomeFor(admin, run.id));
        outcomes.push('stopped');
        continue;
      }
      await appendRunEvent('post.completed', { postId: post.post_id, verdict: envelope.outcome.verdict });
      outcomes.push('done');
      continue;
    }

    const progressed = await checkpointPostFailed(
      admin,
      run,
      fence,
      post.post_id,
      POST_AUDIT_RESULT_VERSION,
      { error: result.failureDetail ?? envelope.outcome.reason, call: envelope.call },
      POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
    );
    if (!progressed) {
      stopBatch(stop, await stopOutcomeFor(admin, run.id));
      outcomes.push('stopped');
      continue;
    }
    await appendRunEvent('post.failed', { postId: post.post_id });
    logWarn('post-audit', 'post_failed', {
      postId: post.post_id,
      ...evaluationFailureFields(run.id, envelope.call, callOutcomeOf(result.call), false),
    });
    outcomes.push('failed');
  }
  return outcomes;
}



async function failStarvedFallbackPosts(
  pending: PostAuditPostRow[],
  run: PostAuditRunRow,
  fence: number,
  admin: PostAuditDeps['admin'],
  appendRunEvent: EventAppender,
): Promise<boolean> {
  for (const post of pending) {
    const fallback = postBatchFallbackOf(post);
    if (fallback === null) continue;
    const progressed = await checkpointPostFailed(
      admin,
      run,
      fence,
      post.post_id,
      POST_AUDIT_RESULT_VERSION,
      { error: fallback.error, call: fallback.call },
      0,
    );
    if (!progressed) return false;
    await appendRunEvent('post.failed', { postId: post.post_id });
    // Its batch call's own outcome is on that call's `batch_fallback` line (same `callId`).
    logWarn('post-audit', 'post_failed', {
      postId: post.post_id,
      ...evaluationFailureFields(run.id, fallback.call, 'fallback_starved', true),
    });
  }
  return true;
}



async function runEvaluatingStage(
  claimed: PostAuditRunRow,
  fence: number,
  deps: PostAuditDeps,
  opts: DriveOptions,
  invocationDeadline: number,
): Promise<DriveOutcome> {
  const admin = deps.admin;

  // A dead holder's outstanding reservations convert to spend before anything re-runs.
  if (!(await reconcileOrphanReservations(admin, claimed, fence))) return 'not_claimable';

   
   
  const evaluation = await resolveRunEvaluation(deps, claimed.id);
  const concurrency = Math.max(
    1,
    Math.min(opts.concurrency ?? evaluation.evaluationConcurrency, evaluation.evaluationConcurrency),
  );
  const maxPosts = opts.maxPosts ?? Number.POSITIVE_INFINITY;
   
  // always is) AND a provider that actually implements the batch capability. A composition
  // without it - the demo composition, every injected suite - keeps the per-post path
  // unchanged, so no run is ever routed into a capability its provider lacks.
  const batchProvider =
    evaluation.batched && isBatchDecisionProvider(evaluation.provider) ? evaluation.provider : null;
   
  // concurrent wave elements append directly - no in-process chain holds an event back.
  const appendRunEvent: EventAppender = (type, payload) => appendEvent(admin, claimed.id, type, payload);
  let evaluated = 0;

  for (;;) {
    const fresh = await getRunByIdOrThrow(admin, claimed.id);
    if (fresh.status === 'cancelled') return 'cancelled';
    if (isTerminalRunStatus(fresh.status)) return 'not_claimable';
    if (new Date(fresh.deadline_at).getTime() <= deps.now().getTime()) {
      return await finalizeDeadlineExceeded(admin, fresh, fence);
    }

    const pending = (await listRunPosts(admin, claimed.id)).filter((p) => p.status === 'pending');
    if (pending.length === 0) break;

    // The wall-clock guard replaces the old mandatory pause: the invocation stops
    // BETWEEN batches and releases cleanly, so the next drive resumes from durable
    // state without repeating a checkpointed post.
    if (evaluated >= maxPosts || deps.now().getTime() >= invocationDeadline) {
      await releaseLease(admin, claimed.id, fence);
      return 'advanced';
    }

    const affordable = Math.floor(
      remainingTokens(fresh, POST_AUDIT_RUN_DEFAULTS.evaluatorInputTokenCap) /
        POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
    );
    if (affordable <= 0) {
      if (!(await failStarvedFallbackPosts(pending, fresh, fence, admin, appendRunEvent))) {
        return await stopOutcomeFor(admin, claimed.id);
      }
      return await finalizePartial(admin, claimed.id, fence, fresh, 'budget_exhausted');
    }

    const candidates = pending.slice(0, Math.min(maxPosts - evaluated, affordable));
    // One wave ELEMENT is one provider call: a single post in the per-post phrase, or a
    // planned batch of up to `evaluationBatchSize` posts in the batched one (the planner also
    // closes a batch on the provider's context budget). Either way a wave holds at most
    // `concurrency` calls, and the posts it carries are reserved together below. A post whose
     
    // single-call element, planned first.
    const planned =
      batchProvider === null
        ? candidates.slice(0, concurrency).map((post) => [post])
        : [
            ...candidates.filter((post) => postBatchFallbackOf(post) !== null).map((post) => [post]),
            ...planEvaluationBatches(
              candidates.filter((post) => postBatchFallbackOf(post) === null),
              POST_AUDIT_RUN_DEFAULTS.evaluationBatchSize,
              evaluation.provider.modelVersion,
              (post) => jevInputOf(post.payload).text,
            ),
          ].slice(0, concurrency);
    const batch = planned.flat();
    if (batch.length === 0) return 'not_claimable';
    if (
      !(await reservePostEvaluation(
        admin,
        fresh,
        fence,
        batch.length * POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
      ))
    ) {
      return 'not_claimable';
    }

    // The runner's clock is injectable (`deps.now`); the adapter reads `Date.now()`, so the
    // remaining budget is carried over rather than the raw timestamp.
    const remainingMs =
      Math.min(invocationDeadline, new Date(fresh.deadline_at).getTime()) - deps.now().getTime();
    const stop: BatchStop = {
      stopped: false,
      outcome: null,
      controller: new AbortController(),
      deadlineAt: Date.now() + remainingMs,
    };
    const fallbackFailures = new Map<string, PostBatchFallback>();
    const settled = await Promise.allSettled(
      planned.map((group) =>
        batchProvider === null || postBatchFallbackOf(group[0]!) !== null
          ? Promise.all(
              group.map((post) =>
                evaluateAndCheckpoint(post, fresh, fence, deps, stop, appendRunEvent, evaluation.provider),
              ),
            )
          : evaluateBatchAndCheckpoint(group, fresh, fence, deps, stop, appendRunEvent, batchProvider, fallbackFailures),
      ),
    );
    const outcomes: PostEvaluationOutcome[] = settled.flatMap((result, index) =>
      result.status === 'fulfilled' ? result.value : planned[index]!.map(() => 'stopped' as const),
    );
    evaluated += batch.length;
    if (stop.stopped) return stop.outcome ?? 'not_claimable';

     
    // durably, now that no checkpoint of this wave is in flight; the loop plans them next.
    const fallback = batch.filter((_, index) => outcomes[index] === 'fallback');
    if (fallback.length > 0) {
      const marked = await markBatchFallback(
        admin,
        claimed.id,
        fence,
        fallback.map((post) => ({ post, fallback: fallbackFailures.get(post.post_id) ?? { error: 'provider_error' } })),
      );
      if (!marked) return 'not_claimable';
    }

     
    // reservations are released without spend and the claim is kept under a short backoff, so a
    // saturated shared limiter cannot be re-polled once per observer tick. Posts that DID
    // classify in the same wave keep their checkpoints; the run stays non-terminal.
    const deferred = batch.filter((_, index) => outcomes[index] === 'deferred');
    if (deferred.length > 0) {
      const applied = await applyDeferredPosts(
        admin,
        claimed.id,
        fence,
        deferred.map((post) => ({
          postId: post.post_id,
          resultVersion: post.result_version,
          deferrals: postDeferralsOf(post),
          batchFallback: postBatchFallbackOf(post),
        })),
      );
      if (!applied) return 'not_claimable';
      for (const post of deferred) {
        await appendRunEvent('post.deferred', { postId: post.post_id, deferrals: postDeferralsOf(post) + 1 });
      }
      logWarn('post-audit', 'wave_deferred', { runId: claimed.id, posts: deferred.length });
      return 'advanced';
    }

    // A wave that checkpointed nothing without stopping would re-select the same posts
    // forever: abort instead of looping against a paid provider. A post marked for its fallback
     
    if (!outcomes.some((outcome) => outcome === 'done' || outcome === 'failed' || outcome === 'fallback')) {
      return 'not_claimable';
    }
  }

  const fresh = await getRunByIdOrThrow(admin, claimed.id);
  const all = await listRunPosts(admin, claimed.id);
  const failed = all.filter((p) => p.status === 'failed').length;
  if (failed > 0) {
    return await finalizePartial(admin, claimed.id, fence, fresh, 'post_evaluation_failed');
  }
  return await finalizeCompleted(admin, claimed.id, fence, fresh);
}



async function finalizePartial(
  admin: PostAuditDeps['admin'],
  runId: string,
  fence: number,
  fresh: PostAuditRunRow,
  stopCause: string,
): Promise<DriveOutcome> {
  const all = await listRunPosts(admin, runId);
  const done = all.filter((p) => p.status === 'done').length;
  const status = done > 0 ? 'partial' : 'failed';
  const finalized = await finalizeRun(admin, runId, fence, status, stopCause, {
    postsDone: done,
    postsPlanned: fresh.posts_planned,
  });
  if (finalized) {
    await appendEvent(admin, runId, 'run.completed', { status, stopCause });
    logEvent('post-audit', 'finalized', { runId, status, stopCause });
    return status;
  }
  return 'not_claimable';
}

async function finalizeCompleted(
  admin: PostAuditDeps['admin'],
  runId: string,
  fence: number,
  fresh: PostAuditRunRow,
): Promise<DriveOutcome> {
  const readerStopCause =
    fresh.result.reader?.stopCause != null ? String(fresh.result.reader.stopCause) : null;
  const finalized = await finalizeRun(admin, runId, fence, 'completed', readerStopCause ?? 'target_reached', {
    postsDone: fresh.posts_planned,
    postsPlanned: fresh.posts_planned,
  });
  if (finalized) {
    await appendEvent(admin, runId, 'run.completed', {
      status: 'completed',
      stopCause: readerStopCause ?? 'target_reached',
    });
    logEvent('post-audit', 'finalized', { runId, status: 'completed' });
    return 'completed';
  }
  return 'not_claimable';
}

/** Either the run exists (created or idempotently replayed), or the live budget refused it. */
export type CreateRunOutcome =
  | { status: 'ok'; run: PostAuditRunRow; created: boolean }
  | { status: 'live_cap_exhausted'; reason: LiveRunRefusalReason };



export async function createAndStartRun(
  admin: PostAuditDeps['admin'],
  input: {
    guestOwner: string;
    idempotencyKey: string;
    handle: string;
    providerMode: PostAuditRunProviderMode;
  },
  deps: PostAuditDeps,
): Promise<CreateRunOutcome> {
  const deadlineAt = new Date(deps.now().getTime() + POST_AUDIT_RUN_DEFAULTS.deadlineMinutes * 60_000).toISOString();
  const createInput = {
    guestOwner: input.guestOwner,
    idempotencyKey: input.idempotencyKey,
    handle: input.handle,
    deadlineAt,
    rubricVersion: POST_AUDIT_VERSIONS.rubric,
    modelVersion: POST_AUDIT_VERSIONS.model,
    policyVersion: POST_AUDIT_VERSIONS.policy,
  };

  let run: PostAuditRunRow;
  let created: boolean;
  if (input.providerMode === 'live') {
    const cap = readLiveCapConfig();
    if (cap === null) {
      logWarn('post-audit', 'live_cap_denied', { providerMode: 'live', reason: 'config_unusable' });
      return { status: 'live_cap_exhausted', reason: 'live_cap_exhausted' };
    }
    const outcome = await createLiveRunAdmitted(admin, createInput, cap, LIVE_ADMISSION_RESERVATION);
    if (!outcome.admitted) {
      logWarn('post-audit', 'live_cap_denied', { providerMode: 'live', reason: outcome.reason });
      return { status: 'live_cap_exhausted', reason: outcome.reason };
    }
    ({ run, created } = outcome);
  } else {
    ({ run, created } = await createRunIdempotent(admin, createInput));
  }

  if (created) {
    logEvent('post-audit', 'created', { runId: run.id, handle: run.handle, providerMode: input.providerMode });
     
    // decision is made - NOTHING of the run's own work stands between the create and the 202.
    // The reader phase and the evaluation that follows it are both after-the-response work on
    // THIS ONE continuation, which re-claims the run through the same atomic claim as every
    // other trigger (a second claimant - the observer kick in the events route - wins the race
    // only by taking the lease first, and then this continuation claims nothing at all). Every
    // runner invariant is the existing code path: the fence, the budget reservations,
    // cancellation, the dead-worker path and the deadline release are all untouched, and the
    // after-work stays bounded by the same invocation budget it was bounded by before.
    after(async () => {
      try {
        await driveRunOnce(admin, run.id, deps, { worker: 'post-audit-create' });
      } catch (err) {
        logWarn('post-audit', 'drive_failed', {
          runId: run.id,
          error: err instanceof Error ? err.message.slice(0, 200) : String(err),
        });
      }
    });
  }
  return { status: 'ok', run, created };
}

/** Owner-facing cancel used by the DELETE route. */
export async function cancelOwnedRun(
  admin: PostAuditDeps['admin'],
  runId: string,
): Promise<PostAuditRunRow | null> {
  const cancelled = await cancelRun(admin, runId);
  if (cancelled !== null) {
    logEvent('post-audit', 'cancelled', { runId });
  }
  return cancelled;
}
