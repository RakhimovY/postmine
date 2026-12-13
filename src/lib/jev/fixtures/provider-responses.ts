


import type { TypesafeResponse } from '../wire';
import { ROAST_BINARY_QUESTION_ID, type RoastBinaryVerdict } from '../roast-binary-rubric';

/** Valid response for the adapter tests' minimal question set. */
export function minimalValidResponse(overrides: Partial<TypesafeResponse> = {}): TypesafeResponse {
  return {
    model: 'jev-1.13.0',
    answers: {
      is_question: { type: 'noul', noul: 0.03 },
      tone: {
        type: 'choice',
        choice: 'casual',
        probabilities: { formal: 0.2, casual: 0.8 },
        confidence: 0.6,
      },
      depth: {
        type: 'score',
        score: 0.7,
        legend: { '0': 'Shallow', '1': 'Deep' },
        probabilities: { '0': 0.3, '1': 0.7 },
        confidence: 0.4,
      },
    },
    usage: { input_tokens: 296, output_tokens: 20 },
    ...overrides,
  };
}



export function roastBinaryValidResponse(verdict: RoastBinaryVerdict): TypesafeResponse {
  const chosen = 0.86;
  const other = Number((1 - chosen).toFixed(2));
  return {
    model: 'jev-1.13.0',
    answers: {
      [ROAST_BINARY_QUESTION_ID]: {
        type: 'choice',
        choice: verdict,
        probabilities:
          verdict === 'ai_slop' ? { ai_slop: chosen, not_ai_slop: other } : { ai_slop: other, not_ai_slop: chosen },
        confidence: 0.8,
      },
    },
    usage: { input_tokens: 296, output_tokens: 20 },
  };
}

// ─── Schema-invalid fixtures (runtime validation must reject these) ──────────
/** Missing the required `usage` object. */


/** An answer whose `type` is not one of the three documented kinds. */


/** A choice answer naming an option we never offered. */


/** A missing answer for one of the sent questions. */


/** A probability outside [0, 1]. */

