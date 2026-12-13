


import type { LanguageModel, JSONValue } from 'ai';
import { getGoogleModel } from '@/lib/services/google';
import { getOpenAIModel } from '@/lib/services/openai';

/**
 * Per-call providerOptions threaded to the Vercel AI SDK `generateObject`. Shape:
 * `{ <providerName>: { <option>: value } }`, e.g. `{ google: { thinkingConfig: {...} } }`.
 * Uses the SDK's own `JSONValue` so it is the SAME type the SDK's `ProviderOptions`
 * (`Record<string, Record<string, JSONValue>>`) expects - assignable with no cast.
 */
export type AdaptProviderOptions = Record<string, Record<string, JSONValue>>;

/** Providers called directly by the LLM policy. */
export type LlmProvider = 'openai' | 'google';

/** One rung of a model ladder: a (provider, model, thinkingConfig) tuple. */
export interface ModelRung {
  /** Stable label for logs/metrics; the model id (rungs can repeat a model id). */
  readonly label: string;
  /** The model id recorded in the per-call metric + folded into the cache signature. */
  readonly modelId: string;
  /** The provider serving this rung; absent only on hand-built test rungs. */
  readonly provider?: LlmProvider;
  /** Resolve the LanguageModel LAZILY (reads process.env at call time, only if fired). */
  readonly resolve: () => LanguageModel;
  /** Per-call providerOptions (thinking config). */
  readonly providerOptions?: AdaptProviderOptions;
}

/**
 * Gemini families that removed temperature/topP/topK and accept only low/medium/high thinking
 * (3.6 through 3.9, which includes the policy fallback gemini-3.8-flash; the policy primary is OpenAI gpt-6-luna).
 */
export function isGemini36Plus(modelId: string): boolean {
  return /^gemini-3\.[6-9]/u.test(modelId);
}

/**
 * The family-correct minimal-thinking config for a Gemini model id. The single source of the
 * 2.5-vs-3.x knob choice (see the file header). Gemini 3.6+ supports only low/medium/high
 * thinking levels and no sampling knobs: https://ai.google.dev/gemini-api/docs/latest-model
 * Returns the inner thinkingConfig object;
 * googleRung() wraps it as `{ google: { thinkingConfig } }`.
 */
export function googleThinkingConfig(modelId: string): Record<string, string | number | boolean> {
  if (modelId.startsWith('gemini-2.5')) return { thinkingBudget: 0, includeThoughts: false };
  if (isGemini36Plus(modelId)) return { thinkingLevel: 'low', includeThoughts: false };
  return { thinkingLevel: 'minimal', includeThoughts: false };
}

/** A Google (Gemini API) rung with family-correct minimal thinking. */
export function googleRung(modelId: string): ModelRung {
  return {
    label: modelId,
    modelId,
    provider: 'google',
    resolve: () => getGoogleModel(modelId),
    providerOptions: { google: { thinkingConfig: googleThinkingConfig(modelId) } },
  };
}



export const LLM_POLICY = {
  primary: {
    provider: 'openai',
    modelId: 'gpt-6-luna',
    reasoningEffort: 'low',
    composerChatReasoningEffort: 'none',
    replyReasoningEffort: 'medium',
  },
  fallback: { provider: 'google', modelId: 'gemini-3.8-flash', thinkingLevel: 'low' },
} as const;

/** The OpenAI reasoning efforts the policy sends: the default and the composer chat one. */
export type PolicyReasoningEffort =
  | typeof LLM_POLICY.primary.reasoningEffort
  | typeof LLM_POLICY.primary.composerChatReasoningEffort
  | typeof LLM_POLICY.primary.replyReasoningEffort;

/** The policy primary as a rung (direct OpenAI, reasoning effort from LLM_POLICY). */
export const POLICY_PRIMARY_RUNG: ModelRung = {
  label: LLM_POLICY.primary.modelId,
  modelId: LLM_POLICY.primary.modelId,
  provider: LLM_POLICY.primary.provider,
  resolve: () => getOpenAIModel(LLM_POLICY.primary.modelId),
  providerOptions: {
    openai: {
      reasoningEffort: LLM_POLICY.primary.reasoningEffort,
      strictJsonSchema: false,
      store: false,
    },
  },
};

/** The policy fallback as a rung (Google, explicit thinkingLevel from LLM_POLICY). */
export const POLICY_FALLBACK_RUNG: ModelRung = {
  label: LLM_POLICY.fallback.modelId,
  modelId: LLM_POLICY.fallback.modelId,
  provider: LLM_POLICY.fallback.provider,
  resolve: () => getGoogleModel(LLM_POLICY.fallback.modelId),
  providerOptions: {
    google: {
      thinkingConfig: { thinkingLevel: LLM_POLICY.fallback.thinkingLevel, includeThoughts: false },
    },
  },
};

/** Per-call OpenAI overrides of a rung's own options. */
export interface RungCallOptions {
   
  promptCacheKey?: string;
   
  reasoningEffort?: PolicyReasoningEffort;
  /** OpenAI-only strict structured-output opt-in; false leaves the rung options unchanged. */
  strictJsonSchema?: boolean;
}

/**
 * The providerOptions of ONE call on `rung`: the rung's own options, plus the caller's OpenAI
 * prompt cache key, reasoning effort and strict structured-output opt-in on an OpenAI rung only. A Google rung, or a call without
 * overrides, gets the rung's options unchanged.
 */
export function rungCallProviderOptions(
  rung: ModelRung,
  call: RungCallOptions,
): AdaptProviderOptions | undefined {
  const { promptCacheKey, reasoningEffort, strictJsonSchema } = call;
  if (rung.provider !== 'openai' || (promptCacheKey === undefined && reasoningEffort === undefined && strictJsonSchema !== true)) {
    return rung.providerOptions;
  }
  return {
    ...rung.providerOptions,
    openai: {
      ...rung.providerOptions?.openai,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
      ...(strictJsonSchema === true ? { strictJsonSchema: true } : {}),
    },
  };
}

/**
 * The policy rendered as its maximum attempt sequence: primary, one primary retry, fallback.
 * The router (generate-with-ladder.ts) skips the retry after a timeout or a non-transient failure.
 */
export const POLICY_LADDER: readonly ModelRung[] = [
  POLICY_PRIMARY_RUNG,
  POLICY_PRIMARY_RUNG,
  POLICY_FALLBACK_RUNG,
];

 
export const MODEL_LADDER: readonly ModelRung[] = POLICY_LADDER;

/** The number of rungs = the default attempt budget per generate pass. */


/**
 * A representative model id for the cache-key `model` field + the cache-HIT metric
 * (the primary rung). The FULL ladder identity lives in modelLadderSignature(); this is
 * just a human-legible single id.
 */




export function modelLadderSignature(ladder: readonly ModelRung[] = MODEL_LADDER): string {
  return JSON.stringify(ladder.map((r) => [r.modelId, r.providerOptions ?? null]));
}
