


import { codepointLength } from '@/lib/text/codepoint-length';

export const STUDIO_POST_MAX_CHARS = 2000;
/** Share of the 4-grams of the text, or of the sample, shared between them above which the text is a near-copy. */
const NEAR_COPY_SHARE = 0.25;

export type StudioQualityIssue = 'length' | 'near_copy' | 'several_posts';

/** A line of only dashes, stars or underscores: the model wrote more than one post in the answer (the chat's writes only). */
const POST_SEPARATOR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/m;

function wordGrams(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const grams = new Set<string>();
  for (let i = 0; i + 4 <= words.length; i++) grams.add(words.slice(i, i + 4).join(' '));
  return grams;
}

/** The larger of the two shares of 4-grams the text and the sample have in common (each over its own 4-grams). */
export function sharedGramShare(text: string, sample: { text: string }): number {
  const own = wordGrams(text);
  const shared = wordGrams(sample.text);
  let hits = 0;
  for (const gram of own) if (shared.has(gram)) hits++;
  return Math.max(own.size > 0 ? hits / own.size : 0, shared.size > 0 ? hits / shared.size : 0);
}

export function studioPostQualityIssue(text: string, sample?: { text: string }, chat = false): StudioQualityIssue | null {
  const length = codepointLength(text);
  if (length === 0 || length > STUDIO_POST_MAX_CHARS) return 'length';
  if (chat && POST_SEPARATOR.test(text)) return 'several_posts';
  if (sample && sharedGramShare(text, sample) > NEAR_COPY_SHARE) return 'near_copy';
  return null;
}
