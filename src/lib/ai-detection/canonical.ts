


import twitterText from 'twitter-text';

const { extractHashtagsWithIndices, extractMentionsWithIndices, extractUrlsWithIndices } = twitterText;

export interface CanonicalText {
  text: string;
  /** `origin[i]` = index in the original text of canonical character `i`. */
  origin: number[];
}

export function canonicalize(original: string): CanonicalText {
  const removed = new Uint8Array(original.length);
  const entities = [
    ...(extractUrlsWithIndices(original) ?? []),
    ...(extractMentionsWithIndices(original) ?? []),
    ...(extractHashtagsWithIndices(original) ?? []),
  ];
  for (const { indices: [start, end] } of entities) removed.fill(1, start, end);
  let text = '';
  const origin: number[] = [];
  let pendingSpace = -1;
  for (let index = 0; index < original.length; index += 1) {
    const char = original[index]!;
    // A stripped token separates words like whitespace does.
    if (removed[index] || /\s/u.test(char)) {
      if (pendingSpace === -1) pendingSpace = index;
      continue;
    }
    if (pendingSpace !== -1 && text.length > 0) {
      text += ' ';
      origin.push(pendingSpace);
    }
    pendingSpace = -1;
    text += char;
    origin.push(index);
  }
  return { text, origin };
}

/** A canonical `[start, end)` span as the matching span of the original text. */
export function originalSpan(canonical: CanonicalText, span: { start: number; end: number }): { start: number; end: number } {
  return { start: canonical.origin[span.start]!, end: canonical.origin[span.end - 1]! + 1 };
}

export const GATE_MIN_NON_SPACE = 80;
export const GATE_MIN_WORDS = 12;

/**
 * The gate (spec step 2): at least 80 non-space characters and 12 words. Language is not gated:
 * the product is English-only, and short English prose often ranks unconfidently under the
 * classifier, so the judge decides. Refusing it on a language guess would be a false "too short".
 */
export function passesGate(canonical: string): boolean {
  if (canonical.replace(/\s/gu, '').length < GATE_MIN_NON_SPACE) return false;
  const words = canonical.match(/[\p{L}\p{N}]+(?:['\u2019-][\p{L}\p{N}]+)*/gu) ?? [];
  if (words.length < GATE_MIN_WORDS) return false;
  return true;
}
