


import type { JevAbstentionReason, JevDimensions, JevOutcome, JevPolicy, JevVerdict } from './types';
import type { JevEvaluationInput } from './input';
import type { DecisionAnswer } from './provider';

/** Version of the withdrawn policy; carried on every envelope it still produces. */
export const EDITORIAL_POLICY_VERSION = 'roast-candidate-v0';

/**
 * Candidate thresholds from spec v0.2 §7 (parenthesized = spec clause):
 *   choiceTopProbabilityMin / choiceTopSecondMarginMin - §7.2 assessability
 *   confidence gate, explicitly marked experimental there.
 *   noulNegativeMax / noulPositiveMin - §7.3 noul bands.
 *   scoreLowMax / scoreAdequateMin - §7.3 score bands.
 */
export const EDITORIAL_CANDIDATE_THRESHOLDS = {
  choiceTopProbabilityMin: 0.7,
  choiceTopSecondMarginMin: 0.2,
  noulNegativeMax: 0.2,
  noulPositiveMin: 0.8,
  scoreLowMax: 1,
  scoreAdequateMin: 2,
} as const;

/**
 * Candidate language gate (§7.1 "язык не прошёл eval"). English is the model's
 * primary training language (official docs: Models - Language support); Russian
 * is planned for the calibration corpus (spec §12). Everything else abstains
 * as `unsupported_language` before any provider call.
 */
export const EDITORIAL_SUPPORTED_LANGUAGES: readonly string[] = ['en', 'ru'];



export const EDITORIAL_REASON_KEYS = [
  'payoff_low',
  'payoff_midband',
  'payoff_clear',
  'no_strong_negative_signals',
  'generic_filler_positive',
  'engagement_bait_positive',
  'promise_mismatch_positive',
  'repetition_positive',
  'moderate_negative_signal',
] as const;

export type EditorialReasonKey = (typeof EDITORIAL_REASON_KEYS)[number];

/** The noul signals whose strong positivity feeds the SLOP conjunction (§7.4). */
const SLOP_SIGNAL_IDS = ['generic_filler', 'engagement_bait', 'promise_mismatch'] as const;

/** §7.3 middle band: above the negative ceiling and below the positive floor. */
function isModerateNoul(value: number): boolean {
  return value > EDITORIAL_CANDIDATE_THRESHOLDS.noulNegativeMax && value < EDITORIAL_CANDIDATE_THRESHOLDS.noulPositiveMin;
}

/**
 * Everything the policy needs to decide one post: the normalized input (for
 * the deterministic gates) and the adapter-validated answers, or a marker that
 * the provider call failed. Answers use the editorial-v1 question ids.
 */
export interface EditorialPolicyFacts {
  input: JevEvaluationInput;
  /** Answers keyed by editorial-v1 question id; null when the call failed. */
  answers: Record<string, DecisionAnswer> | null;
}

interface AnsweredFacts {
  input: JevEvaluationInput;
  answers: Record<string, DecisionAnswer>;
}

// ─── Tiny typed accessors over validated answers ─────────────────────────────

function choiceAnswer(answers: Record<string, DecisionAnswer>, id: string): { choice: string; probabilities: Record<string, number> } {
  const answer = answers[id];
  return answer?.type === 'choice'
    ? { choice: answer.choice, probabilities: answer.probabilities }
    : { choice: '', probabilities: {} };
}

function noulValue(answers: Record<string, DecisionAnswer>, id: string): number {
  const answer = answers[id];
  return answer?.type === 'noul' ? answer.noul : 0;
}

function scoreValue(answers: Record<string, DecisionAnswer>, id: string): number {
  const answer = answers[id];
  return answer?.type === 'score' ? answer.score : 0;
}

// ─── Deterministic gates ──────────────────────────────────────────────────────

/**
 * Input-level gates that are checkable WITHOUT the model (spec §7.1: truncated
 * text, missing required context, media-only, language that failed eval, or
 * invalid answers -> unassessed). Fixed precedence: language, truncation,
 * media-only, provider failure.
 */
export function inputGateAbstention(input: JevEvaluationInput, providerFailed: boolean): JevAbstentionReason | null {
  if (input.language !== null && !EDITORIAL_SUPPORTED_LANGUAGES.includes(input.language)) {
    return 'unsupported_language';
  }
  if (!input.textComplete) return 'needs_context';
  if (input.hasMedia && input.text.trim().length === 0) return 'needs_context';
  if (providerFailed) return 'provider_error';
  return null;
}

/**
 * §7.2: the assessability choice is only trusted when its top probability is
 * at least the minimum AND its lead over the runner-up is at least the minimum
 * margin. Otherwise the honest result is `uncertain`, never MIXED.
 */
function assessabilityIsUncertain(probabilities: Record<string, number>): boolean {
  const sorted = Object.values(probabilities).sort((a, b) => b - a);
  const top = sorted[0] ?? 0;
  const second = sorted[1] ?? 0;
  return (
    top < EDITORIAL_CANDIDATE_THRESHOLDS.choiceTopProbabilityMin ||
    top - second < EDITORIAL_CANDIDATE_THRESHOLDS.choiceTopSecondMarginMin
  );
}

/**
 * §7.4 (calibration rule): a strong "this is concrete" AND a strong "this is
 * filler" contradict each other; the honest result is `uncertain` while the
 * rubric is uncalibrated.
 */
function signalsContradict(answers: Record<string, DecisionAnswer>): boolean {
  return (
    noulValue(answers, 'concrete_experience') >= EDITORIAL_CANDIDATE_THRESHOLDS.noulPositiveMin &&
    noulValue(answers, 'generic_filler') >= EDITORIAL_CANDIDATE_THRESHOLDS.noulPositiveMin
  );
}

// ─── Verdict ─────────────────────────────────────────────────────────────────

function buildDimensions(answers: Record<string, DecisionAnswer>): JevDimensions {
  const assessability = choiceAnswer(answers, 'assessability');
  const genre = choiceAnswer(answers, 'genre');
  return {
    assessability: assessability.choice,
    genre: genre.choice,
    specificity: scoreValue(answers, 'specificity'),
    reader_payoff: scoreValue(answers, 'reader_payoff'),
    development: scoreValue(answers, 'development'),
    context_completeness: scoreValue(answers, 'context_completeness'),
    clarity: scoreValue(answers, 'clarity'),
    concrete_experience: noulValue(answers, 'concrete_experience'),
    generic_filler: noulValue(answers, 'generic_filler'),
    engagement_bait: noulValue(answers, 'engagement_bait'),
    promise_mismatch: noulValue(answers, 'promise_mismatch'),
    repetition: noulValue(answers, 'repetition'),
  };
}

/** Keys of the SLOP-signal nouls that fired strongly (>= noulPositiveMin). */
function strongSlopSignals(answers: Record<string, DecisionAnswer>): EditorialReasonKey[] {
  const fired: EditorialReasonKey[] = [];
  for (const id of SLOP_SIGNAL_IDS) {
    if (noulValue(answers, id) >= EDITORIAL_CANDIDATE_THRESHOLDS.noulPositiveMin) {
      fired.push(`${id}_positive` as EditorialReasonKey);
    }
  }
  return fired;
}

function verdictFor(facts: AnsweredFacts): JevOutcome {
  const { input, answers } = facts;
  const gate = inputGateAbstention(input, false);
  if (gate) return { status: 'unassessed', reason: gate };

  const assessability = choiceAnswer(answers, 'assessability');
  if (assessability.choice.length === 0) {
    return { status: 'unassessed', reason: 'provider_error' };
  }
  if (assessabilityIsUncertain(assessability.probabilities)) {
    return { status: 'unassessed', reason: 'uncertain' };
  }
  if (assessability.choice !== 'sufficient') {
    return {
      status: 'unassessed',
      reason: assessability.choice === 'unsupported_language' ? 'unsupported_language' : 'needs_context',
    };
  }
  if (signalsContradict(answers)) {
    return { status: 'unassessed', reason: 'uncertain' };
  }

  const dimensions = buildDimensions(answers);
  const payoff = dimensions.reader_payoff;
  const strongSignals = strongSlopSignals(answers);
  const anyModerateNegative =
    SLOP_SIGNAL_IDS.some((id) => isModerateNoul(noulValue(answers, id))) || isModerateNoul(dimensions.repetition);

  // §7.4 SLOP conjunction (literal formula): sufficient context (already gated
  // above) + low payoff + at least one strongly positive filler/bait/mismatch.
  // Development is a mandatory criterion for NO genre, so the spec's genre
  // waiver ("для humor/announcement/conversation не использовать development")
  // holds vacuously.
  if (payoff <= EDITORIAL_CANDIDATE_THRESHOLDS.scoreLowMax && strongSignals.length > 0) {
    return {
      status: 'assessed',
      verdict: 'slop' satisfies JevVerdict,
      dimensions,
      reasonKeys: ['payoff_low', ...strongSignals],
    };
  }

  // §7.5 PASS conjunction: sufficient context + adequate payoff + NO strongly
  // positive filler/bait/mismatch. A short useful piece is not required to be
  // an essay, so development is deliberately not part of PASS.
  if (payoff >= EDITORIAL_CANDIDATE_THRESHOLDS.scoreAdequateMin && strongSignals.length === 0) {
    return {
      status: 'assessed',
      verdict: 'pass' satisfies JevVerdict,
      dimensions,
      reasonKeys: ['payoff_clear', 'no_strong_negative_signals'],
    };
  }

  // §7.6 MIXED is the remainder over stable answers. Low confidence never
  // reaches this branch (it abstained above as `uncertain`). Reasons name the
  // fired signals: low or mid-band payoff, any strong signal that did not fire
  // SLOP, strong repetition, any moderate negative. Every branch fires at
  // least one key.
  const reasonKeys: EditorialReasonKey[] = [];
  if (payoff <= EDITORIAL_CANDIDATE_THRESHOLDS.scoreLowMax) {
    reasonKeys.push('payoff_low');
  } else if (payoff < EDITORIAL_CANDIDATE_THRESHOLDS.scoreAdequateMin) {
    reasonKeys.push('payoff_midband');
  }
  reasonKeys.push(...strongSignals);
  if (dimensions.repetition >= EDITORIAL_CANDIDATE_THRESHOLDS.noulPositiveMin) reasonKeys.push('repetition_positive');
  if (anyModerateNegative) reasonKeys.push('moderate_negative_signal');
  return { status: 'assessed', verdict: 'mixed' satisfies JevVerdict, dimensions, reasonKeys };
}

/**
 * The SINGLE decision owner for the editorial ladder. Pure and deterministic: no clock,
 * no randomness, no I/O - the same facts always produce the same outcome.
 */
export function applyEditorialPolicy(facts: EditorialPolicyFacts): JevOutcome {
  if (facts.answers === null) {
    const reason = inputGateAbstention(facts.input, true);
    return reason
      ? { status: 'unassessed', reason }
      : { status: 'unassessed', reason: 'provider_error' };
  }
  return verdictFor({ input: facts.input, answers: facts.answers });
}

/**
 * The policy object `EditorialEvaluator` consumes. Its `preflight` is the input gate:
 * an input this policy declares unassessable never spends a provider call.
 */
export const editorialPolicy: JevPolicy<JevOutcome> = {
  version: EDITORIAL_POLICY_VERSION,
  preflight(input) {
    const reason = inputGateAbstention(input, false);
    return reason === null ? null : { status: 'unassessed', reason };
  },
  decide: (facts) => applyEditorialPolicy(facts),
};
