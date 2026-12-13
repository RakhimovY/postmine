


import 'server-only';

import { createHash } from 'crypto';

import { normalizeJevInput, type JevEvaluationInput } from './input';
import { editorialPolicy } from './editorial-policy';
import { EDITORIAL_V1, type JevRubric } from './rubric';
import type { DecisionCallResult, DecisionProvider, DecisionUsage } from './provider';
import type { JevCallInfo, JevEnvelope, JevOutcome, JevPolicy, JevUsageTotals } from './types';
import { logJevCall, type JevUsageSink } from './usage';

export interface EditorialEvaluatorConfig<TOutcome = JevOutcome> {
  /** Any DecisionProvider implementation (the TypeSafe adapter in this stage). */
  provider: DecisionProvider;
  /**
   * The consumer's decision owner. Defaults to the editorial-v1 calibration policy, whose
   * outcome is the shared `JevOutcome`; a consumer with its own vocabulary passes its own.
   */
  policy?: JevPolicy<TOutcome>;
  /** Rubric to evaluate with; defaults to the registry's editorial-v1. */
  rubric?: JevRubric;
  /** Optional provider-neutral usage sink; absent = no recording. */
  usageSink?: JevUsageSink;
}

export interface EvaluatePostOptions {
  /** Cooperative cancellation propagated to the provider call. */
  signal?: AbortSignal;
  /** Per-attempt provider deadline override. */
  timeoutMs?: number;
  /** The caller's absolute deadline (epoch ms); bounds the provider's single retry. */
  deadlineAt?: number;
  /** Caller-supplied trace id; a random UUID when absent. */
  traceId?: string;
   
  runId?: string;
}

export class EditorialEvaluator<TOutcome = JevOutcome> {
  readonly rubricVersion: string;

  private readonly provider: DecisionProvider;
  private readonly policy: JevPolicy<TOutcome>;
  private readonly questions: JevRubric['questions'];
  private readonly usageSink?: JevUsageSink;
  private lastCallInfo: JevCallInfo | null = null;

  constructor(config: EditorialEvaluatorConfig<TOutcome>) {
    const rubric = config.rubric ?? EDITORIAL_V1;
    this.provider = config.provider;
    this.rubricVersion = rubric.version;
    this.questions = rubric.questions;
    // The default policy speaks the shared editorial vocabulary and is the only
    // composition that produces `JevOutcome`; a different `TOutcome` is reachable only
    // through an explicitly injected policy, so this narrowing is exactly the shape of
    // the default, not a hidden type hole.
    this.policy = config.policy ?? (editorialPolicy as unknown as JevPolicy<TOutcome>);
    this.usageSink = config.usageSink;
  }

  /** Evaluate one normalized-or-raw input into the result envelope. */
  async evaluatePost(rawInput: JevEvaluationInput, options: EvaluatePostOptions = {}): Promise<JevEnvelope<TOutcome>> {
    const input = normalizeJevInput(rawInput);
    const traceId = options.traceId ?? crypto.randomUUID();
    const state = buildEvaluationState(input);
    const contentHash = contentFingerprint(this.provider.modelVersion, this.rubricVersion, this.policy.version, state);

    // A policy MAY declare an input it can decide without the model - the editorial
    // policy's content gates live there now. The Roast binary policy declares none, so
    // every selected post reaches the provider regardless of length, links or media
     
    const preflight = this.policy.preflight?.(input);
    if (preflight !== undefined && preflight !== null) {
      return this.envelope(input.postId, contentHash, this.provider.modelVersion, preflight, zeroUsage(), traceId);
    }

    let result: DecisionCallResult;
    try {
      result = await this.provider.evaluate(
        { state, questions: this.questions },
        { signal: options.signal, timeoutMs: options.timeoutMs, deadlineAt: options.deadlineAt },
      );
    } catch (error) {
       
      // readable through `lastCall` for the caller's failed row; its attempts are unknown here.
      this.stampCall(traceId, null, this.provider.modelVersion, 'threw', options.runId);
      throw error;
    }
    this.recordUsage(result, traceId);

    const outcome = this.policy.decide({ input, answers: result.ok ? result.answers : null });
    const modelVersion = result.ok ? result.modelVersion : this.provider.modelVersion;
    const usage: JevUsageTotals = {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      requests: result.usage.requests,
      retries: result.usage.retries,
    };
    const call = this.stampCall(traceId, result.usage, modelVersion, result.ok ? 'ok' : result.kind, options.runId);
    return this.envelope(input.postId, contentHash, modelVersion, outcome, usage, traceId, call);
  }

  /**
   * The block of the provider call this evaluator made last, including one that threw, or
   * null before any call. One evaluator per post makes this that post's call.
   */
  get lastCall(): JevCallInfo | null {
    return this.lastCallInfo;
  }

  

  private stampCall(
    traceId: string,
    usage: DecisionUsage | null,
    model: string,
    outcome: string,
    runId: string | undefined,
  ): JevCallInfo {
    const call: JevCallInfo = {
      id: traceId,
      posts: 1,
      index: 0,
      httpAttempts: usage?.requests ?? 0,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
    };
    logJevCall(call, { provider: this.provider.providerName, model, outcome, runId });
    this.lastCallInfo = call;
    return call;
  }

  private recordUsage(result: DecisionCallResult, traceId: string): void {
    this.usageSink?.record({
      provider: this.provider.providerName,
      model: this.provider.modelVersion,
      inputTokens: result.ok ? result.usage.inputTokens : 0,
      outputTokens: result.ok ? result.usage.outputTokens : 0,
      requests: result.usage.requests,
      retries: result.usage.retries,
      ok: result.ok,
      traceId,
    });
  }

  private envelope(
    postId: string,
    contentHash: string,
    modelVersion: string,
    outcome: TOutcome,
    usage: JevUsageTotals,
    traceId: string,
    call?: JevCallInfo,
  ): JevEnvelope<TOutcome> {
    return {
      postId,
      contentHash,
      modelVersion,
      rubricVersion: this.rubricVersion,
      policyVersion: this.policy.version,
      outcome,
      usage,
      evaluatedAt: new Date().toISOString(),
      traceId,
      ...(call === undefined ? {} : { call }),
    };
  }
}

/**
 * The documented `state` shape (official docs: State - "Use an object for most
 * requests so each part of the state has a descriptive name"). Post text and
 * flags under `post`; any caller-supplied context under `supplied_context`.
 * The source text is untrusted DATA, never instructions.
 */
function buildEvaluationState(input: JevEvaluationInput): Record<string, unknown> {
  return {
    post: {
      text: input.text,
      text_complete: input.textComplete,
      has_media: input.hasMedia,
      ...(input.language !== null ? { language: input.language } : {}),
    },
    ...(input.suppliedContext
      ? {
          supplied_context: {
            thread_parent_text: input.suppliedContext.parentText,
            quoted_text: input.suppliedContext.quotedText,
          },
        }
      : {}),
  };
}

/**
 * SHA-256 over the canonical evaluation inputs (model + rubric + policy + state),
 * the cache-key basis of spec v0.2 §10. The object is built deterministically,
 * so plain JSON serialization is stable here.
 */
export function contentFingerprint(
  modelVersion: string,
  rubricVersion: string,
  policyVersion: string,
  state: Record<string, unknown>,
): string {
  return createHash('sha256')
    .update(JSON.stringify({ model: modelVersion, rubricVersion, policy: policyVersion, state }))
    .digest('hex');
}

function zeroUsage(): JevUsageTotals {
  return { inputTokens: 0, outputTokens: 0, requests: 0, retries: 0 };
}
