import type { FactOrigin } from './types';

/** A factual source that a live Facts consumer may rely on. */
export interface GroundingEvidence {
  id: string;
  origin: FactOrigin;
  kind: GroundingEvidenceKind;
  volatility: 'permanent' | 'slow' | 'volatile' | 'event';
  /** ISO-8601 observation time. */
  asOf: string;
  text: string;
}

export type GroundingEvidenceKind =
  | 'product_fact'
  | 'founder_experience'
  | 'client_story'
  | 'metric_result';

export type EvidenceEvaluation =
  | 'current'
  | 'dated_only'
  | 'reconfirm_or_dated'
  | 'retrospective_only';

const DAY_MS = 24 * 60 * 60 * 1000;

export function evaluateEvidenceAt(
  evidence: GroundingEvidence,
  now: Date,
): EvidenceEvaluation {
  const observedAt = Date.parse(evidence.asOf);
  if (Number.isNaN(observedAt) || Number.isNaN(now.getTime())) {
    throw new RangeError('Evidence dates must be ISO-8601');
  }
  const ageMs = now.getTime() - observedAt;
  if (evidence.volatility === 'slow' && ageMs > 90 * DAY_MS) return 'dated_only';
  if (evidence.volatility === 'volatile' && ageMs > 14 * DAY_MS) {
    return 'reconfirm_or_dated';
  }
  if (evidence.volatility === 'event' && ageMs > 7 * DAY_MS) {
    return 'retrospective_only';
  }
  return 'current';
}
