/**
 * Remix: a NEW composer draft written from one of the author's own posts. Pure rules (no I/O), shared by
 * the server service and its tests. The engine is the composer rewrite engine; this file owns the directives,
 * the metrics signal and the output guard that runs before the credit commit.
 */
import { lintAiTells } from '@/lib/ai-detection/lint';
import { detectScript } from '@/lib/text/detect-script';
import { stripAiTypography } from '@/lib/text/strip-typography';

export const REMIX_MODES = ['continue', 'rephrase'] as const;
export type RemixMode = (typeof REMIX_MODES)[number];

export const REMIX_DIRECTIVES: Record<RemixMode, string> = {
  continue: 'Write a new standalone post that continues the idea of the source post: the next step, a further lesson, or a concrete example from the same line of thought. Do not repeat the source. Do not invent facts, numbers, results or claims; advice and questions are fine. Write it as the author\'s own new post, in English.',
  rephrase: 'Write the same idea as a fresh standalone post in English: different words, a different opening and structure. Keep its facts and perspective, and add no new claim.',
};

export type RemixMetrics = { views: number | null; likes: number | null; replies: number | null };

/** The metrics are a signal of what worked for this author. They are never facts to repeat. */
export function remixSignal(metrics: RemixMetrics | null | undefined): string | null {
  if (!metrics) return null;
  const parts: string[] = [];
  if (typeof metrics.views === 'number') parts.push(`${metrics.views} views`);
  if (typeof metrics.likes === 'number') parts.push(`${metrics.likes} likes`);
  if (typeof metrics.replies === 'number') parts.push(`${metrics.replies} replies`);
  if (parts.length === 0) return null;
  return `Signal, not facts: the source post got ${parts.join(', ')}. Let that guide what to keep. Never repeat these numbers.`;
}

export function remixDirective(mode: RemixMode, metrics: RemixMetrics | null | undefined): string {
  return [REMIX_DIRECTIVES[mode], remixSignal(metrics)].filter(Boolean).join(' ');
}

/**
 * The output guard, applied before the credit commit. Long dashes and curly quotes are normalized first.
 * A result is refused when it is empty, contains Cyrillic (the output is English only), or carries an
 * AI tell (banned phrase, hedging opener, wrap-up, connector, contrast or rhythm pattern).
 */
export function remixFinalize(text: string): string | null {
  const plain = stripAiTypography(text).trim();
  if (plain === '') return null;
  if (detectScript(plain, 'ru').contains) return null;
  if (lintAiTells(plain).reasons.length > 0) return null;
  return plain;
}
