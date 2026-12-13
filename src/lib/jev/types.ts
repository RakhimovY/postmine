


import type { JevEvaluationInput } from './input';
import type { DecisionAnswer } from './provider';

/** Content-level verdict for an assessed post. */
export type JevVerdict = 'pass' | 'mixed' | 'slop';

/** Closed set of abstention reasons. The model cannot invent these. */
export type JevAbstentionReason =
  | 'needs_context'
  | 'unsupported_language'
  | 'uncertain'
  | 'provider_error';

/**
 * Diagnostic dimensions carried on an assessed outcome. Stored for calibration
 * diagnostics only - they are model opinions, not objective facts (spec v0.2 §7.7).
 */
export interface JevDimensions {
  assessability: string;
  genre: string;
  specificity: number;
  reader_payoff: number;
  development: number;
  context_completeness: number;
  clarity: number;
  concrete_experience: number;
  generic_filler: number;
  engagement_bait: number;
  promise_mismatch: number;
  repetition: number;
}



export type JevOutcome =
  | { status: 'assessed'; verdict: JevVerdict; dimensions: JevDimensions; reasonKeys: string[] }
  | { status: 'unassessed'; reason: JevAbstentionReason };



export interface JevPolicy<TOutcome> {
  /** The policy's own version, stamped on every envelope as `policyVersion`. */
  readonly version: string;
  /**
   * Deterministic outcome for an input that must not reach the provider, or null to
   * call it. Purely an optimization/short-circuit: `decide` must reach the same outcome
   * when it is handed the same input with null answers.
   */
  preflight?(input: JevEvaluationInput): TOutcome | null;
  /**
   * Decide one post from the runtime-validated answers, or `null` when the provider
   * call failed. Must be total: an unexpected answer shape is the policy's own error
   * outcome, never a thrown exception or an invented verdict.
   */
  decide(facts: { input: JevEvaluationInput; answers: Record<string, DecisionAnswer> | null }): TOutcome;
}

/** Provider-neutral usage units (tokens and HTTP request counts). */
export interface JevUsageTotals {
  inputTokens: number;
  outputTokens: number;
  /** HTTP requests attempted for this evaluation, retries included. */
  requests: number;
  /** Requests that were retries (requests - first attempt). */
  retries: number;
}



export interface JevCallInfo {
  id: string;
  /** Posts the call carried (1 on the per-post path). */
  posts: number;
  /** This post's index within the call. */
  index: number;
  /** HTTP attempts the call made, retries included; 0 when it threw before any attempt was counted. */
  httpAttempts: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Result envelope for one post (spec v0.2 §5). `evaluatedAt` is an ISO-8601
 * timestamp; `contentHash` is a SHA-256 hex digest over the canonical evaluation
 * inputs (model + rubric + policy + state), not over the raw outcome.
 */
export interface JevEnvelope<TOutcome = JevOutcome> {
  postId: string;
  contentHash: string;
  modelVersion: string;
  rubricVersion: string;
  policyVersion: string;
  outcome: TOutcome;
  usage: JevUsageTotals;
  evaluatedAt: string;
  traceId: string;
  /** The provider call that decided this post; absent when no call was made (a policy preflight). */
  call?: JevCallInfo;
}
