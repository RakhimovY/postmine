


import 'server-only';
import {
  generateObject,
  generateText,
  LoadAPIKeyError,
  NoObjectGeneratedError,
  Output,
  RetryError,
  streamText,
  APICallError,
  type FinishReason,
  type LanguageModel,
} from 'ai';
import type { z } from 'zod';
import {
  POLICY_FALLBACK_RUNG,
  POLICY_LADDER,
  POLICY_PRIMARY_RUNG,
  type LlmProvider,
  type ModelRung,
  type PolicyReasoningEffort,
  isGemini36Plus,
  rungCallProviderOptions,
} from './model-ladder';
import { logEvent, logWarn } from '@/lib/log';
import type { SpendAttribution } from '@/lib/spend/features';
import { priceLlmCall } from '@/lib/spend/prices';
import { recordSpend } from '@/lib/spend/record';
import {
  deriveSchemaConstraints,
  type SchemaConstraintWarning,
} from './schema-constraints';

/** Default per-attempt budget of every policy step when the caller names none. */
const PRIMARY_TIMEOUT_MS = 12_000;
/** Chat per-attempt budget (spec §5): first chunk 12s, total 20s, for every policy step. */
export const CHAT_STREAM_PRIMARY_TIMEOUT = { firstChunkMs: 12_000, totalMs: 20_000 } as const;

/**
 * The worst-case model time of one policy walk whose every attempt runs the same per-attempt
 * budget: the primary, its retry and the fallback. Callers size their outer deadlines by it.
 */
export function policyWalkBudgetMs(perAttemptMs: number): number {
  return POLICY_LADDER.length * perAttemptMs;
}

/** Legacy name (parse/classify/planner callers, incl. find-clients): resolves to the policy. */
export const PARSE_LADDER: readonly ModelRung[] = POLICY_LADDER;

/**
 * Router failure category of one attempt. Only this allowlisted value reaches logs and metrics;
 * provider messages never do.
 */
export type LlmErrorCategory =
  | 'overloaded'
  | 'rate_limited'
  | 'quota'
  | 'server_error'
  | 'network'
  | 'timeout'
  | 'empty_output'
  | 'invalid_output'
  | 'auth'
  | 'bad_request'
  | 'aborted'
  | 'unknown';



const RETRYABLE_CATEGORIES: ReadonlySet<LlmErrorCategory> = new Set([
  'overloaded', 'server_error', 'network', 'empty_output', 'invalid_output',
]);
/** Failures that no amount of waiting fixes: the call ends `llm_unavailable`. */
const UNAVAILABLE_CATEGORIES: ReadonlySet<LlmErrorCategory> = new Set(['auth', 'quota', 'bad_request', 'unknown']);

 
const RETRY_BACKOFF_BASE_MS = 250;

/** The wait before a same-provider retry, jittered over [base, 2*base) so parallel calls do not retry in lockstep. */
function sameProviderRetryDelayMs(random: () => number = Math.random): number {
  return RETRY_BACKOFF_BASE_MS + Math.floor(random() * RETRY_BACKOFF_BASE_MS);
}

/** Resolves after `ms`, or at once when the caller aborts: a cancelled walk never sends the retry it was waiting for. */
function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  const onAbort = () => { clearTimeout(timer); resolve(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  return promise.finally(() => signal?.removeEventListener('abort', onAbort));
}

/**
 * OpenAI 429 billing/quota codes (https://developers.openai.com/api/docs/guides/error-codes):
 * "Retrying billing, spend, or quota errors won't restore API access". `error.type` may also be
 * `insufficient_quota`.
 */
const OPENAI_QUOTA_CODES: Record<string, true> = {
  insufficient_quota: true,
  credit_balance_exhausted: true,
  organization_spend_limit_exceeded: true,
  project_spend_limit_exceeded: true,
  organization_usage_limit_exceeded: true,
};

type PolicyRole = 'primary' | 'retry' | 'fallback';

interface PolicyStep {
  rung: ModelRung;
  role: PolicyRole;
  /** 1-based attempt number within this call. */
  attempt: number;
  provider: LlmProvider;
}

/** One failed attempt, as carried by LlmRouterError. */
export interface LlmAttemptFailure {
  modelId: string;
  provider: LlmProvider;
  attempt: number;
  category: LlmErrorCategory;
}

/**
 * The typed give-up error (spec §5 step 4). `llm_unavailable` when any attempt failed for a reason
 * waiting will not fix (auth, bad request, unknown); otherwise `llm_overloaded`. `category` is the
 * last attempt's category, or `giveUpCategory` when the walk ended before another attempt could start
 * (a caller deadline during the same-provider backoff; `attempts` lists only attempts that were sent).
 * `cause` is the last provider/SDK error (never logged), so a caller that shrinks its input on a
 * structured-output failure reads it via `structuredOutputCause`.
 */
export class LlmRouterError extends Error {
  readonly code: 'llm_overloaded' | 'llm_unavailable';
  readonly category: LlmErrorCategory;
  readonly attempts: readonly LlmAttemptFailure[];

  constructor(attempts: readonly LlmAttemptFailure[], cause: unknown, giveUpCategory?: LlmErrorCategory) {
    const code = attempts.some((a) => UNAVAILABLE_CATEGORIES.has(a.category))
      ? 'llm_unavailable'
      : 'llm_overloaded';
    super(code, { cause });
    this.name = 'LlmRouterError';
    this.code = code;
    this.category = giveUpCategory ?? attempts.at(-1)?.category ?? 'unknown';
    this.attempts = attempts;
  }
}

/** A model answered with nothing usable (empty text or a gate-rejected parse). */
class LadderOutputError extends Error {
  constructor(name: 'EmptyOutputError' | 'GateRejectedError') {
    super(name);
    this.name = name;
  }
}

/** Token usage of the winning attempt, so credits are charged to the model that answered. */
export interface LadderUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

 
export interface LadderRouteMeta {
  provider: LlmProvider;
  /** 1-based attempt number that produced the result. */
  attempt: number;
  usage: LadderUsage;
}

 
export interface RungAttempt {
  /** The rung's model id. */
  modelId: string;
   
  provider?: LlmProvider;
   
  errorCategory?: LlmErrorCategory | null;
  /** 1-based attempt number within the policy walk (1 primary, 2 retry or fallback, 3 fallback). */
  rung: number;
  /** RAW latency of THIS generateObject call (ms). */
  durationMs: number;
  /** True when the call was aborted by the per-rung timeout (an AbortError / TimeoutError). */
  timeoutHit: boolean;
  /** Prompt LENGTH (chars) - never the prompt body. */
  promptChars: number;
   
  schemaName?: string;
  task?: 'classify' | 'insights' | 'niche' | 'draft';
  batchSize?: number;
  timeoutMs?: number;
   
  promptCharsBeforeConstraints?: number;
   
  schemaConstraintChars?: number;
  /** Provider-reported input tokens for cost accounting, or null when unavailable. */
  inputTokens: number | null;
  /** Provider-reported output tokens, including thinking when the provider bills it, or null. */
  outputTokens: number | null;
  /** Reasoning/thinking tokens this call burned (from usage), or null when unknown. */
  reasoningTokens: number | null;
  /** Provider-reported cached input tokens, or null when unavailable. */
  cachedTokens?: number | null;
  /** Provider-reported tool-use tokens, or null when unavailable. */
  toolUseTokens?: number | null;
  /** Provider-reported total tokens, or null when unavailable. */
  totalTokens?: number | null;
  /** Provider-native total input tokens for the call, or null when unavailable. */
  totalInputTokens?: number | null;
  /** Provider-native output tokens excluding thoughts, or null when unavailable. */
  totalOutputTokens?: number | null;
  /** Provider-native thought tokens, or null when unavailable. */
  totalThoughtTokens?: number | null;
  /** Provider finish reason for this attempt, or null when the SDK did not expose one. */
  finishReason: FinishReason | null;
  /** null on success; the error's class name on failure. */
  errorName: string | null;
  

  gateRejected?: boolean;
  

  schemaConstraintWarnings?: readonly SchemaConstraintWarning[];
}

interface LadderObjectOpts<T> {
  schema: z.ZodType<T>;
  /** Who this call's spend is attributed to. Required: an unattributed router call does not compile. */
  spend: SpendAttribution;
  /** OpenAI-only strict structured-output opt-in; omitted/false preserves the rung defaults. */
  strictJsonSchema?: boolean;
  diagnosticContext?: { task: NonNullable<RungAttempt['task']>; batchSize: number };
  prompt: string;
  maxOutputTokens?: number;
  

  ladder?: readonly ModelRung[];
  

  temperature?: number;
  /**
   * W7: an OUTER hard abort that bounds the WHOLE ladder walk (not just one rung). Combined with each
   * rung's own PER_RUNG_TIMEOUT_MS via AbortSignal.any, so a FORCED classify running under an already-
   * spent find budget cannot walk every rung for ~60s - it aborts in seconds. Undefined = today's
   * behavior (per-rung timeout only).
   */
  abortSignal?: AbortSignal;
  

  perRungTimeoutMs?: number | readonly number[];
  

  onRungAttempt?: (attempt: RungAttempt) => void;
  

  accept?: (object: T, attempt: RungAttempt) => boolean;
}

interface PreparedLadderObjectOpts<T> extends LadderObjectOpts<T> {
  schemaName: string;
  schemaConstraintWarnings: readonly SchemaConstraintWarning[];
  promptCharsBeforeConstraints: number;
  schemaConstraintChars: number;
}



function reasoningTokensFrom(usage: unknown, providerMetadata: unknown): number | null {
  try {
    const u = usage as { outputTokenDetails?: { reasoningTokens?: number } } | undefined;
    const gMeta = (
      providerMetadata as { google?: { usageMetadata?: { thoughtsTokenCount?: number } } } | undefined
    )?.google;
    return (
      u?.outputTokenDetails?.reasoningTokens ??
      gMeta?.usageMetadata?.thoughtsTokenCount ??
      null
    );
  } catch {
    return null;
  }
}

function tokenCountFrom(
  usage: unknown,
  field: 'inputTokens' | 'outputTokens' | 'totalTokens',
): number | null {
  try {
    const raw = (usage as Record<string, unknown> | undefined)?.[field];
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
      ? Math.floor(raw)
      : null;
  } catch {
    return null;
  }
}

function cachedTokensFrom(usage: unknown): number | null {
  try {
    const raw = (usage as { inputTokenDetails?: { cacheReadTokens?: unknown } } | undefined)
      ?.inputTokenDetails?.cacheReadTokens;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  } catch {
    return null;
  }
}

function toolUseTokensFrom(providerMetadata: unknown): number | null {
  try {
    const raw = (providerMetadata as { google?: { usageMetadata?: { toolUsePromptTokenCount?: unknown } } } | undefined)
      ?.google?.usageMetadata?.toolUsePromptTokenCount;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  } catch {
    return null;
  }
}

function googleUsageCount(providerMetadata: unknown, field: 'promptTokenCount' | 'candidatesTokenCount' | 'thoughtsTokenCount' | 'totalTokenCount'): number | null {
  try {
    const metadata = (providerMetadata as { google?: { usageMetadata?: Record<string, unknown> } } | undefined)
      ?.google?.usageMetadata;
    const raw = metadata?.[field];
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  } catch {
    return null;
  }
}

function usageAttemptFields(usage: unknown, providerMetadata: unknown) {
  const inputTokens = tokenCountFrom(usage, 'inputTokens');
  const outputTokens = tokenCountFrom(usage, 'outputTokens');
  const reasoningTokens = reasoningTokensFrom(usage, providerMetadata);
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedTokens: cachedTokensFrom(usage),
    toolUseTokens: toolUseTokensFrom(providerMetadata),
    totalTokens: googleUsageCount(providerMetadata, 'totalTokenCount') ?? tokenCountFrom(usage, 'totalTokens'),
    totalInputTokens: googleUsageCount(providerMetadata, 'promptTokenCount') ?? inputTokens,
    totalOutputTokens: googleUsageCount(providerMetadata, 'candidatesTokenCount')
      ?? (outputTokens !== null && reasoningTokens !== null ? Math.max(0, outputTokens - reasoningTokens) : outputTokens),
    totalThoughtTokens: googleUsageCount(providerMetadata, 'thoughtsTokenCount') ?? reasoningTokens,
  };
}

/**
 * The failure category of one attempt. Structured signals first (SDK error classes, HTTP status);
 * the provider message is read only to spot Google's "high demand" / UNAVAILABLE / overloaded
 * wording and is never logged. A caller signal aborted by its own deadline (`TimeoutError`
 * reason, e.g. AbortSignal.timeout) is an operation timeout, not a user cancellation.
 */
function classifyLlmError(err: unknown, callerSignal: AbortSignal | undefined): LlmErrorCategory {
  if (callerSignal?.aborted) {
    const reason: unknown = callerSignal.reason;
    return reason instanceof Error && reason.name === 'TimeoutError' ? 'timeout' : 'aborted';
  }
  if (RetryError.isInstance(err)) return classifyLlmError(err.lastError, callerSignal);
  if (err instanceof LadderOutputError) {
    return err.name === 'EmptyOutputError' ? 'empty_output' : 'invalid_output';
  }
  // A token-cap truncation is an unusable answer, even when reasoning ate every output token.
  if (NoObjectGeneratedError.isInstance(err)) {
    return err.finishReason === 'length' || err.text?.trim() ? 'invalid_output' : 'empty_output';
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'timeout';
  if (LoadAPIKeyError.isInstance(err)) return 'auth';
  const status = normalizedStatusOf(err);
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return isOpenAIQuotaError(err) ? 'quota' : 'rate_limited';
  if (status === 503 || status === 529) return 'overloaded';
  if (status !== null && status >= 500) return 'server_error';
  const message = err instanceof Error ? err.message : '';
  if (/high demand|overloaded|\bUNAVAILABLE\b/iu.test(message)) return 'overloaded';
  if (/RESOURCE_EXHAUSTED/u.test(message)) return 'rate_limited';
  if (status !== null) return 'bad_request';
  if (
    err instanceof Error &&
    ['AI_TypeValidationError', 'TypeValidationError', 'AI_JSONParseError', 'JSONParseError', 'ZodError']
      .includes(err.name)
  ) {
    return 'invalid_output';
  }
  if (APICallError.isInstance(err) || isNetworkError(err)) return 'network';
  return 'unknown';
}

/** A dropped connection: undici `fetch failed` or a socket error code on the error or its cause. */
function isNetworkError(err: unknown): boolean {
  for (let current: unknown = err, depth = 0; current && depth < 3; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_\w+)$/u.test(code)) {
      return true;
    }
    if (current instanceof TypeError && current.message === 'fetch failed') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Shared safe diagnostic for real provider-schema probes and normal ladder failures. */
export function isStructuredSchemaRejection(error: unknown): boolean {
  if (normalizedStatusOf(error) !== 400 || typeof error !== 'object' || error === null) return false;
  const detail = String(('param' in error ? error.param : '') ?? '')
    + String(('message' in error ? error.message : '') ?? '');
  return /(?:schema|response_format|response_json_schema)/iu.test(detail);
}

/** One `[ladder]` line per attempt: allowlisted fields only, never provider text. Never throws. */
function logAttempt(
  step: PolicyStep,
  durationMs: number,
  failure: { error: unknown; category: LlmErrorCategory } | null,
  facts?: RungAttempt,
  firstChunkMs: number | null = null,
): void {
  try {
    const base = {
      model: step.rung.modelId,
      provider: step.provider,
      attempt: step.attempt,
      role: step.role,
      duration_ms: Math.round(durationMs),
      first_chunk_ms: firstChunkMs,
      input_tokens: facts?.inputTokens ?? null,
      cached_tokens: facts?.cachedTokens ?? null,
      output_tokens: facts?.outputTokens ?? null,
      reasoning_tokens: facts?.reasoningTokens ?? null,
      task: facts?.task ?? null,
      batch_size: facts?.batchSize ?? null,
      input_chars: facts?.promptChars ?? null,
      timeout_ms: facts?.timeoutMs ?? null,
    };
    if (!failure) {
      logEvent('ladder', 'attempt', { ...base, outcome: 'ok' });
      return;
    }
    if (failure.category === 'aborted') {
      logEvent('ladder', 'attempt', { ...base, outcome: 'aborted' });
      return;
    }
    const status = normalizedStatusOf(failure.error);
    logWarn('ladder', 'attempt_failed', {
      ...base,
      category: failure.category,
      error_class: errorNameOf(failure.error),
      timeout: failure.category === 'timeout',
      schema_rejected: failure.category === 'bad_request' && isStructuredSchemaRejection(failure.error),
      ...(status === null ? {} : { status }),
    });
  } catch {
    /* a logging failure must never break the router */
  }
}

/** Token counts of one attempt for spend recording; null = the provider reported no such count. */
interface AttemptTokens {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
}

type StepOutcome<R> =
  | { value: R; facts?: RungAttempt; firstChunkMs?: number | null; tokens?: AttemptTokens }
  /** `final`: stop the walk and rethrow this error as-is (a stream that already showed output). */
  | { error: unknown; category: LlmErrorCategory; final?: boolean; facts?: RungAttempt; firstChunkMs?: number | null; tokens?: AttemptTokens };



function recordAttemptSpend<R>(spend: SpendAttribution, step: PolicyStep, outcome: StepOutcome<R>): void {
  const tokens = outcome.tokens ?? (outcome.facts
    ? { inputTokens: outcome.facts.inputTokens, cachedInputTokens: outcome.facts.cachedTokens ?? null, outputTokens: outcome.facts.outputTokens }
    : { inputTokens: null, cachedInputTokens: null, outputTokens: null });
  const { inputTokens, cachedInputTokens, outputTokens } = tokens;
  const priced = inputTokens !== null && outputTokens !== null
    ? priceLlmCall(step.rung.modelId, { inputTokens, cachedInputTokens: cachedInputTokens ?? 0, outputTokens }, new Date())
    : null;
  recordSpend({
    provider: step.provider, operation: step.rung.modelId, attribution: spend,
    outcome: 'value' in outcome ? 'ok' : 'failed',
    inputTokens, cachedInputTokens, outputTokens, units: null, unitKind: null,
    costUsd: priced?.costUsd ?? null, priceRef: priced?.priceRef ?? null,
  });
}

/** Extra limits for a caller that drives its own model call through the policy (adapt). */
interface WalkControl {
  /** Hard cap on attempts in this walk (the adapt `attempts` dep). */
  maxAttempts?: number;
  /** `performance.now()` deadline: no attempt starts once it has passed. */
  deadlineAt?: number;
}

/**
 * Walk the policy, recording one spend event as each attempt ends. Recording starts the write and returns
 * at once: the walk, its attempts, admissions and deadlines do not depend on the spend sink.
 */
function walkPolicy<R>(
  callerSignal: AbortSignal | undefined,
  spend: SpendAttribution,
  run: (step: PolicyStep) => Promise<StepOutcome<R>>,
  control: WalkControl = {},
): Promise<{ value: R } | { error: unknown }> {
  return walkAttempts(callerSignal, run, control, (step, outcome) => recordAttemptSpend(spend, step, outcome));
}

/**
 * Walk the policy. `run` performs ONE attempt and reports its outcome; the walk decides the next
 * step, logs every attempt, and ends with the value or the error to throw.
 */
async function walkAttempts<R>(
  callerSignal: AbortSignal | undefined,
  run: (step: PolicyStep) => Promise<StepOutcome<R>>,
  control: WalkControl,
  onAttempt: (step: PolicyStep, outcome: StepOutcome<R>) => void,
): Promise<{ value: R } | { error: unknown }> {
  const failures: Array<LlmAttemptFailure & { error: unknown }> = [];
  const attemptFailures = (): LlmAttemptFailure[] => failures.map(({ modelId, provider, attempt, category }) => ({ modelId, provider, attempt, category }));
  let role: PolicyRole | null = 'primary';
  while (role) {
    const rung = role === 'fallback' ? POLICY_FALLBACK_RUNG : POLICY_PRIMARY_RUNG;
    const step: PolicyStep = {
      rung,
      role,
      attempt: failures.length + 1,
      provider: rung.provider ?? 'google',
    };
    if (control.maxAttempts !== undefined && step.attempt > control.maxAttempts) break;
    if (control.deadlineAt !== undefined && performance.now() >= control.deadlineAt) break;
    const startedAt = performance.now();
    const outcome = await run(step);
    onAttempt(step, outcome);
    if ('value' in outcome) {
      logAttempt(step, performance.now() - startedAt, null, outcome.facts, outcome.firstChunkMs);
      return outcome;
    }
    logAttempt(step, performance.now() - startedAt, outcome, outcome.facts, outcome.firstChunkMs);
    if (outcome.category === 'aborted' || outcome.final) throw outcome.error;
    failures.push({
      modelId: rung.modelId,
      provider: step.provider,
      attempt: step.attempt,
      category: outcome.category,
      error: outcome.error,
    });
    // The caller's own deadline has passed: no further attempt can run, give up typed.
    if (callerSignal?.aborted) break;
    role = role === 'primary' && RETRYABLE_CATEGORIES.has(outcome.category)
      ? 'retry'
      : role === 'fallback'
        ? null
        : 'fallback';
    // Only a same-provider retry waits: the fallback provider is a different endpoint and is called at once.
    if (role === 'retry') {
      await sleepUnlessAborted(sameProviderRetryDelayMs(), callerSignal);
      if (callerSignal?.aborted) {
        // The caller ended during the wait, so no retry is sent. A user abort surfaces as itself; a caller deadline
        // gives up typed as timeout, while the attempts list keeps only the provider attempts that were actually sent.
        const category = classifyLlmError(undefined, callerSignal);
        if (category === 'aborted') throw callerSignal.reason;
        return { error: new LlmRouterError(attemptFailures(), callerSignal.reason, category) };
      }
    }
  }
  return {
    error: new LlmRouterError(
      attemptFailures(),
      failures.at(-1)?.error ?? new Error('llm deadline exceeded before an attempt'),
    ),
  };
}

const STRUCTURED_OUTPUT_ERROR_NAMES: Record<string, true> = {
  AI_NoObjectGeneratedError: true,
  AI_TypeValidationError: true,
  TypeValidationError: true,
  AI_JSONParseError: true,
  JSONParseError: true,
  ZodError: true,
};

/**
 * True when a model answered but its structured output was unusable: a raw SDK structured-output
 * error (NoObjectGeneratedError, type validation, JSON parse) or a router give-up whose `cause` is
 * one of those. `reason: 'length'` narrows it to a token-cap truncation. Callers that recover by
 * shrinking their input (competitor rerank, classify batch split) branch on this, never on a
 * timeout/outage.
 */
export function isStructuredOutputFailure(err: unknown, reason?: 'length'): boolean {
  const sdkError = err instanceof LlmRouterError ? err.cause : err;
  if (NoObjectGeneratedError.isInstance(sdkError)) return reason === undefined || sdkError.finishReason === 'length';
  return reason === undefined && sdkError instanceof Error && STRUCTURED_OUTPUT_ERROR_NAMES[sdkError.name] === true;
}

function primaryBudgetMs(configured: number | readonly number[] | undefined): number {
  const value = Array.isArray(configured) ? configured[0] : configured;
  return typeof value === 'number' && value > 0 ? value : PRIMARY_TIMEOUT_MS;
}

function attemptSignal(callerSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  return callerSignal
    ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
}

/**
 * Sampling knobs reach only models that honor them: not OpenAI reasoning models (gpt-6-luna at a
 * non-`none` effort drops temperature), not Gemini 3.6+.
 */
function supportsSampling(rung: ModelRung): boolean {
  return rung.provider !== 'openai' && !isGemini36Plus(rung.modelId);
}

/** An OpenAI 429 whose structured `error.code` / `error.type` names a quota or billing limit. */
function isOpenAIQuotaError(err: unknown): boolean {
  if (!APICallError.isInstance(err)) return false;
  const error = (err.data as { error?: { code?: unknown; type?: unknown } } | undefined)?.error;
  return [error?.code, error?.type].some((value) => typeof value === 'string' && OPENAI_QUOTA_CODES[value] === true);
}

function usageOfResult(usage: unknown, providerMetadata: unknown): LadderUsage {
  const fields = usageAttemptFields(usage, providerMetadata);
  return {
    inputTokens: fields.inputTokens,
    outputTokens: fields.outputTokens,
    reasoningTokens: fields.reasoningTokens,
    totalTokens: fields.totalTokens,
  };
}


/**
 * The shared generateObject call options for one attempt (used by the verbose AND the salvage walk):
 * a single request (maxRetries:0) under the step's timeout, combined with the caller's abort.
 */
function objectCallOptions<T>(step: PolicyStep, opts: PreparedLadderObjectOpts<T>) {
  const providerOptions = step.rung.provider === 'openai' && opts.strictJsonSchema === true
    ? rungCallProviderOptions(step.rung, { strictJsonSchema: true })
    : step.rung.providerOptions;
  return {
    model: step.rung.resolve(),
    schema: opts.schema,
    schemaName: opts.schemaName,
    prompt: opts.prompt,
    maxOutputTokens: opts.maxOutputTokens,
    maxRetries: 0 as const,
     
    ...(supportsSampling(step.rung) && opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    abortSignal: attemptSignal(opts.abortSignal, primaryBudgetMs(opts.perRungTimeoutMs)),
    ...(providerOptions ? { providerOptions } : {}),
  };
}

function warnUnexpressedSchemaConstraint(warning: SchemaConstraintWarning): void {
  try {
    logWarn('ladder', 'schema_constraint_unexpressed', {
      schema: warning.schemaName,
      keyword: warning.keyword,
      path: warning.path,
    });
  } catch {
    /* a logging failure must never break the ladder walk */
  }
}

function prepareObjectOptions<T>(opts: LadderObjectOpts<T>): PreparedLadderObjectOpts<T> {
  let schemaName = 'schema_unavailable';
  let promptSuffix = '';
  let warnings: SchemaConstraintWarning[] = [];

  try {
    const derived = deriveSchemaConstraints(opts.schema);
    schemaName = derived.schemaName;
    promptSuffix = derived.promptSuffix;
    warnings = derived.warnings;
  } catch {
    // A converter/deriver gap must not turn one unfair validation risk into a guaranteed outage.
    warnings = [{ schemaName, keyword: 'schema_conversion', path: '$' }];
  }

  for (const warning of warnings) warnUnexpressedSchemaConstraint(warning);

  return {
    ...opts,
    prompt: `${opts.prompt}${promptSuffix}`,
    schemaName,
    schemaConstraintWarnings: warnings,
    promptCharsBeforeConstraints: opts.prompt.length,
    schemaConstraintChars: promptSuffix.length,
  };
}

/** Exact prompt text handed to generateObject after the shared schema-constraint suffix is applied. */
export function effectiveObjectPrompt<T>(schema: z.ZodType<T>, prompt: string): string {
  try {
    return `${prompt}${deriveSchemaConstraints(schema).promptSuffix}`;
  } catch {
    return prompt;
  }
}

function attemptSchemaMetadata<T>(
  opts: PreparedLadderObjectOpts<T>,
): Pick<
  RungAttempt,
  'schemaName' | 'promptCharsBeforeConstraints' | 'schemaConstraintChars'
> &
  Partial<Pick<RungAttempt, 'schemaConstraintWarnings' | 'task' | 'batchSize' | 'timeoutMs'>> {
  return {
    schemaName: opts.schemaName,
    promptCharsBeforeConstraints: opts.promptCharsBeforeConstraints,
    schemaConstraintChars: opts.schemaConstraintChars,
    task: opts.diagnosticContext?.task,
    batchSize: opts.diagnosticContext?.batchSize,
    timeoutMs: primaryBudgetMs(opts.perRungTimeoutMs),
    ...(opts.schemaConstraintWarnings.length > 0
      ? { schemaConstraintWarnings: opts.schemaConstraintWarnings }
      : {}),
  };
}



export async function generateObjectWithLadderVerbose<T>(
  opts: LadderObjectOpts<T>,
): Promise<{ object: T; modelId: string } & Partial<LadderRouteMeta>> {
  const prepared = prepareObjectOptions(opts);
  const promptChars = prepared.prompt.length;
   
  // is accepted, so extraction never hard-fails just because nothing cleared the bar.
  let lastParsed: ({ object: T; modelId: string } & LadderRouteMeta) | undefined;
  const outcome = await walkPolicy<{ object: T; modelId: string } & LadderRouteMeta>(prepared.abortSignal, prepared.spend, async (step) => {
    const startedAt = performance.now();
    try {
      const result = await generateObject(objectCallOptions(step, prepared));
      const attempt: RungAttempt = {
        modelId: step.rung.modelId,
        provider: step.provider,
        rung: step.attempt,
        durationMs: performance.now() - startedAt,
        timeoutHit: false,
        promptChars,
        ...usageAttemptFields(result.usage, result.providerMetadata),
        finishReason: result.finishReason ?? null,
        errorName: null,
        errorCategory: null,
        ...attemptSchemaMetadata(prepared),
      };
       
      // reported as a success. `accept` still receives the raw attempt.
      const accepted = !prepared.accept || prepared.accept(result.object, attempt);
      emitRungAttempt(
        prepared.onRungAttempt,
        prepared.accept ? { ...attempt, gateRejected: !accepted } : attempt,
      );
      const won = {
        object: result.object as T,
        modelId: step.rung.modelId,
        provider: step.provider,
        attempt: step.attempt,
        usage: usageOfResult(result.usage, result.providerMetadata),
      };
      if (accepted) return { value: won, facts: attempt };
      lastParsed = won;
      return { error: new LadderOutputError('GateRejectedError'), category: 'invalid_output', facts: attempt };
    } catch (err) {
      const category = classifyLlmError(err, prepared.abortSignal);
      const facts = failedAttempt(step, startedAt, promptChars, err, category, prepared);
      emitRungAttempt(prepared.onRungAttempt, facts);
      return { error: err, category, facts };
    }
  });
  if ('value' in outcome) return outcome.value;
  if (lastParsed) return lastParsed;
  throw outcome.error;
}

export async function generateObjectWithLadder<T>(opts: LadderObjectOpts<T>): Promise<T> {
  return (await generateObjectWithLadderVerbose(opts)).object;
}

function failedAttempt<T>(
  step: PolicyStep,
  startedAt: number,
  promptChars: number,
  err: unknown,
  category: LlmErrorCategory,
  prepared?: PreparedLadderObjectOpts<T>,
  /** Usage the SDK resolved before the attempt failed (a stream whose final object did not parse). */
  resolved?: { usage: unknown; providerMetadata: unknown },
): RungAttempt {
  return {
    modelId: step.rung.modelId,
    provider: step.provider,
    rung: step.attempt,
    durationMs: performance.now() - startedAt,
    timeoutHit: category === 'timeout',
    promptChars,
    ...usageAttemptFields(usageOf(err) ?? resolved?.usage, providerMetadataOf(err) ?? resolved?.providerMetadata),
    finishReason: finishReasonOf(err),
    errorName: errorNameOf(err),
    errorCategory: category,
    ...(prepared ? attemptSchemaMetadata(prepared) : {}),
  };
}

/** Run the observability sink guarded - a buggy metric sink must never break a generation. */
function emitRungAttempt(sink: ((a: RungAttempt) => void) | undefined, attempt: RungAttempt): void {
  if (!sink) return;
  try {
    sink(attempt);
  } catch {
    /* a metric sink must never throw into the ladder walk */
  }
}

/** The `usage` object off a thrown error (NoObjectGeneratedError carries it), or undefined. */
function usageOf(err: unknown): unknown {
  return NoObjectGeneratedError.isInstance(err) ? err.usage : undefined;
}

/** The `providerMetadata` off a thrown error's response, or undefined. */
function providerMetadataOf(err: unknown): unknown {
  if (NoObjectGeneratedError.isInstance(err)) {
    return (err.response as { providerMetadata?: unknown } | undefined)?.providerMetadata;
  }
  return undefined;
}

/** The structured AI SDK finish reason exposed by NoObjectGeneratedError, or null. */
function finishReasonOf(err: unknown): FinishReason | null {
  return NoObjectGeneratedError.isInstance(err) ? (err.finishReason ?? null) : null;
}

/**
 * Safe error category for logs/metrics. Never return err.name verbatim: provider-controlled error
 * names are no safer than messages and could carry a URL, token, email, or other source detail.
 */
function errorNameOf(err: unknown): string {
  if (NoObjectGeneratedError.isInstance(err)) return 'AI_NoObjectGeneratedError';
  if (err instanceof LadderOutputError) return err.name;
  if (LoadAPIKeyError.isInstance(err)) return 'LoadAPIKeyError';
  if (err instanceof Error && err.name === 'TimeoutError') return 'TimeoutError';
  if (err instanceof Error && err.name === 'AbortError') return 'AbortError';
  if (normalizedStatusOf(err) !== null) return 'HttpError';
  if (
    err instanceof Error &&
    ['AI_TypeValidationError', 'TypeValidationError', 'ZodError'].includes(err.name)
  ) {
    return 'TypeValidationError';
  }
  return err instanceof Error ? 'Error' : 'UnknownError';
}

/**
 * Allowlisted HTTP status from structured error metadata only. We never infer it from message text.
 */
function normalizedStatusOf(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const candidate = err as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  const raw = candidate.status ?? candidate.statusCode ?? candidate.response?.status;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 400 && raw <= 599
    ? raw
    : null;
}

interface LadderTextOpts {
  prompt: string;
  /** Who this call's spend is attributed to. Required. */
  spend: SpendAttribution;
  /** Optional system message (separate role) - used by the doc engine to keep the
   *  faithfulness gate / writer persona out of the user turn. Omit for a plain prompt. */
  system?: string;
  /** Optional sampling temperature; omit to use the provider default. */
  temperature?: number;
  maxOutputTokens?: number;
   
  ladder?: readonly ModelRung[];
  

  onRungAttempt?: (attempt: RungAttempt) => void;
}

export interface LadderTextResult {
  /** The winning rung's trimmed text. */
  text: string;
  /** The AI SDK finishReason ('stop' | 'length' | ...). 'length' means the output hit the
   *  token cap and was TRUNCATED - callers that must not surface a silently cut result check it. */
  finishReason: string;
  /** The modelId of the rung that actually won (for logging / persistence). */
  modelId: string;
   
  provider?: LlmProvider;
  attempt?: number;
  usage?: LadderUsage;
}



export async function generateTextWithLadderVerbose(opts: LadderTextOpts): Promise<LadderTextResult> {
  const promptChars = opts.prompt.length + (opts.system?.length ?? 0);
  const outcome = await walkPolicy<LadderTextResult>(undefined, opts.spend, async (step) => {
    const startedAt = performance.now();
    try {
      const result = await generateText({
        model: step.rung.resolve(),
        prompt: opts.prompt,
        ...(opts.system !== undefined ? { system: opts.system } : {}),
        ...(supportsSampling(step.rung) && opts.temperature !== undefined
          ? { temperature: opts.temperature }
          : {}),
        maxOutputTokens: opts.maxOutputTokens,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(PRIMARY_TIMEOUT_MS),
        ...(step.rung.providerOptions ? { providerOptions: step.rung.providerOptions } : {}),
      });
      const text = result.text.trim();
      const failure = text ? null : 'empty_output';
       
      const facts: RungAttempt = {
        modelId: step.rung.modelId,
        provider: step.provider,
        rung: step.attempt,
        durationMs: performance.now() - startedAt,
        timeoutHit: false,
        promptChars,
        ...usageAttemptFields(result.usage, result.providerMetadata),
        finishReason: result.finishReason ?? null,
        errorName: failure ? 'EmptyOutputError' : null,
        errorCategory: failure,
      };
      emitRungAttempt(opts.onRungAttempt, facts);
      if (failure) return { error: new LadderOutputError('EmptyOutputError'), category: failure, facts };
      return {
        value: {
          text,
          finishReason: result.finishReason,
          modelId: step.rung.modelId,
          provider: step.provider,
          attempt: step.attempt,
          usage: usageOfResult(result.usage, result.providerMetadata),
        },
        facts,
      };
    } catch (err) {
      const category = classifyLlmError(err, undefined);
      const facts = failedAttempt(step, startedAt, promptChars, err, category);
      emitRungAttempt(opts.onRungAttempt, facts);
      return { error: err, category, facts };
    }
  });
  if ('value' in outcome) return outcome.value;
  throw outcome.error;
}

export async function generateTextWithLadder(opts: LadderTextOpts): Promise<string> {
  return (await generateTextWithLadderVerbose(opts)).text;
}


/** A photo or video/GIF poster frame sent with the prompt as one image part (the URL is fetched by the provider). */
export interface LadderImage {
  url: string;
  mediaType: string;
}

/** One streaming model request, as the router issues it (the injectable seam for tests). */
export interface LadderStreamCall {
  model: LanguageModel;
  instructions?: string;
  prompt: string;
  image?: LadderImage;
  output: ReturnType<typeof Output.object>;
  maxOutputTokens?: number;
  maxRetries: 0;
  abortSignal: AbortSignal;
  timeout: { firstChunkMs: number; totalMs: number };
  providerOptions?: ModelRung['providerOptions'];
}

/** What one streaming request yields. Mirrors the used subset of AI SDK `streamText`. */
export interface LadderStreamHandle {
  partialOutputStream: AsyncIterable<unknown>;
  output: PromiseLike<unknown>;
  usage?: PromiseLike<unknown>;
  finishReason?: PromiseLike<string | undefined>;
  providerMetadata?: PromiseLike<unknown>;
}

export type LadderStreamFactory = (
  call: LadderStreamCall,
  step: { modelId: string; provider: LlmProvider; attempt: number },
) => LadderStreamHandle;

export interface LadderStreamObjectOpts<T> {
  schema: z.ZodType<T>;
  /** Who this call's spend is attributed to. Required. */
  spend: SpendAttribution;
  instructions?: string;
  prompt: string;
  /** Sent with the prompt as an image part at low detail on every rung; absent = text only. */
  image?: LadderImage;
  maxOutputTokens?: number;
  /** The user's abort. Never retried and never reported as a router failure. */
  abortSignal?: AbortSignal;
  /** Per-attempt budget of every step. Default CHAT_STREAM_PRIMARY_TIMEOUT (12s first chunk, 20s total). */
  primaryTimeout?: { firstChunkMs: number; totalMs: number };
  

  onPartial?: (partial: unknown) => void | Promise<void>;
  

  onRecover?: () => void | Promise<void>;
  onRungAttempt?: (attempt: RungAttempt) => void;
  

  promptCacheKey?: string;
  

  reasoningEffort?: PolicyReasoningEffort;
  /** Test seam; default is AI SDK `streamText` with `Output.object`. */
  stream?: LadderStreamFactory;
}

export interface LadderStreamResult<T> extends LadderRouteMeta {
  object: T;
  modelId: string;
  finishReason: string | null;
}

/**
 * One AI SDK `streamText` attempt whose failures carry the provider's own error. `streamText`
 * reports a failed request (HTTP status, OpenAI `error.code`) only to `onError` and then rejects
 * its streams with a bare `NoOutputGeneratedError`, which the router cannot classify: a 503 would
 * skip its retry and an exhausted quota would read as `unknown`. The first reported error replaces
 * that generic rejection. `onError` also keeps the SDK from logging raw provider text.
 */
export function streamObjectAttempt(call: LadderStreamCall): LadderStreamHandle {
  let providerError: unknown;
  const onError = ({ error }: { error: unknown }) => { providerError ??= error; };
  const { image, prompt, ...request } = call;
  // The image rides on the user message at low detail (OpenAI); without one the request is the plain prompt.
  const result = image
    ? streamText({ ...request, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image', image: new URL(image.url), mediaType: image.mediaType, providerOptions: { openai: { imageDetail: 'low' } } }] }], onError })
    : streamText({ ...request, prompt, onError });
  const surfaced = <V>(value: PromiseLike<V>): PromiseLike<V> => ({
    // Lazy, so an attempt that failed in its partial stream leaves no unobserved rejection behind.
    then: (onFulfilled, onRejected) => Promise.resolve(value)
      .catch((error: unknown) => { throw providerError ?? error; })
      .then(onFulfilled, onRejected),
  });
  return {
    partialOutputStream: (async function* partials() {
      try {
        yield* result.partialOutputStream;
      } catch (error) {
        throw providerError ?? error;
      }
    })(),
    output: surfaced(result.output),
    usage: surfaced(result.usage),
    finishReason: surfaced(result.finishReason),
    providerMetadata: surfaced(result.providerMetadata),
  };
}

 
const STREAM_RECOVERABLE_CATEGORIES: Partial<Record<LlmErrorCategory, true>> = { invalid_output: true, empty_output: true };



export async function streamObjectWithLadder<T>(opts: LadderStreamObjectOpts<T>): Promise<LadderStreamResult<T>> {
  const timeout = opts.primaryTimeout ?? CHAT_STREAM_PRIMARY_TIMEOUT;
  const invoke = opts.stream ?? streamObjectAttempt;
  const promptChars = opts.prompt.length + (opts.instructions?.length ?? 0);
  const output = Output.object({ schema: opts.schema });
  const outcome = await walkPolicy<LadderStreamResult<T>>(opts.abortSignal, opts.spend, async (step) => {
    const startedAt = performance.now();
    const providerOptions = rungCallProviderOptions(step.rung, {
      promptCacheKey: opts.promptCacheKey,
      reasoningEffort: opts.reasoningEffort,
    });
    // Gemini takes its media resolution per request: an image call is low resolution on this rung too.
    const callProviderOptions = opts.image
      ? { ...providerOptions, google: { ...providerOptions?.google, mediaResolution: 'MEDIA_RESOLUTION_LOW' } }
      : providerOptions;
    let firstChunkMs: number | null = null;
    /** Whether THIS attempt handed a partial to the caller. */
    let shown = false;
    /** Usage the SDK resolved for THIS attempt, kept so a failed final object still records it. */
    let resolvedUsage: { usage: unknown; providerMetadata: unknown } | undefined;
    try {
      const handle = invoke(
        {
          model: step.rung.resolve(),
          ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
          prompt: opts.prompt,
          ...(opts.image ? { image: opts.image } : {}),
          output,
          maxOutputTokens: opts.maxOutputTokens,
          maxRetries: 0,
          abortSignal: attemptSignal(opts.abortSignal, timeout.totalMs),
          timeout: { ...timeout },
          ...(callProviderOptions ? { providerOptions: callProviderOptions } : {}),
        },
        { modelId: step.rung.modelId, provider: step.provider, attempt: step.attempt },
      );
      for await (const partial of handle.partialOutputStream) {
        firstChunkMs ??= Math.max(0, Math.round(performance.now() - startedAt));
        if (!opts.onPartial) continue;
        shown = true;
        await opts.onPartial(partial);
      }
      const [raw, usage, finishReason, providerMetadata] = await Promise.all([
        handle.output,
        handle.usage,
        handle.finishReason,
        handle.providerMetadata,
      ]);
      resolvedUsage = { usage, providerMetadata };
      const object = opts.schema.parse(raw);
      const facts: RungAttempt = {
        modelId: step.rung.modelId,
        provider: step.provider,
        rung: step.attempt,
        durationMs: performance.now() - startedAt,
        timeoutHit: false,
        promptChars,
        ...usageAttemptFields(usage, providerMetadata),
        finishReason: (finishReason ?? null) as FinishReason | null,
        errorName: null,
        errorCategory: null,
      };
      emitRungAttempt(opts.onRungAttempt, facts);
      return {
        value: {
          object,
          modelId: step.rung.modelId,
          provider: step.provider,
          attempt: step.attempt,
          usage: usageOfResult(usage, providerMetadata),
          finishReason: finishReason ?? null,
        },
        facts,
        firstChunkMs,
      };
    } catch (err) {
      const category = classifyLlmError(err, opts.abortSignal);
      const facts = failedAttempt(step, startedAt, promptChars, err, category, undefined, resolvedUsage);
      emitRungAttempt(opts.onRungAttempt, facts);
      const recover = shown && STREAM_RECOVERABLE_CATEGORIES[category] === true;
      if (recover) await opts.onRecover?.();
      return { error: err, category, final: shown && !recover, facts, firstChunkMs };
    }
  });
  if ('value' in outcome) return outcome.value;
  throw outcome.error;
}
