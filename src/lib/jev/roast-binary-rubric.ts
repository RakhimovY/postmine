


import { choiceQuestion } from './provider';
import type { JevRubric } from './rubric';

/** The single question id of the Roast binary rubric. */
export const ROAST_BINARY_QUESTION_ID = 'text_quality';

/** Version of the binary rubric AND its decision function (see `roast-policy.ts`). */
export const ROAST_BINARY_VERSION = 'roast-binary-v1';

/** The two product outcomes, in option order. Nothing else exists. */
export const ROAST_BINARY_VERDICTS = ['ai_slop', 'not_ai_slop'] as const;

export type RoastBinaryVerdict = (typeof ROAST_BINARY_VERDICTS)[number];

export function isRoastBinaryVerdict(value: string): value is RoastBinaryVerdict {
  return (ROAST_BINARY_VERDICTS as readonly string[]).includes(value);
}

const TEXT_QUALITY = choiceQuestion(
  'Judge the supplied post text on its own. Does it carry concrete substance, or is it filler whose content could be swapped into any post on any topic? '
    + 'Weigh the whole supplied text, however short: a single concrete observation, number, named tool or worked-out claim is substance, not filler. '
    + 'Judge only what the text says - never speculate about who or what produced it, and never treat a link, a quote or attached media as a reason to withhold a judgement.',
  {
    ai_slop:
      'Filler: interchangeable platitude or generic advice, a claim restated in the same words without development, or a hook whose real point is the replies, likes, reposts or follows it asks for. Nothing concrete is contributed.',
    not_ai_slop:
      'Substance: the text contributes something particular - a specific action, observation, result, failure, example, number, named tool or condition, or a claim that is actually developed. A short, plain or non-native-text post can still carry substance.',
  },
);

/**
 * The binary rubric. One question, two options, no third outcome and no abstention
 * option: every successfully classified post lands on exactly one of the two.
 */
export const ROAST_BINARY_RUBRIC: JevRubric = Object.freeze({
  version: ROAST_BINARY_VERSION,
  questions: Object.freeze({ [ROAST_BINARY_QUESTION_ID]: TEXT_QUALITY }),
});
