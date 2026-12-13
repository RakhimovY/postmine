


import 'server-only';

import { batchQuestionId, buildBatchQuestions } from './batch-rubric';
import { contentFingerprint } from './evaluator';
import { normalizeJevInput, type JevEvaluationInput } from './input';
import type { BatchDecisionProvider, BatchDecisionResult, DecisionAnswer, DecisionQuestion } from './provider';
import { ROAST_BINARY_QUESTION_ID, ROAST_BINARY_RUBRIC } from './roast-binary-rubric';
import { applyRoastPolicy, ROAST_POLICY_VERSION, type RoastOutcome } from './roast-policy';
import type { JevCallInfo, JevEnvelope, JevUsageTotals } from './types';
import { logJevCall } from './usage';



export const BATCH_EVALUATION_LIMITS = {
  /** State array + longest single question, serialized. */
  stateAndLongestQuestionBytes: 32_768,
  /** The whole request body, serialized exactly as the adapter sends it. */
  requestBytes: 65_536,
} as const;

/** One provider request: the array of post texts and one addressed question per element. */
export interface BatchEvaluationRequest {
  state: string[];
  questions: Record<string, DecisionQuestion>;
}

/** The measured size of one built request, in UTF-8 BYTES (never tokens - see the limits above). */
export interface BatchSizeMeasurement {
  stateAndLongestQuestionBytes: number;
  requestBytes: number;
}

/** The serialized request the adapter posts: the SAME key order the adapter uses. */
function serializeBatchRequest(request: BatchEvaluationRequest, model: string): string {
  return JSON.stringify({ state: request.state, model, questions: request.questions });
}

/**
 * Build the request of one batch. Inputs are normalized first (idempotent), so the text this
 * request carries is exactly the text the demultiplexer decides on.
 */
export function buildBatchEvaluationRequest(
  inputs: readonly JevEvaluationInput[],
): BatchEvaluationRequest {
  const texts = inputs.map((input) => normalizeJevInput(input).text);
  return { state: texts, questions: buildBatchQuestions(texts.length) };
}

/** Measure one built request against the provider's context ceilings (UTF-8 bytes, never tokens). */
export function measureBatchRequest(request: BatchEvaluationRequest, model: string): BatchSizeMeasurement {
  const encoder = new TextEncoder();
  const stateBytes = encoder.encode(JSON.stringify(request.state)).length;
  let longestQuestion = 0;
  for (const question of Object.values(request.questions)) {
    const bytes = encoder.encode(JSON.stringify(question)).length;
    if (bytes > longestQuestion) longestQuestion = bytes;
  }
  return {
    stateAndLongestQuestionBytes: stateBytes + longestQuestion,
    requestBytes: encoder.encode(serializeBatchRequest(request, model)).length,
  };
}



export function planEvaluationBatches<T>(
  items: readonly T[],
  maxBatchSize: number,
  model: string,
  textOf: (item: T) => string,
): T[][] {
  const size = Math.max(1, Math.floor(maxBatchSize));
  const batches: T[][] = [];
  let current: T[] = [];
  for (const item of items) {
    if (current.length > 0) {
      const candidate = [...current, item];
      const texts = candidate.map(textOf);
      const measured = measureBatchRequest(
        { state: texts, questions: buildBatchQuestions(texts.length) },
        model,
      );
      const fits =
        candidate.length <= size
        && measured.stateAndLongestQuestionBytes <= BATCH_EVALUATION_LIMITS.stateAndLongestQuestionBytes
        && measured.requestBytes <= BATCH_EVALUATION_LIMITS.requestBytes;
      if (fits) {
        current = candidate;
        continue;
      }
      batches.push(current);
    }
    current = [item];
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** One batched call's results, all in INPUT order. */
export interface BatchEvaluationResult {
  /** `envelopes[i]` belongs to the i-th input and to nothing else. */
  envelopes: Array<JevEnvelope<RoastOutcome>>;
  /**
   * Post i's share of the call's measured input tokens. The shares sum EXACTLY to the call
   * total, so run-level spend reports the provider's own number rather than an approximation.
   */
  inputTokenShares: number[];
  /** The transport outcome of the ONE call, for the caller's deferral decision; null when it threw. */
  call: BatchDecisionResult | null;
  /** The thrown call's message, when the call threw; otherwise null. */
  failureDetail: string | null;
}

/**
 * Deterministic apportionment of a call total across its posts: proportional to each post's
 * own text length, with the remainder given to the last post so the shares sum exactly. A
 * zero total produces zero shares (a failed call spent nothing to attribute).
 */
function apportionInputTokens(total: number, inputs: readonly JevEvaluationInput[]): number[] {
  if (inputs.length === 0) return [];
  if (total <= 0) return inputs.map(() => 0);
  const encoder = new TextEncoder();
  const weights = inputs.map((input) => Math.max(1, encoder.encode(input.text).length));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const shares: number[] = [];
  let assigned = 0;
  for (let index = 0; index < inputs.length - 1; index += 1) {
    const share = Math.floor((total * weights[index]!) / weightSum);
    shares.push(share);
    assigned += share;
  }
  shares.push(total - assigned);
  return shares;
}



function answersForPost(
  call: BatchDecisionResult | null,
  index: number,
): Record<string, DecisionAnswer> | null {
  if (call === null || !call.ok) return null;
  const questionId = batchQuestionId(index);
  const answer = call.answers[questionId];
  if (answer === undefined || questionId in call.answerIssues) return null;
  return { [ROAST_BINARY_QUESTION_ID]: answer };
}



export function needsSingleCallFallback(result: BatchEvaluationResult): boolean {
  const call = result.call;
  if (call === null) return true;
  if (call.ok) return false;
  if (call.kind === 'cancelled' || call.kind === 'auth') return false;
  return !(call.kind === 'transient_exhausted' && (call.status === 429 || call.status === 529));
}



export async function evaluateBatchWithProvider(
  provider: BatchDecisionProvider,
  rawInputs: readonly JevEvaluationInput[],
  options: { signal?: AbortSignal; runId?: string; deadlineAt?: number } = {},
): Promise<BatchEvaluationResult> {
  const inputs = rawInputs.map((input) => normalizeJevInput(input));
  const request = buildBatchEvaluationRequest(inputs);

  let call: BatchDecisionResult | null = null;
  let failureDetail: string | null = null;
  try {
    call = await provider.evaluateBatch(request, { signal: options.signal, deadlineAt: options.deadlineAt });
  } catch (error) {
    failureDetail = error instanceof Error ? error.message.slice(0, 200) : String(error);
  }

  const callUsage = call !== null && call.ok ? call.usage : null;
  const inputTokenShares = apportionInputTokens(callUsage?.inputTokens ?? 0, inputs);
  const outputTokenShares = apportionInputTokens(callUsage?.outputTokens ?? 0, inputs);
  const modelVersion = call !== null && call.ok ? call.modelVersion : provider.modelVersion;
  // ONE trace id per call: every post of the batch shares the request that decided it, and it
   
  const traceId = crypto.randomUUID();
  // The CALL totals, failed calls included: a whole-call failure still made its HTTP attempts.
  const callTotals: Omit<JevCallInfo, 'index'> = {
    id: traceId,
    posts: inputs.length,
    httpAttempts: call?.usage.requests ?? 0,
    inputTokens: call?.usage.inputTokens ?? 0,
    outputTokens: call?.usage.outputTokens ?? 0,
  };
  logJevCall(callTotals, {
    provider: provider.providerName,
    model: modelVersion,
    outcome: call === null ? 'threw' : call.ok ? 'ok' : call.kind,
    runId: options.runId,
  });

  const envelopes = inputs.map((input, index) => {
    const usage: JevUsageTotals = {
      inputTokens: inputTokenShares[index]!,
      outputTokens: outputTokenShares[index]!,
      requests: callUsage?.requests ?? 0,
      retries: callUsage?.retries ?? 0,
    };
    return {
      postId: input.postId,
      contentHash: contentFingerprint(modelVersion, ROAST_BINARY_RUBRIC.version, ROAST_POLICY_VERSION, {
        post: { text: input.text },
        question: batchQuestionId(index),
      }),
      modelVersion,
      rubricVersion: ROAST_BINARY_RUBRIC.version,
      policyVersion: ROAST_POLICY_VERSION,
      outcome: applyRoastPolicy({ input, answers: answersForPost(call, index) }),
      usage,
      evaluatedAt: new Date().toISOString(),
      traceId,
      call: { ...callTotals, index },
    };
  });

  return { envelopes, inputTokenShares, call, failureDetail };
}
