


import { z } from 'zod';

import type { DecisionQuestion } from './provider';

// ─── Response schema (validated at runtime before ANY use) ───────────────────

const proportion = z.number().min(0).max(1);

export const noulAnswerSchema = z.object({
  type: z.literal('noul'),
  /** Probability the yes/no answer is yes, 0..1. */
  noul: proportion,
});

export const choiceAnswerSchema = z.object({
  type: z.literal('choice'),
  /** Highest-probability option. */
  choice: z.string().min(1),
  /** Every option mapped to its probability (floats that sum to 1 per the docs). */
  probabilities: z.record(z.string(), proportion),
  /** Derived certainty statistic, 0..1 (docs: confidence page). */
  confidence: proportion,
});

export const scoreAnswerSchema = z.object({
  type: z.literal('score'),
  /** Probability-weighted value across the levels; may land between levels. */
  score: z.number(),
  /** Level number (as string key) mapped back to its description. */
  legend: z.record(z.string(), z.string()),
  /** Each level (string key) mapped to its probability. */
  probabilities: z.record(z.string(), proportion),
  confidence: proportion,
});

export const typesafeAnswerSchema = z.discriminatedUnion('type', [
  noulAnswerSchema,
  choiceAnswerSchema,
  scoreAnswerSchema,
]);

export const typesafeUsageSchema = z.object({
  input_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
});

export const typesafeResponseSchema = z.object({
  /** The versioned model id that answered (e.g. "jev-1.13.0"). */
  model: z.string().min(1),
  answers: z.record(z.string(), typesafeAnswerSchema),
  usage: typesafeUsageSchema,
});

export type TypesafeResponse = z.infer<typeof typesafeResponseSchema>;
export type TypesafeAnswer = z.infer<typeof typesafeAnswerSchema>;

// ─── Per-question answer validation against OUR question definitions ─────────

export interface ValidatedAnswerCheck {
  ok: true;
}
export interface InvalidAnswerCheck {
  ok: false;
  detail: string;
}

/**
 * Check one parsed answer against the question we sent under the same id:
 * the answer type must match the question type, and choice/score answers must
 * speak exactly our option/level vocabulary (the docs guarantee every option or
 * level is mapped in `probabilities`; anything else is a contract violation and
 * must abstain, never guess).
 */
export function checkAnswerMatchesQuestion(
  questionId: string,
  question: DecisionQuestion,
  answer: TypesafeAnswer,
): ValidatedAnswerCheck | InvalidAnswerCheck {
  if (question.type === 'noul') {
    if (answer.type !== 'noul') {
      return { ok: false, detail: `${questionId}: expected noul answer, got ${answer.type}` };
    }
    return { ok: true };
  }
  if (question.type === 'choice') {
    if (answer.type !== 'choice') {
      return { ok: false, detail: `${questionId}: expected choice answer, got ${answer.type}` };
    }
    const options = Object.keys(question.criteria);
    if (!options.includes(answer.choice)) {
      return { ok: false, detail: `${questionId}: choice "${answer.choice}" is not one of our options` };
    }
    const probabilityKeys = Object.keys(answer.probabilities);
    if (probabilityKeys.length !== options.length || options.some((o) => !(o in answer.probabilities))) {
      return { ok: false, detail: `${questionId}: probabilities do not cover exactly our option set` };
    }
    return { ok: true };
  }
  // score
  if (answer.type !== 'score') {
    return { ok: false, detail: `${questionId}: expected score answer, got ${answer.type}` };
  }
  const levels = question.criteria.map((_, i) => String(i));
  const probabilityKeys = Object.keys(answer.probabilities);
  if (probabilityKeys.length !== levels.length || levels.some((l) => !(l in answer.probabilities))) {
    return { ok: false, detail: `${questionId}: probabilities do not cover exactly our level indices` };
  }
  if (Object.keys(answer.legend).sort().join(',') !== [...levels].sort().join(',')) {
    return { ok: false, detail: `${questionId}: legend keys do not match our level indices` };
  }
  const maxLevel = question.criteria.length - 1;
  if (answer.score < 0 || answer.score > maxLevel) {
    return { ok: false, detail: `${questionId}: score ${answer.score} outside levels 0..${maxLevel}` };
  }
  return { ok: true };
}
