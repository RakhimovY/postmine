

import type { ChatModel } from './models';

/** One credit is worth this many USD of provider cost. */
export const CHAT_CREDIT_USD = 0.0025;

export type TokenUsage = { inputTokens: number; outputTokens: number };

/** USD cost of the usage at the model's standard price per 1M tokens. */
export function usageUsd(model: ChatModel, usage: TokenUsage): number {
  return (usage.inputTokens * model.inputPerM + usage.outputTokens * model.outputPerM) / 1_000_000;
}

/** Credits for a cost in USD: at least 1. The epsilon keeps an exact multiple from rounding up by float noise. */
export function creditsForUsd(usd: number): number {
  return Math.max(1, Math.ceil(usd / CHAT_CREDIT_USD - 1e-9));
}

/** The credits a turn's real usage costs, at least 1. */
export function turnCredits(model: ChatModel, usage: TokenUsage): number {
  return creditsForUsd(usageUsd(model, usage));
}

export type SettlementFlag = 'usage_missing' | null;

/**
 * What one turn settles to, from its completed steps (a failed step is not in the list). No completed step costs nothing.
 * The completed steps with usage are priced together and rounded up once; each step without usage adds 1 credit, and the
 * turn is at least 1 credit. `missing` counts those steps, so the caller can log them.
 */
export function settledCredits(model: ChatModel, steps: TokenUsage[]): { credits: number; missing: number } {
  if (steps.length === 0) return { credits: 0, missing: 0 };
  let usd = 0;
  let missing = 0;
  for (const step of steps) {
    if (step.inputTokens + step.outputTokens === 0) missing += 1;
    else usd += usageUsd(model, step);
  }
  const priced = Math.max(0, Math.ceil(usd / CHAT_CREDIT_USD - 1e-9));
  return { credits: Math.max(1, priced + missing), missing };
}
