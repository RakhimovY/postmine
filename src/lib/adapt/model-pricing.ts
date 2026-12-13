import { priceLlmCall } from '@/lib/spend/prices';

/**
 * Estimated USD cost of one LLM call, read from the single price table (`src/lib/spend/prices.ts`).
 * Null when the model has no price at `at`. Same rates and formula as before the table existed.
 */
export function estimatedLlmCostUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  at: Date,
  cachedInputTokens = 0,
): number | null {
  return priceLlmCall(modelId, { inputTokens, cachedInputTokens, outputTokens }, at)?.costUsd ?? null;
}
