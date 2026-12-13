


import type { JevPolicy } from './types';
import type { JevEvaluationInput } from './input';
import type { DecisionAnswer } from './provider';
import {
  ROAST_BINARY_QUESTION_ID,
  ROAST_BINARY_VERSION,
  isRoastBinaryVerdict,
  type RoastBinaryVerdict,
} from './roast-binary-rubric';



export const ROAST_POLICY_VERSION = ROAST_BINARY_VERSION;



export type RoastOutcome =
  | { status: 'classified'; verdict: RoastBinaryVerdict; probabilities: Record<string, number> }
  | { status: 'error'; reason: 'provider_error' };

/**
 * Everything the policy needs to decide one post: the normalized input and the
 * adapter-validated answers, or null when the provider call failed.
 */
export interface RoastPolicyFacts {
  input: JevEvaluationInput;
  answers: Record<string, DecisionAnswer> | null;
}

/**
 * The single decision owner for Roast. Pure and deterministic: no clock, no randomness,
 * no I/O, and no gate - the same facts always produce the same outcome. A missing, wrongly
 * typed or out-of-vocabulary answer is an error, never a fabricated verdict.
 */
export function applyRoastPolicy(facts: RoastPolicyFacts): RoastOutcome {
  const answer = facts.answers?.[ROAST_BINARY_QUESTION_ID];
  if (answer?.type !== 'choice' || !isRoastBinaryVerdict(answer.choice)) {
    return { status: 'error', reason: 'provider_error' };
  }
  return { status: 'classified', verdict: answer.choice, probabilities: answer.probabilities };
}

/**
 * The policy object the Roast evaluator composition passes: no `preflight` at all, so
 * every selected post reaches the provider regardless of length, links or media.
 */
export const roastBinaryPolicy: JevPolicy<RoastOutcome> = {
  version: ROAST_POLICY_VERSION,
  decide: (facts) => applyRoastPolicy(facts),
};
