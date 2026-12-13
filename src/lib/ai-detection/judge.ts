import 'server-only';




import { EditorialEvaluator } from '@/lib/jev/evaluator';
import { AI_TELLS_V1_RUBRIC, aiTellsPolicy } from '@/lib/jev/ai-tells-v1';
import type { DecisionProvider } from '@/lib/jev/provider';

export class AiDetectionJudgeError extends Error {
  constructor(detail: string) {
    super(`ai_detection_judge_failed:${detail}`);
    this.name = 'AiDetectionJudgeError';
  }
}

/** J: the mean "yes" probability of the four questions. */
export async function judgeAiTells(provider: DecisionProvider, text: string, options: {
  deadlineAt: number;
  timeoutMs: number;
}): Promise<number> {
  const evaluator = new EditorialEvaluator({ provider, rubric: AI_TELLS_V1_RUBRIC, policy: aiTellsPolicy });
  const envelope = await evaluator.evaluatePost(
    { postId: 'ai-detection', text, textComplete: true, language: null, hasMedia: false, suppliedContext: null },
    { deadlineAt: options.deadlineAt, timeoutMs: options.timeoutMs },
  );
  if (envelope.outcome.status !== 'judged') throw new AiDetectionJudgeError(envelope.outcome.reason);
  return envelope.outcome.j;
}
