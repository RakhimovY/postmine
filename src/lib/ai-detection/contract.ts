


export type AiDetectionBand = 'human' | 'uncertain' | 'ai';

/**
 * The bands, their ONLY definition: reference-product format "Score: 2.6/10 (Human)" (lower score = more
 * human), words confirmed from the live reference product 2026-09-30. The cutoffs are provisional (observed, not
 * calibrated): Human < 3.0, Uncertain 3.0 to 6.9, AI >= 7.0.
 */
export const AI_DETECTION_BANDS = {
  humanBelow: 3.0,
  aiFrom: 7.0,
  labels: { human: 'Human', uncertain: 'Uncertain', ai: 'AI' } satisfies Record<AiDetectionBand, string>,
} as const;

/** A reason and the `[start, end)` span of the request's own text it points at. */
export type AiDetectionReason = { text: string; start: number; end: number };

export type AiDetectionResult =
  | { status: 'scored'; score: number; band: AiDetectionBand; label: string; reasons: AiDetectionReason[] }
  | { status: 'too_short' };

/** Every refusal of `POST /api/composer/ai-detection`. */


export function aiDetectionBand(score: number): AiDetectionBand {
  if (score < AI_DETECTION_BANDS.humanBelow) return 'human';
  return score < AI_DETECTION_BANDS.aiFrom ? 'uncertain' : 'ai';
}
