


// ─── Typed evaluation questions (System One primitives, provider-neutral) ────

/** A yes/no question. Returns the probability the answer is yes. */
export interface NoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true?: string; false?: string };
}

/** Picks one option from a set we define; returns the choice + full distribution. */
export interface ChoiceQuestion {
  type: 'choice';
  instructions: string;
  /** Option -> description. Max 255 options per the official API docs. */
  criteria: Record<string, string | null>;
}

/** Rates the state along an ordered rubric; returns a probability-weighted value. */
export interface ScoreQuestion {
  type: 'score';
  instructions: string;
  /** Ordered level descriptions. 2..10 levels per the official API docs. */
  criteria: string[];
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export function noulQuestion(instructions: string, criteria?: { true?: string; false?: string }): NoulQuestion {
  return criteria ? { type: 'noul', instructions, criteria } : { type: 'noul', instructions };
}

export function choiceQuestion(instructions: string, criteria: Record<string, string | null>): ChoiceQuestion {
  return { type: 'choice', instructions, criteria };
}

export function scoreQuestion(instructions: string, criteria: string[]): ScoreQuestion {
  if (criteria.length < 2 || criteria.length > 10) {
    throw new Error(`jev: score question needs 2..10 levels, got ${criteria.length}`);
  }
  return { type: 'score', instructions, criteria };
}

// ─── Request / result ─────────────────────────────────────────────────────────

/** JSON-serializable evaluation payload sent as the provider `state`. */
export type DecisionState = string | Record<string, unknown> | unknown[];

export interface DecisionRequest {
  state: DecisionState;
  /** Question id -> typed question. Answers come back under the same ids. */
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
}

export interface DecisionCallOptions {
  /** Cooperative cancellation; aborting stops the request and any pending retry. */
  signal?: AbortSignal;
  /** Per-attempt timeout in milliseconds. */
  timeoutMs?: number;
  /**
   * The caller's absolute deadline (epoch ms). A provider starts a retry only when its backoff
   * plus one full attempt still fits before it; absent = only the signal bounds the retry.
   */
  deadlineAt?: number;
}

/** Provider-neutral usage for one call (tokens + HTTP request counts). */
export interface DecisionUsage {
  inputTokens: number;
  outputTokens: number;
  requests: number;
  retries: number;
}

/** Why a call did not produce validated answers. */
export type DecisionFailureKind =
  /** Caller aborted before or during the call. */
  | 'cancelled'
  /** The per-attempt deadline elapsed (on the last attempt, when a retry was allowed). */
  | 'timeout'
  /** 401/403 (on the last attempt, when a retry was allowed). */
  | 'auth'
  /** 4xx request/config problem (e.g. 422) - never retried. */
  | 'invalid_request'
  /** 429/529 (or network errors) after the retry budget was exhausted. */
  | 'transient_exhausted'
  /** 200 whose body failed runtime validation, or a non-retryable HTTP status. */
  | 'invalid_response';

/**
 * A validated answer of one of the three primitive kinds. The adapter
 * guarantees `type` matches the question sent under the same id and that
 * choice/score answers speak exactly our option/level vocabulary.
 */
export type DecisionAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: 'score'; score: number; legend: Record<string, string>; probabilities: Record<string, number>; confidence: number };

export type DecisionCallResult =
  | {
      ok: true;
      /** The versioned model id that answered (from the response, not our constant). */
      modelVersion: string;
      /** Question id -> runtime-validated answer. */
      answers: Record<string, DecisionAnswer>;
      usage: DecisionUsage;
    }
  | {
      ok: false;
      kind: DecisionFailureKind;
      /** HTTP status when the failure came from a response. */
      status?: number;
      detail: string;
      usage: DecisionUsage;
    };

/**
 * The reusable decision-provider surface. `modelVersion` is the PINNED model id
 * this instance evaluates with (never a mutable alias like `jev-latest`).
 * `providerName` is the lowercase id used in usage records.
 */
export interface DecisionProvider {
  readonly providerName: string;
  readonly modelVersion: string;
  evaluate(request: DecisionRequest, options?: DecisionCallOptions): Promise<DecisionCallResult>;
}



export type BatchDecisionResult =
  | {
      ok: true;
      /** The versioned model id that answered (from the response, not our constant). */
      modelVersion: string;
      /** Question id -> runtime-validated answer. An unusable answer is ABSENT here. */
      answers: Record<string, DecisionAnswer>;
      /** Question id -> why its answer is unusable. Every requested id is in exactly one of `answers` / `answerIssues`. */
      answerIssues: Record<string, string>;
      usage: DecisionUsage;
    }
  | Extract<DecisionCallResult, { ok: false }>;

/**
 * A provider that can evaluate a WHOLE batch of independent questions in ONE call.
 *
 * Declared as a SEPARATE capability rather than added to `DecisionProvider`: a composition
 * whose provider cannot answer several indexed questions in one request keeps the exact
 * contract it has today, and every existing implementation (the demo provider, the
 * injected fixtures) stays valid without a change. A caller that wants batching asks
 * `isBatchDecisionProvider` first and otherwise keeps the single-question path.
 */
export interface BatchDecisionProvider extends DecisionProvider {
  evaluateBatch(request: DecisionRequest, options?: DecisionCallOptions): Promise<BatchDecisionResult>;
}

/** True when this provider implements the batch capability (never true for a plain one). */
export function isBatchDecisionProvider(provider: DecisionProvider): provider is BatchDecisionProvider {
  return typeof (provider as Partial<BatchDecisionProvider>).evaluateBatch === 'function';
}
