export const CHAT_SHORT_OUTPUT_TOKENS = 2_000;
export const CHAT_LONG_OUTPUT_TOKENS = 8_000;
export const CHAT_SHORT_OUTPUT_LENGTH_CEILING = 4_000;

export type ComposerLengthPolicy = {
  allowedWeightedLength: number;
  maxOutputTokens: typeof CHAT_SHORT_OUTPUT_TOKENS | typeof CHAT_LONG_OUTPUT_TOKENS;
  exactLengthQuestionRequired: boolean;
  exactWeightedLength: number | null;
};

type ComposerLengthIntent = 'rewrite' | 'shorten' | 'expand' | 'other';

export function lengthIntent(message: string): ComposerLengthIntent {
  if (/\b(?:shorten|condense|trim)\b|\b(?:сократи|укороти|сжать)\b/iu.test(message)) return 'shorten';
  if (/\b(?:expand|longer|lengthen)\b|\b(?:расширь|длиннее|увеличь)\b/iu.test(message)) return 'expand';
  if (/\b(?:rewrite|revise|rework|edit)\b|\bturn\s+(?:the|this|that|my|our|your)\b[^.!?;:\n]{0,120}\s+into\b|\b(?:перепиши|доработай|отредактируй)\b/iu.test(message)) return 'rewrite';
  return 'other';
}


/**
 * Resolve the one request's output budget before model work. `xCharLimit` is the caller's verified
 * personal X tier, or null only when no X account exists. A connected account with unknown tier or
 * failed refresh stays fail-closed at 280.
 */

