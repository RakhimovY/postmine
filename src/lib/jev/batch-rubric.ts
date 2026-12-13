


import { ROAST_BINARY_QUESTION_ID, ROAST_BINARY_RUBRIC } from './roast-binary-rubric';
import { choiceQuestion, type ChoiceQuestion } from './provider';

/**
 * The question id carrying the answer of the batch element at `index`. Distinct per index so
 * the response demultiplexes by KEY - never by position - back to its own post.
 */
export function batchQuestionId(index: number): string {
  return `${ROAST_BINARY_QUESTION_ID}[${index}]`;
}

/**
 * The single-post question the batch questions are derived from, narrowed to the `choice`
 * shape the Roast rubric is built as. A missing or non-choice question here would mean the
 * rubric changed shape under this module, which must fail loudly instead of addressing the
 * wrong rubric.
 */
function roastBinaryChoiceQuestion(): ChoiceQuestion {
  const question = ROAST_BINARY_RUBRIC.questions[ROAST_BINARY_QUESTION_ID];
  if (question === undefined || question.type !== 'choice') {
    throw new Error('jev: the Roast binary rubric does not carry one choice question');
  }
  return question;
}

/**
 * The `count` addressed questions of one batch, keyed by `batchQuestionId(index)`.
 * `count` is the number of state elements, so `posts[0]` .. `posts[count - 1]` each get
 * exactly one question and no index is left without one.
 */
export function buildBatchQuestions(count: number): Record<string, ChoiceQuestion> {
  const base = roastBinaryChoiceQuestion();
  const questions: Record<string, ChoiceQuestion> = {};
  for (let index = 0; index < count; index += 1) {
    questions[batchQuestionId(index)] = choiceQuestion(
      `${base.instructions} The state is an array of independent post texts and every element is a separate post. `
        + `Judge ONLY posts[${index}] - the single element at that exact index - and answer about no other element.`,
      base.criteria,
    );
  }
  return questions;
}
