import type { ActionQuote, Result } from './contracts';
import { CREDIT_UNIT_SCALE } from './arithmetic';
import { codepointLength } from '@/lib/text/codepoint-length';
import { X_LIMIT_PREMIUM } from '@/lib/platforms/types';

export const AI_ACTION_PRICES = {
  postGenerate: 3, replyGenerate: 2, localEdit: 1, rewrite: 2, longOrExpand: 3,
} as const;
export const AI_EDIT_LIMITS = { local: 280, rewrite: 1000 } as const;

/** Largest committed edit artifact (code points) the durable settlement accepts per edit class (SQL: 280 / 1000 / 25000). */
export const EDIT_ARTIFACT_CAP: Record<1 | 2 | 3, number> = { 1: 280, 2: 1000, 3: 25000 };

/** The class of one edit quote: 1, 2 or 3 credits. Shared by the quote and the reply output caps. */
export function editCredits(input: { fragment: string; work: 'bounded' | 'expand'; editedOutputCeiling: number }): 1 | 2 | 3 {
  const codepoints = codepointLength(input.fragment);
  if (input.work === 'expand') return AI_ACTION_PRICES.longOrExpand;
  if (codepoints <= AI_EDIT_LIMITS.local && input.editedOutputCeiling <= AI_EDIT_LIMITS.local) return AI_ACTION_PRICES.localEdit;
  if (codepoints <= AI_EDIT_LIMITS.rewrite && input.editedOutputCeiling <= AI_EDIT_LIMITS.rewrite) return AI_ACTION_PRICES.rewrite;
  return AI_ACTION_PRICES.longOrExpand;
}

/** Dictation band by client-measured audio length: 1 credit to 60 s, 2 to 180 s, 3 to 300 s (the route validates the range). */
export function dictationCredits(durationMs: number): 1 | 2 | 3 {
  if (durationMs <= 60_000) return 1;
  return durationMs <= 180_000 ? 2 : 3;
}

export type AiQuoteInput = {
  policyVersion: string;
  payloadFingerprint: string;
} & (
  | { operation: 'post_generate' | 'reply_generate' }
  | { operation: 'dictation'; credits: 1 | 2 | 3 }
  | { operation: 'edit'; fragment: string; work: 'bounded' | 'expand'; editedOutputCeiling: number }
);

/** Trusted server classification only. Context, cache, provider usage and retries never set price. */
export function quoteAiAction(input: AiQuoteInput): Result<ActionQuote> {
  if (!input.policyVersion || !/^[a-f0-9]{64}$/.test(input.payloadFingerprint)) {
    return { ok: false, error: 'policy_unresolved' };
  }
  let credits: 1 | 2 | 3;
  let actionId: string;
  if (input.operation === 'post_generate') {
    credits = AI_ACTION_PRICES.postGenerate;
    actionId = 'post_generate';
  } else if (input.operation === 'reply_generate') {
    credits = AI_ACTION_PRICES.replyGenerate;
    actionId = 'reply_generate';
  } else if (input.operation === 'dictation') {
    if (input.credits !== 1 && input.credits !== 2 && input.credits !== 3) return { ok: false, error: 'scope_reduction_required' };
    credits = input.credits;
    actionId = 'dictation';
  } else if (input.operation === 'edit') {
    if (!input.fragment.trim() || (input.work !== 'bounded' && input.work !== 'expand')
      || !Number.isSafeInteger(input.editedOutputCeiling) || input.editedOutputCeiling <= 0
      || input.editedOutputCeiling > X_LIMIT_PREMIUM) {
      return { ok: false, error: 'scope_reduction_required' };
    }
    credits = editCredits(input);
    actionId = 'ai_text_edit';
  } else {
    return { ok: false, error: 'policy_unresolved' };
  }
  return { ok: true, value: {
    actionId, resource: 'ai', costUnits: BigInt(credits) * CREDIT_UNIT_SCALE,
    policyVersion: input.policyVersion, payloadFingerprint: input.payloadFingerprint, native: null,
  } };
}
