


import { noulQuestion, type DecisionAnswer, type NoulQuestion } from './provider';
import type { JevRubric } from './rubric';
import type { JevPolicy } from './types';

/** Version of the rubric AND its decision function; part of the detection cache key. */
export const AI_TELLS_V1_VERSION = 'ai-tells-v1';

export const AI_TELLS_QUESTION_IDS = ['generic', 'restated', 'template', 'hype'] as const;
export type AiTellsQuestionId = (typeof AI_TELLS_QUESTION_IDS)[number];

const SCOPE = 'Judge only the supplied post text. Never speculate about who or what wrote it.';

export const AI_TELLS_V1_RUBRIC: JevRubric = Object.freeze({
  version: AI_TELLS_V1_VERSION,
  questions: Object.freeze({
    generic: noulQuestion(
      `${SCOPE} Is the text generic: interchangeable statements that could be pasted into any post on the same topic, with no specific detail, example, number, name or condition of its own?`,
    ),
    restated: noulQuestion(
      `${SCOPE} Does the text restate the same point in different words (for example an ending that repeats the opening) instead of developing it?`,
    ),
    template: noulQuestion(
      `${SCOPE} Does the text follow a stock template or cadence typical of default AI writing: "it's not X, it's Y" contrasts, forced groups of three, staccato fragments, a tidy moral at the end, or sentences of uniform length? A single long dash on its own does not count.`,
    ),
    hype: noulQuestion(
      `${SCOPE} Does the text use hype or big promises (game-changing, revolutionary, unlock, transform) without a concrete payoff that backs them up?`,
    ),
  } satisfies Record<AiTellsQuestionId, NoulQuestion>),
});

export type AiTellsOutcome =
  | { status: 'judged'; j: number; probabilities: Record<AiTellsQuestionId, number> }
  | { status: 'error'; reason: 'provider_error' };

function noulProbability(answer: DecisionAnswer | undefined): number | null {
  return answer?.type === 'noul' && Number.isFinite(answer.noul) && answer.noul >= 0 && answer.noul <= 1
    ? answer.noul
    : null;
}

/**
 * The decision owner: pure and total. A missing, wrongly typed or out-of-range answer is an
 * error, never a fabricated score.
 */
export const aiTellsPolicy: JevPolicy<AiTellsOutcome> = {
  version: AI_TELLS_V1_VERSION,
  decide({ answers }) {
    if (!answers) return { status: 'error', reason: 'provider_error' };
    const probabilities = {} as Record<AiTellsQuestionId, number>;
    for (const id of AI_TELLS_QUESTION_IDS) {
      const value = noulProbability(answers[id]);
      if (value === null) return { status: 'error', reason: 'provider_error' };
      probabilities[id] = value;
    }
    const j = AI_TELLS_QUESTION_IDS.reduce((sum, id) => sum + probabilities[id], 0) / AI_TELLS_QUESTION_IDS.length;
    return { status: 'judged', j, probabilities };
  },
};
