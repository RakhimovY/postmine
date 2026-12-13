import 'server-only';

import { createHash } from 'node:crypto';

import { zodSchema } from 'ai';
import type { ZodType } from 'zod';

import { chatModelTurnSchema, type ChatModelTurn } from '@/lib/agents/content-contracts';
import {
  streamObjectAttempt,
  streamObjectWithLadder,
  type LadderStreamCall,
  type LadderImage,
  type LadderStreamFactory,
  type LlmErrorCategory,
  type RungAttempt,
} from '@/lib/adapt/generate-with-ladder';
import { googleThinkingConfig, LLM_POLICY, type PolicyReasoningEffort } from '@/lib/adapt/model-ladder';
import type { SpendAttribution } from '@/lib/spend/features';
import { llmRatesAt } from '@/lib/spend/prices';
import {
  CHAT_LONG_OUTPUT_TOKENS,
  CHAT_SHORT_OUTPUT_TOKENS,
} from './length-policy';

export { CHAT_LONG_OUTPUT_TOKENS, CHAT_SHORT_OUTPUT_TOKENS } from './length-policy';

 
export const CHAT_MODEL = LLM_POLICY.primary.modelId;
export const CHAT_INPUT_BYTE_LIMIT = 838_860;
/** The per-attempt budget of every router step: the primary, its retry and the fallback. */
export const CHAT_FIRST_CHUNK_TIMEOUT_MS = 12_000;
export const CHAT_MODEL_DEADLINE_MS = 20_000;

export const CHAT_MODEL_WIRE_SCHEMA = zodSchema(chatModelTurnSchema);

/** The composer operation classes that share one OpenAI prompt cache route per project. */
export type ComposerCacheOperationClass = 'composer_chat';



export function composerPromptCacheKey(projectId: string, operationClass: ComposerCacheOperationClass): string {
  return `pm:${createHash('sha256').update(`${projectId}:${operationClass}`).digest('hex').slice(0, 32)}`;
}



export type ComposerModelContract<T> = {
  /** That output's JSON Schema, measured by the byte-exact input-window preflight. */
  responseSchema: unknown;
  /** The structured output the router requests and validates. Untrusted until it passes. */
  schema: ZodType<T>;
};

export function composerModelContract<T>(input: { schema: ZodType<T> }): ComposerModelContract<T> {
  return { responseSchema: zodSchema(input.schema).jsonSchema, schema: input.schema };
}

export const COMPOSER_CHAT_CONTRACT: ComposerModelContract<ChatModelTurn> = {
  responseSchema: CHAT_MODEL_WIRE_SCHEMA.jsonSchema,
  schema: chatModelTurnSchema,
};
/** The input-window preflight measures the Gemini fallback's request envelope (see below). */
const CHAT_THINKING_CONFIG = googleThinkingConfig(LLM_POLICY.fallback.modelId);

export type ComposerPreviewRetractionCode =
  | 'cancelled'
  | 'draft_decision_changed'
  | 'draft_preview_invalidated'
  | 'provider_error'
   
  | 'recovering'
  | 'timeout'
  | 'validation_rejected';

export type ComposerPreviewEvent =
  

  | { type: 'draft_preview'; operation: 'append' | 'replace'; content: string; summary?: string }
  | { type: 'draft_retract'; code: ComposerPreviewRetractionCode };

export type ComposerPartialTurn = {
  draftProposal?: {
    decision?: 'draft' | 'no_draft';
    content?: string;
  };
  text?: string;
};

/** One streaming request exactly as the router issues it (primary, retry, or Gemini fallback). */
export type ComposerModelCallOptions = LadderStreamCall;
/** Which policy step a request belongs to. */
export type ComposerModelStep = Parameters<LadderStreamFactory>[1];

type ComposerModelUsage = {
  inputTokens: number | undefined;
  inputTokenDetails?: { cacheReadTokens?: number };
  outputTokens: number | undefined;
  outputTokenDetails?: { reasoningTokens?: number };
  totalTokens: number | undefined;
};

type ComposerModelStreamResult<T = ChatModelTurn> = {
  partialOutputStream: AsyncIterable<ComposerPartialTurn>;
  output: PromiseLike<T>;
  usage?: PromiseLike<ComposerModelUsage>;
  finishReason?: PromiseLike<string>;
  providerMetadata?: PromiseLike<unknown>;
};

/** The injectable transport of one router attempt (tests); default is the router's `streamObjectAttempt`. */
export type ComposerStreamFactory<T = ChatModelTurn> =
  (options: ComposerModelCallOptions, step: ComposerModelStep) => ComposerModelStreamResult<T>;



export type ComposerModelTelemetry = {
  provider: string;
  model: string;
  googleAiCalls: 0 | 1;
  /** 1-based router attempt (1 primary, 2 retry or fallback, 3 fallback); 0 without a request. */
  routerAttempt: number;
  /** The router's failure category of this attempt; null on success or without a request. */
  errorCategory: LlmErrorCategory | null;
  terminalReason: 'completed' | 'preflight_rejected' | 'request_blocked' | 'aborted' | 'timeout' | 'draft_preview_invalidated' | 'provider_error';
  durationMs: number;
  firstChunkMs: number | null;
  firstDraftMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  finishReason: string | null;
  maxOutputTokens: typeof CHAT_SHORT_OUTPUT_TOKENS | typeof CHAT_LONG_OUTPUT_TOKENS;
  allowedWeightedLength: number;
};

export type ComposerModelVisibleRequest = Readonly<{
  model: string;
  systemInstruction: { parts: Array<{ text: string }> };
  contents: Array<{ role: string; parts: Array<{ text: string } | { image: string; mediaType: string }> }>;
  generationConfig: {
    maxOutputTokens: typeof CHAT_SHORT_OUTPUT_TOKENS | typeof CHAT_LONG_OUTPUT_TOKENS;
    responseMimeType: string;
    responseSchema: unknown;
    thinkingConfig: Record<string, string | number | boolean>;
  };
}>;

/**
 * Exact semantic request envelope visible to the Gemini fallback: every policy step must accept a
 * request that passes the preflight, and this is the envelope the byte limit was sized on. AI SDK
 * transport-only controls such as abort, retries, and deadlines are intentionally absent;
 * prompt, output schema, output ceiling, and Google thinking settings are all included.
 */
function composerModelVisibleRequest(input: {
  instructions: string;
  prompt: string;
  image?: LadderImage;
  maxOutputTokens: typeof CHAT_SHORT_OUTPUT_TOKENS | typeof CHAT_LONG_OUTPUT_TOKENS;
  responseSchema?: unknown;
}): ComposerModelVisibleRequest {
  return {
    model: LLM_POLICY.fallback.modelId,
    systemInstruction: { parts: [{ text: input.instructions }] },
    contents: [{ role: 'user', parts: [{ text: input.prompt }, ...(input.image ? [{ image: input.image.url, mediaType: input.image.mediaType }] : [])] }],
    generationConfig: {
      maxOutputTokens: input.maxOutputTokens,
      responseMimeType: 'application/json',
      responseSchema: input.responseSchema ?? COMPOSER_CHAT_CONTRACT.responseSchema,
      thinkingConfig: CHAT_THINKING_CONFIG,
    },
  };
}

/** Server-resolved provenance of the exact request, not a cache key or storage digest. */
export type ComposerModelProvenance = Readonly<{
  targetRevision: string;
  contextFingerprint: string;
  directive: string;
  mode: string;
  slot: string;
}>;

export type ComposerModelDescriptor = Readonly<{
  semanticRequestJson: string;
  primary: Readonly<{ provider: string; model: string; reasoningEffort: PolicyReasoningEffort }>;
  fallback: Readonly<{ provider: string; model: string }>;
  allowedWeightedLength: number;
  provenance: ComposerModelProvenance | null;
}>;

type ComposerDescriptorInput = {
  instructions: string;
  prompt: string;
  allowedWeightedLength: number;
  responseSchema?: unknown;
  reasoningEffort?: PolicyReasoningEffort;
  modelProvenance?: ComposerModelProvenance;
};

function descriptorForRequest(input: ComposerDescriptorInput, semanticRequestJson: string): ComposerModelDescriptor {
  return Object.freeze({
    semanticRequestJson,
    primary: Object.freeze({
      provider: LLM_POLICY.primary.provider, model: LLM_POLICY.primary.modelId,
      reasoningEffort: input.reasoningEffort ?? LLM_POLICY.primary.reasoningEffort,
    }),
    fallback: Object.freeze({ provider: LLM_POLICY.fallback.provider, model: LLM_POLICY.fallback.modelId }),
    allowedWeightedLength: input.allowedWeightedLength,
    provenance: input.modelProvenance ? Object.freeze({ ...input.modelProvenance }) : null,
  });
}

/** Pure planned descriptor for callers that must freeze admission before returning an HTTP stream. */


/** Binds the actual assembled request; callers must supply genuine canonical provenance. */
export function composerModelPayloadFingerprint(descriptor: ComposerModelDescriptor): string {
  const provenance = descriptor.provenance;
  if (!provenance) throw new Error('model_provenance_required');
  return createHash('sha256').update(JSON.stringify([
    'composer-model-payload-v1',
    descriptor.semanticRequestJson,
    [descriptor.primary.provider, descriptor.primary.model, descriptor.primary.reasoningEffort],
    [descriptor.fallback.provider, descriptor.fallback.model],
    descriptor.allowedWeightedLength,
    [provenance.targetRevision, provenance.contextFingerprint, provenance.directive, provenance.mode, provenance.slot],
  ])).digest('hex');
}







export function composerMaxOutputTokens(
  allowedWeightedLength: number,
): typeof CHAT_SHORT_OUTPUT_TOKENS | typeof CHAT_LONG_OUTPUT_TOKENS {
  return allowedWeightedLength <= 4_000 ? CHAT_SHORT_OUTPUT_TOKENS : CHAT_LONG_OUTPUT_TOKENS;
}

export class ComposerInputWindowError extends Error {
  readonly code = 'composer_input_window_exceeded';

  constructor(readonly reason: 'overflow') {
    super('composer_input_window_exceeded');
    this.name = 'ComposerInputWindowError';
  }
}

export class ComposerPreviewRegressionError extends Error {
  constructor(readonly reason: 'draft_preview_invalidated') {
    super(reason);
    this.name = 'ComposerPreviewRegressionError';
  }
}

function attemptTerminalReason(
  category: LlmErrorCategory | null | undefined,
  regression: ComposerPreviewRegressionError | null,
): ComposerModelTelemetry['terminalReason'] {
  if (!category) return 'completed';
  if (category === 'aborted') return regression?.reason ?? 'aborted';
  return category === 'timeout' ? 'timeout' : 'provider_error';
}

function attemptCostUsd(attempt: RungAttempt): number | null {
  const price = llmRatesAt(attempt.modelId, new Date());
  if (!price || (attempt.inputTokens === null && attempt.outputTokens === null)) return null;
  return ((attempt.inputTokens ?? 0) * price.input + (attempt.outputTokens ?? 0) * price.output) / 1_000_000;
}



export async function streamComposerModel<T = ChatModelTurn>(input: {
  instructions: string;
  prompt: string;
  /** An image part sent with the prompt at low detail (reply Generate); bound into the payload fingerprint. */
  image?: LadderImage;
  allowedWeightedLength: number;
  abortSignal?: AbortSignal;
   
  spend: SpendAttribution;
  onPreviewEvent?: (event: ComposerPreviewEvent) => void | Promise<void>;
  /** Optional request-local timing hook; invoked at the first partial of each attempt. */
  onFirstPartial?: () => void;
  onTelemetry?: (telemetry: ComposerModelTelemetry) => void | Promise<void>;
  beforeRequest?: (descriptor: ComposerModelDescriptor) => Promise<void>;
  stream?: ComposerStreamFactory<T>;
  contract?: ComposerModelContract<T>;
   
  promptCacheKey?: string;
  

  reasoningEffort?: PolicyReasoningEffort;
  modelProvenance?: ComposerModelProvenance;
}): Promise<T> {
  const contract = input.contract ?? (COMPOSER_CHAT_CONTRACT as unknown as ComposerModelContract<T>);
  const startedAt = performance.now();
  const maxOutputTokens = composerMaxOutputTokens(input.allowedWeightedLength);
  const emitTelemetry = async (telemetry: ComposerModelTelemetry) => {
    try {
      await input.onTelemetry?.(telemetry);
    } catch {
      // Telemetry must never change a Composer result.
    }
  };
  const refusalTelemetry = (terminalReason: 'preflight_rejected' | 'request_blocked'): ComposerModelTelemetry => ({
    provider: LLM_POLICY.primary.provider,
    model: CHAT_MODEL,
    googleAiCalls: 0,
    routerAttempt: 0,
    errorCategory: null,
    terminalReason,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    firstChunkMs: null,
    firstDraftMs: null,
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cachedTokens: null,
    totalTokens: null,
    costUsd: null,
    finishReason: null,
    maxOutputTokens,
    allowedWeightedLength: input.allowedWeightedLength,
  });
  // Serialize the semantic envelope once: the preflight and descriptor share these exact bytes.
  const semanticRequestJson = JSON.stringify(composerModelVisibleRequest({
    instructions: input.instructions,
    prompt: input.prompt,
    image: input.image,
    maxOutputTokens,
    responseSchema: contract.responseSchema,
  }));
  if (Buffer.byteLength(semanticRequestJson, 'utf8') >= CHAT_INPUT_BYTE_LIMIT) {
    await emitTelemetry(refusalTelemetry('preflight_rejected'));
    throw new ComposerInputWindowError('overflow');
  }
  try {
    await input.beforeRequest?.(descriptorForRequest({
      instructions: input.instructions, prompt: input.prompt,
      allowedWeightedLength: input.allowedWeightedLength, reasoningEffort: input.reasoningEffort,
      modelProvenance: input.modelProvenance,
    }, semanticRequestJson));
  } catch (error) {
    await emitTelemetry(refusalTelemetry('request_blocked'));
    throw error;
  }

  // A preview regression aborts the in-flight request through this signal; the router then
  // rethrows the regression as-is (an abort is never retried).
  const regressionAbort = new AbortController();
  const abortSignal = input.abortSignal
    ? AbortSignal.any([input.abortSignal, regressionAbort.signal])
    : regressionAbort.signal;
  const invoke = input.stream ?? (streamObjectAttempt as ComposerStreamFactory<T>);
  let attemptStartedAt = startedAt;
  let firstChunkMs: number | null = null;
  let firstDraftMs: number | null = null;
  const attempts: Array<{ facts: RungAttempt; firstChunkMs: number | null; firstDraftMs: number | null }> = [];
  let preview: string | null = null;
  let regression: ComposerPreviewRegressionError | null = null;
  

  let previewClosed = false;
   
  let previewSummary: string | null = null;
  const retractPreview = async (code: ComposerPreviewRetractionCode) => {
    if (preview === null) return;
    preview = null;
    previewSummary = null;
    await input.onPreviewEvent?.({ type: 'draft_retract', code });
  };
  const regress = async (reason: ComposerPreviewRegressionError['reason']): Promise<never> => {
    regression = new ComposerPreviewRegressionError(reason);
    await retractPreview(reason);
    regressionAbort.abort(regression);
    throw regression;
  };
  const emitAttempts = async () => {
    for (const { facts, firstChunkMs: chunkMs, firstDraftMs: draftMs } of attempts) {
      await emitTelemetry({
        provider: facts.provider ?? LLM_POLICY.primary.provider,
        model: facts.modelId,
        googleAiCalls: 1,
        routerAttempt: facts.rung,
        errorCategory: facts.errorCategory ?? null,
        terminalReason: attemptTerminalReason(facts.errorCategory, regression),
        durationMs: Math.max(0, Math.round(facts.durationMs)),
        firstChunkMs: chunkMs,
        firstDraftMs: draftMs,
        inputTokens: facts.inputTokens,
        outputTokens: facts.outputTokens,
        reasoningTokens: facts.reasoningTokens,
        cachedTokens: facts.cachedTokens ?? null,
        totalTokens: facts.totalTokens ?? null,
        costUsd: attemptCostUsd(facts),
        finishReason: facts.finishReason,
        maxOutputTokens,
        allowedWeightedLength: input.allowedWeightedLength,
      });
    }
  };

  try {
    const result = await streamObjectWithLadder<T>({
      schema: contract.schema,
      instructions: input.instructions,
      prompt: input.prompt,
      image: input.image,
      maxOutputTokens,
      abortSignal,
      primaryTimeout: { firstChunkMs: CHAT_FIRST_CHUNK_TIMEOUT_MS, totalMs: CHAT_MODEL_DEADLINE_MS },
      spend: input.spend,
      promptCacheKey: input.promptCacheKey,
      reasoningEffort: input.reasoningEffort,
      stream: (call, step) => {
        attemptStartedAt = performance.now();
        firstChunkMs = null;
        firstDraftMs = null;
        previewClosed = false;
        return invoke(call, step);
      },
      onRecover: () => retractPreview('recovering'),
      onRungAttempt: (facts) => {
        attempts.push({ facts, firstChunkMs, firstDraftMs });
      },
      onPartial: async (partial) => {
        if (firstChunkMs === null) {
          firstChunkMs = Math.max(0, Math.round(performance.now() - attemptStartedAt));
          input.onFirstPartial?.();
        }
        const proposal = (partial as ComposerPartialTurn).draftProposal;
        if (proposal?.decision !== 'draft') {
          if (preview !== null) {
            await retractPreview('draft_decision_changed');
            previewClosed = true;
          }
          return;
        }
        if (previewClosed) return;
        if (typeof proposal.content !== 'string' || proposal.content.length === 0) {
          if (preview !== null) await regress('draft_preview_invalidated');
          return;
        }
        const content = proposal.content;
        const partialSummary = (partial as ComposerPartialTurn).text;
        const summaryChanged = typeof partialSummary === 'string' && partialSummary.length > 0 && partialSummary !== previewSummary;
        const summary = summaryChanged ? { summary: partialSummary } : {};
        if (summaryChanged) previewSummary = partialSummary;
        if (preview === null) {
          preview = content;
          firstDraftMs ??= Math.max(0, Math.round(performance.now() - attemptStartedAt));
          await input.onPreviewEvent?.({ type: 'draft_preview', operation: 'replace', content, ...summary });
        } else if (content.startsWith(preview)) {
          const suffix = content.slice(preview.length);
          preview = content;
          if (suffix.length > 0 || summaryChanged) {
            await input.onPreviewEvent?.({ type: 'draft_preview', operation: 'append', content: suffix, ...summary });
          }
        } else {
          preview = content;
          await input.onPreviewEvent?.({ type: 'draft_preview', operation: 'replace', content, ...summary });
        }
      },
    });
    await emitAttempts();
    return result.object;
  } catch (error) {
    if (!regression) {
      const lastCategory = attempts.at(-1)?.facts.errorCategory;
      await retractPreview(
        input.abortSignal?.aborted ? 'cancelled' : lastCategory === 'timeout' ? 'timeout' : 'provider_error',
      );
    }
    await emitAttempts();
    throw error;
  }
}
