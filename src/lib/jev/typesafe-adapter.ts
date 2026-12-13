


import 'server-only';
import { z } from 'zod';

import {
  checkAnswerMatchesQuestion,
  typesafeResponseSchema,
  typesafeUsageSchema,
  type TypesafeAnswer,
} from './wire';
import type { SpendAttribution } from '@/lib/spend/features';
import { UNPRICED_MERCHANT_RATE } from '@/lib/spend/prices';
import { recordSpend } from '@/lib/spend/record';
import type {
  BatchDecisionProvider,
  BatchDecisionResult,
  DecisionAnswer,
  DecisionCallOptions,
  DecisionCallResult,
  DecisionRequest,
  DecisionUsage,
} from './provider';

/**
 * Pinned Jev model id. Provenance: official TypeSafe docs (Models page),
 * verified 2026-09-22; `jev-1.13.0` is the current versioned id and the
 * aliases point at it today but move without notice.
 */
export const TYPESAFE_PINNED_MODEL = 'jev-1.13.0';

/** The only endpoint this stage may talk to (official docs: API reference). */
export const TYPESAFE_EVALUATE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

/** Candidate concurrency limit per run (spec v0.2 §5: "до 4 concurrent calls"). */
export const TYPESAFE_DEFAULT_CONCURRENCY = 4;

/** Candidate per-attempt request deadline (spec v0.2 §9: "provider 15s/request"). */
export const TYPESAFE_DEFAULT_TIMEOUT_MS = 15_000;

/** Exactly one retry on a transient failure: 429/529/network/timeout/401/403. */
export const TYPESAFE_MAX_RETRIES = 1;

/** Base backoff for a retry without a `retry-after` header. */
export const TYPESAFE_RETRY_BASE_DELAY_MS = 250;

/** Upper bound for a provider-suggested `retry-after` delay. */
const MAX_RETRY_AFTER_MS = 5_000;

export interface TypeSafeProviderConfig {
  /**
   * Server-side bearer credential. Tests and explicit composition sites inject
   * it; when omitted it resolves fail-closed from the server-only env variable
   * `TYPESAFE_API_KEY` (contract r2). An empty string is never a credential.
   */
  apiKey?: string;
  /**
   * Transport seam. Defaults to global fetch in production; tests ALWAYS inject
   * a mock here, which is the enforced no-network guarantee of this stage.
   */
  fetchImpl?: typeof fetch;
  /** Maximum concurrent in-flight HTTP calls through this instance. */
  maxConcurrency?: number;
  /** Default per-attempt deadline in milliseconds. */
  timeoutMs?: number;
  /** Retry budget on transient failures. Default 1; values >1 are rejected. */
  maxRetries?: number;
  /** Base delay for backoff without `retry-after`. */
  retryBaseDelayMs?: number;
  /** Injected delay for tests (defaults to an abortable real sleep). */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /** Who every request of this provider is attributed to. Required: an unattributed TypeSafe call does not compile. */
  spend: SpendAttribution;
}

export class TypeSafeProviderConfigError extends Error {
  constructor(detail: string) {
    super(`jev: invalid TypeSafe provider config - ${detail}`);
    this.name = 'TypeSafeProviderConfigError';
  }
}

/** The exact server-only env variable r2 provisions for the TypeSafe credential. */
export const TYPESAFE_API_KEY_ENV = 'TYPESAFE_API_KEY';

/**
 * Fail-closed credential resolution (contract r2): read the server-only env
 * variable, or throw. The thrown error names the VARIABLE - the value itself
 * never reaches a message, a log, or a result.
 */
export function resolveTypesafeApiKey(): string {
  const value = process.env[TYPESAFE_API_KEY_ENV];
  if (value === undefined || value.trim().length === 0) {
    throw new TypeSafeProviderConfigError(
      `${TYPESAFE_API_KEY_ENV} is not configured (server-only env variable); refusing to construct the TypeSafe provider without a credential`,
    );
  }
  return value;
}

/** Outcome of one HTTP attempt, before usage totals are attached. */
type AttemptOutcome =
  | {
      ok: true;
      modelVersion: string;
      answers: Record<string, DecisionAnswer>;
      

      answerIssues: Record<string, string>;
      inputTokens: number;
      outputTokens: number;
    }
  | {
      ok: false;
      kind: Extract<DecisionCallResult, { ok: false }>['kind'];
      status?: number;
      detail: string;
      retryable: boolean;
      retryAfterMs?: number;
    };

/**
 * One call's outcome after the retry budget, before it is projected onto the public result
 * shape of the requested mode: the single-question path drops `answerIssues` (a mismatch was
 * a whole-call failure there), the batch path surfaces it as `BatchDecisionResult`.
 */
type CallOutcome =
  | {
      ok: true;
      modelVersion: string;
      answers: Record<string, DecisionAnswer>;
      answerIssues: Record<string, string>;
      usage: DecisionUsage;
    }
  | Extract<DecisionCallResult, { ok: false }>;

/**
 * FIFO semaphore bounding in-flight calls. Acquisition increments inside the
 * wake callback so a release and a fresh caller can never both slip through.
 */
class ConcurrencyGate {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push(() => {
      this.active += 1;
      resolve();
    });
    return promise;
  }

  private release(): void {
    this.active -= 1;
    this.waiters.shift()?.();
  }
}

/** Usage facts of one request the transport really sent: reported tokens, or null where the response reported none. */
interface WireFacts {
  inputTokens: number | null;
  outputTokens: number | null;
}

/** Keyed by the RequestInit object the adapter sent: present only for a request that reached the transport. */
const wireFacts = new WeakMap<RequestInit, WireFacts>();

const usageBody = z.object({ usage: typesafeUsageSchema });

/** The usage a TypeSafe response reports, read whether or not its answer later passes validation. */
async function reportedUsage(response: Response): Promise<WireFacts> {
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return { inputTokens: null, outputTokens: null };
  }
  const parsed = usageBody.safeParse(json);
  return parsed.success
    ? { inputTokens: parsed.data.usage.input_tokens, outputTokens: parsed.data.usage.output_tokens }
    : { inputTokens: null, outputTokens: null };
}

/**
 * The TypeSafe transport seam (r3 F1): meter the fetch that really sends a request. Compose it INSIDE any admission gate:
 * a request the gate denies never reaches this transport, so it leaves no facts and produces no spend event. A sent
 * request that throws keeps its facts (no usage) and is recorded failed by the adapter.
 */
export function meterTypesafeWire(transport: typeof fetch): typeof fetch {
  return async (input, init) => {
    const facts: WireFacts = { inputTokens: null, outputTokens: null };
    if (init !== undefined) wireFacts.set(init, facts);
    const response = await transport(input, init);
    const usage = await reportedUsage(response.clone());
    facts.inputTokens = usage.inputTokens;
    facts.outputTokens = usage.outputTokens;
    return response;
  };
}

export function createTypeSafeProvider(config: TypeSafeProviderConfig): BatchDecisionProvider {
  const apiKey = config.apiKey ?? resolveTypesafeApiKey();
  // Same fail-closed semantics for injected and env-resolved credentials: a
  // whitespace-only value is never a credential.
  if (apiKey.trim().length === 0) throw new TypeSafeProviderConfigError('apiKey must be a non-empty string');
  if (config.maxRetries !== undefined && config.maxRetries > 1) {
    throw new TypeSafeProviderConfigError(
      `maxRetries must be <= 1 (this adapter is the single retry owner), got ${config.maxRetries}`,
    );
  }

  const fetchImpl = config.fetchImpl ?? meterTypesafeWire(globalThis.fetch);
  const defaultTimeoutMs = config.timeoutMs ?? TYPESAFE_DEFAULT_TIMEOUT_MS;
  const maxRetries = config.maxRetries ?? TYPESAFE_MAX_RETRIES;
  const retryBaseDelayMs = config.retryBaseDelayMs ?? TYPESAFE_RETRY_BASE_DELAY_MS;
  const sleep = config.sleep ?? abortableSleep;
  const gate = new ConcurrencyGate(config.maxConcurrency ?? TYPESAFE_DEFAULT_CONCURRENCY);

  return {
    providerName: 'typesafe',
    modelVersion: TYPESAFE_PINNED_MODEL,

    evaluate(request: DecisionRequest, options: DecisionCallOptions = {}): Promise<DecisionCallResult> {
      return gate.run(async () => {
        const outcome = await executeWithRetry(request, options, false);
        if (!outcome.ok) return outcome;
        // The single-question path already fails the WHOLE call on any answer mismatch, so
        // `answerIssues` is empty here by construction and the result is exactly today's.
        return {
          ok: true,
          modelVersion: outcome.modelVersion,
          answers: outcome.answers,
          usage: outcome.usage,
        };
      });
    },

    evaluateBatch(request: DecisionRequest, options: DecisionCallOptions = {}): Promise<BatchDecisionResult> {
      return gate.run(() => executeWithRetry(request, options, true));
    },
  };

  async function executeWithRetry(
    request: DecisionRequest,
    options: DecisionCallOptions,
    perQuestion: boolean,
  ): Promise<CallOutcome> {
    const callerSignal = options.signal;
    let httpAttempts = 0;
    let lastFailure: Extract<AttemptOutcome, { ok: false }> | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const outcome = await attemptOnce(request, options, perQuestion);
      httpAttempts += 1;

      if (outcome.ok) {
        return {
          ok: true,
          modelVersion: outcome.modelVersion,
          answers: outcome.answers,
          answerIssues: outcome.answerIssues,
          usage: {
            inputTokens: outcome.inputTokens,
            outputTokens: outcome.outputTokens,
            requests: httpAttempts,
            retries: httpAttempts - 1,
          },
        };
      }
      lastFailure = outcome;

      if (!outcome.retryable || attempt >= maxRetries || callerSignal?.aborted) break;
      const delayMs = retryDelayMs(outcome.retryAfterMs, retryBaseDelayMs);
      const attemptTimeoutMs = options.timeoutMs ?? defaultTimeoutMs;
      if (options.deadlineAt !== undefined && Date.now() + delayMs + attemptTimeoutMs > options.deadlineAt) break;
      try {
        await sleep(delayMs, callerSignal);
      } catch {
        break; // aborted during backoff
      }
      // A late timer or a stalled event loop can eat the deadline during backoff: recheck
      // that one full attempt still fits before the second request starts.
      if (callerSignal?.aborted) break;
      if (options.deadlineAt !== undefined && Date.now() + attemptTimeoutMs > options.deadlineAt) break;
    }

    const failure = lastFailure;
    if (!failure) {
      return {
        ok: false,
        kind: 'transient_exhausted',
        detail: 'no attempt was made',
        usage: callUsage(httpAttempts),
      };
    }
    return {
      ok: false,
      kind: failure.kind,
      status: failure.status,
      detail: failure.detail,
      usage: callUsage(httpAttempts),
    };
  }

  async function attemptOnce(
    request: DecisionRequest,
    options: DecisionCallOptions,
    perQuestion: boolean,
  ): Promise<AttemptOutcome> {
    const sent: { init?: RequestInit } = {};
    const outcome = await sendAttempt(request, options, perQuestion, sent);
    // One event per request that reached the transport, the single retry included. The facts come from the transport
    // (reported usage, whatever the answer's validity). A request the admission gate denied leaves no facts and no event.
    const facts = sent.init === undefined ? undefined : wireFacts.get(sent.init);
    if (facts === undefined) return outcome;
    recordSpend({
      provider: 'typesafe',
      operation: TYPESAFE_PINNED_MODEL,
      attribution: config.spend,
      outcome: outcome.ok ? 'ok' : 'failed',
      inputTokens: facts.inputTokens,
      cachedInputTokens: null,
      outputTokens: facts.outputTokens,
      units: null,
      unitKind: null,
      costUsd: null,
      priceRef: UNPRICED_MERCHANT_RATE,
    });
    return outcome;
  }

  async function sendAttempt(
    request: DecisionRequest,
    options: DecisionCallOptions,
    perQuestion: boolean,
    sent: { init?: RequestInit },
  ): Promise<AttemptOutcome> {
    const callerSignal = options.signal;
    const attemptTimeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    // Compose the caller's signal with this attempt's deadline; the deadline
    // restarts per attempt (spec: the 15s candidate is per request).
    const deadline = AbortSignal.timeout(attemptTimeoutMs);
    const attemptSignal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;

    const init: RequestInit = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        state: request.state,
        model: TYPESAFE_PINNED_MODEL,
        questions: request.questions,
      }),
      signal: attemptSignal,
    };
    sent.init = init;
    try {
      const response = await fetchImpl(TYPESAFE_EVALUATE_ENDPOINT, init);

      if (!response.ok) return classifyHttpFailure(response);
      return parseAndValidate(request, response, perQuestion);
    } catch (error) {
      if (callerSignal?.aborted) {
        return { ok: false, kind: 'cancelled', detail: 'caller aborted the request', retryable: false };
      }
      if (attemptSignal.aborted) {
         
        // still refuses a retry that the caller's signal or deadline would not let finish.
        return { ok: false, kind: 'timeout', detail: 'per-attempt deadline elapsed', retryable: true };
      }
      return {
        ok: false,
        kind: 'transient_exhausted',
        detail: `network error: ${error instanceof Error ? error.name : 'unknown'}`,
        retryable: true,
      };
    }
  }

  async function parseAndValidate(
    request: DecisionRequest,
    response: Response,
    perQuestion: boolean,
  ): Promise<AttemptOutcome> {
    let body: unknown;
    let text: string;
    try {
      text = await response.text();
      body = JSON.parse(text);
    } catch {
      return {
        ok: false,
        kind: 'invalid_response',
        status: 200,
        detail: 'response body is not valid JSON',
        retryable: false,
      };
    }
     
    // answering one question id twice would hand a post whichever answer came last. A batched
    // caller reads answers by id, so a duplicate key is a whole-call failure (-> the runner's
    // single-call fallback), never "last wins". The single-question path is unchanged.
    if (perQuestion) {
      const duplicate = firstDuplicateObjectKey(text);
      if (duplicate !== null) {
        return {
          ok: false,
          kind: 'invalid_response',
          status: 200,
          detail: `response repeats the key ${JSON.stringify(duplicate.slice(0, 64))} in one object`,
          retryable: false,
        };
      }
    }
    const parsed = typesafeResponseSchema.safeParse(body);
    if (!parsed.success) {
      return {
        ok: false,
        kind: 'invalid_response',
        status: 200,
        detail: `response failed runtime schema validation: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`,
        retryable: false,
      };
    }
    // The pin is enforceable, not decorative: the docs report the versioned id
    // that ANSWERED. Anything other than our pinned id (an alias resolving
    // differently, a provider-side drift) means these answers did not come
    // from the pinned model - abstain, never carry them.
    if (parsed.data.model !== TYPESAFE_PINNED_MODEL) {
      return {
        ok: false,
        kind: 'invalid_response',
        status: 200,
        detail: `answered by ${parsed.data.model}, but the pinned model is ${TYPESAFE_PINNED_MODEL}`,
        retryable: false,
      };
    }

    const answers = parsed.data.answers;
     
    // answer for a question we sent is a whole-call failure by default, because a
    // single-question caller cannot act on a partial response. A batched caller CAN: it asked
    // one independent question per subject, so the two modes report the same finding at the
    // granularity the caller can use, and never discard a sibling's valid answer.
    const usable: Record<string, DecisionAnswer> = {};
    const answerIssues: Record<string, string> = {};
    for (const [questionId, question] of Object.entries(request.questions)) {
      const answer = answers[questionId];
      const issue = !answer
        ? `${questionId}: no answer returned`
        : (() => {
            const check = checkAnswerMatchesQuestion(questionId, question, answer);
            return check.ok ? null : check.detail;
          })();
      if (issue === null) {
        usable[questionId] = answer as TypesafeAnswer as DecisionAnswer;
        continue;
      }
      if (!perQuestion) {
        return { ok: false, kind: 'invalid_response', status: 200, detail: issue, retryable: false };
      }
      answerIssues[questionId] = issue;
    }
    const extraIds = Object.keys(answers).filter((id) => !(id in request.questions));
    if (extraIds.length > 0) {
      return {
        ok: false,
        kind: 'invalid_response',
        status: 200,
        detail: `unexpected answers for unknown question ids: ${extraIds.join(', ')}`,
        retryable: false,
      };
    }

    return {
      ok: true,
      modelVersion: parsed.data.model,
      answers: usable,
      answerIssues,
      inputTokens: parsed.data.usage.input_tokens,
      outputTokens: parsed.data.usage.output_tokens,
    };
  }

  function classifyHttpFailure(response: Response): AttemptOutcome {
    const status = response.status;
    // Official docs: 429 and 529 are the retryable statuses; `retry-after` is
    // honored when present (docs: Models - Rate limits, API - Handling rate limits).
    if (status === 429 || status === 529) {
      return {
        ok: false,
        kind: 'transient_exhausted',
        status,
        detail: `retryable HTTP ${status}`,
        retryable: true,
        retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
      };
    }
    if (status === 401 || status === 403) {
      return {
        ok: false,
        kind: 'auth',
        status,
        detail: `authentication/authorization failed (HTTP ${status})`,
        retryable: true,
      };
    }
    if (status === 422) {
      return {
        ok: false,
        kind: 'invalid_request',
        status,
        detail: 'request rejected as unprocessable (HTTP 422); never retried',
        retryable: false,
      };
    }
    return {
      ok: false,
      kind: 'invalid_response',
      status,
      detail: `undocumented HTTP ${status}; not retried (docs name only 429/529 as retryable)`,
      retryable: false,
    };
  }

  function callUsage(httpAttempts: number): DecisionUsage {
    return { inputTokens: 0, outputTokens: 0, requests: httpAttempts, retries: Math.max(0, httpAttempts - 1) };
  }
}

/** `retry-after` may carry seconds (integer) or an HTTP-date; only seconds are acted on. */
function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (headerValue === null) return undefined;
  const seconds = Number(headerValue);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

function retryDelayMs(retryAfterMs: number | undefined, baseDelayMs: number): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  // Half-jittered backoff: [0.5x, 1.5x) of the base delay.
  return Math.round(baseDelayMs * (0.5 + Math.random()));
}

/**
 * The first key that occurs twice inside ONE object of a VALID JSON text, or null. The text has
 * already parsed, so the scan only tracks strings, nesting and key position: after `{` or an
 * object's `,` the next string is a key; any other string is a value. Keys are compared decoded,
 * so `"a"` and `"\u0061"` are the same key, exactly as `JSON.parse` treats them.
 */
function firstDuplicateObjectKey(text: string): string | null {
  // One frame per open container: the keys seen so far for an object, null for an array.
  const frames: Array<Set<string> | null> = [];
  let expectKey = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const keys = frames.at(-1);
      if (expectKey && keys instanceof Set) {
        const key = JSON.parse(text.slice(index, end + 1)) as string;
        if (keys.has(key)) return key;
        keys.add(key);
        expectKey = false;
      }
      index = end;
    } else if (char === '{') {
      frames.push(new Set());
      expectKey = true;
    } else if (char === '[') {
      frames.push(null);
      expectKey = false;
    } else if (char === '}' || char === ']') {
      frames.pop();
      expectKey = false;
    } else if (char === ',') {
      expectKey = frames.at(-1) instanceof Set;
    }
  }
  return null;
}

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    reject(new Error('aborted'));
    return promise;
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    reject(new Error('aborted'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  return promise;
}
