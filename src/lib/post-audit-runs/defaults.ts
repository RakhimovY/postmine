/**
 * post-audit-runs/defaults.ts - stage-A runner constants.
 *
 * All numeric limits are CANDIDATES (spec v0.2 section 11 pattern): documented,
 * conservative, never presented as agreed product limits until the founder sets them.
 * The reader credit cap mirrors PUBLIC_AUDIT_READER_DEFAULTS.creditCap so the run-level
 * reservation always covers the reader's own worst case (1236 documented credits).
 */

import {
  TYPESAFE_DEFAULT_CONCURRENCY,
  TYPESAFE_DEFAULT_TIMEOUT_MS,
  TYPESAFE_MAX_RETRIES,
  TYPESAFE_RETRY_BASE_DELAY_MS,
} from '@/lib/jev/typesafe-adapter';
import { X_WIRE_TIMEOUT_MS } from '@/lib/x-gateway/types';
import { PUBLIC_AUDIT_READER_DEFAULTS } from '@/lib/post-audit/public-audit-reader';

// ─── sourced worst-case single-call ceilings (the lease TTL basis) ─────────────────────

// One evaluator call: the adapter's per-attempt timeout x (retry budget + 1) + backoff.
const EVALUATOR_WORST_CALL_SECONDS = Math.ceil(
  (TYPESAFE_DEFAULT_TIMEOUT_MS * (TYPESAFE_MAX_RETRIES + 1) + TYPESAFE_RETRY_BASE_DELAY_MS) / 1000,
); // 15s x 2 + 0.25s -> 31s
/** Renewal slack on top of one evaluator call (scheduling + one lease round-trip). */
const EVALUATOR_RENEW_MARGIN_SECONDS = 29;

// One reader phase: the reader's own call ceilings x its per-request HTTP timeout.
const READER_WORST_CALL_SECONDS =
  (PUBLIC_AUDIT_READER_DEFAULTS.maxTimelineCalls + PUBLIC_AUDIT_READER_DEFAULTS.maxProfileAttempts) *
  (X_WIRE_TIMEOUT_MS / 1000); // Six admitted wire attempts x 30s; retry waits fit the existing renewal margin.
/** Renewal slack on top of the reader's worst phase (scheduling + one lease round-trip). */
const READER_RENEW_MARGIN_SECONDS = 60;

export const POST_AUDIT_RUN_DEFAULTS = {
  /** Wall-clock budget for a whole run. */
  deadlineMinutes: 30,
  

  leaseSeconds: EVALUATOR_WORST_CALL_SECONDS + EVALUATOR_RENEW_MARGIN_SECONDS,
  /**
   * Collecting-stage lease TTL, COMPUTED from the reader's documented ceilings: the
   * reader cannot renew mid-flight and issues at most maxTimelineCalls 4 +
   * maxProfileAttempts 2 = 6 sequential wire attempts x X_WIRE_TIMEOUT_MS 30s
   * plus at most three capped 10s retry waits; the existing 240s lease covers this bound.
   */
  collectingLeaseSeconds: READER_WORST_CALL_SECONDS + READER_RENEW_MARGIN_SECONDS,
  

  evaluationConcurrency: TYPESAFE_DEFAULT_CONCURRENCY,
  

  gatedEvaluationConcurrency: 10,
  

  evaluationBatchSize: 8,
  

  rateLimitDeferralLimit: 3,
  /**
   * Lease TTL kept after a deferred wave instead of releasing it immediately: the run stays
   * unclaimable for this long, so a saturated shared limiter cannot be re-polled once per
   * observer tick. The next claim after it resumes from durable state.
   */
  deferralBackoffSeconds: 5,
  

  invocationBudgetMs: 240_000,
  /** Default claim limit for one /recover invocation. */
  recoverLimit: 5,
  /** Upper bound accepted for /recover's limit parameter. */
  recoverLimitMax: 20,
  /** Reader-phase reservation: the reader's own documented worst case (CANDIDATE). */
  readerCreditCap: 1236,
  /** Run-level evaluator input-token ceiling (CANDIDATE; ~40 posts x ~3k tokens). */
  evaluatorInputTokenCap: 120_000,
  /** Conservative per-evaluation reservation persisted BEFORE the provider call (CANDIDATE). */
  perPostInputTokenReservation: 4_000,
  

  pollIntervalMs: 500,
  /** The longest silence on an open SSE stream before a heartbeat comment (ms). */
  heartbeatMs: 15_000,
  /** Hard SSE stream lifetime; the client reconnects with Last-Event-ID. */
  streamMaxMs: 4 * 60_000,
} as const;

/** Result version stamped on post checkpoints; bumped when evaluation semantics change. */
export const POST_AUDIT_RESULT_VERSION = 'v1';

/**
 * The lease TTL for a run stage: the documented worst-case wall clock of ONE bounded
 * operation in that stage plus margin - a holder that renews before every call is
 * provably valid THROUGH the call and never reclaimable while alive.
 */
export function leaseSecondsForStage(stage: 'collecting' | 'evaluating'): number {
  return stage === 'collecting'
    ? POST_AUDIT_RUN_DEFAULTS.collectingLeaseSeconds
    : POST_AUDIT_RUN_DEFAULTS.leaseSeconds;
}
