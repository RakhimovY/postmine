


import type { RoastOutcome, RoastTally } from './types';

/** Counts of a set of successfully classified posts, in the binary product vocabulary. */
export interface RoastClassificationCounts {
  /** Posts classified `ai_slop`. */
  aiSlop: number;
  /** Posts classified at all (ai_slop + not_ai_slop) - the only valid denominator. */
  classified: number;
}



export function binarySlopScore(counts: RoastClassificationCounts): number | null {
  if (counts.classified <= 0) return null;
  return Math.round((100 * counts.aiSlop) / counts.classified);
}

/**
 * Adapter for the presentation tally the feed renders (a pass/mixed/slop/context/error
 * bucket per post). Both `pass` and `mixed` are SUCCESSFUL classifications of the display
 * vocabulary, so they share the not-ai_slop side of the denominator; context and error
 * posts are not classifications and stay out of it entirely.
 */
export function computeSlopScore(tally: RoastTally): number | null {
  return binarySlopScore({
    aiSlop: tally.slop,
    classified: tally.pass + tally.mixed + tally.slop,
  });
}

export type ScoreTone = 'good' | 'mixed' | 'poor';

/**
 * Colour bands (the approved mockup): green < 35, yellow 35..64, red >= 65. The tone is
 * always paired with a text label - colour never carries the meaning alone.
 */
export function scoreTone(percent: number): ScoreTone {
  if (percent < 35) return 'good';
  if (percent < 65) return 'mixed';
  return 'poor';
}

export function scoreLabel(tone: ScoreTone): string {
  if (tone === 'good') return 'Low slop';
  if (tone === 'mixed') return 'Medium slop';
  return 'High slop';
}



export function tallyOutcomes(outcomes: RoastOutcome[]): RoastTally {
  const tally: RoastTally = { pass: 0, mixed: 0, slop: 0, context: 0, error: 0 };
  for (const outcome of outcomes) tally[outcome] += 1;
  return tally;
}

/**
 * A resumed retry's final tally: the slice assessed before it plus the slice it assessed.
 * Both run engines (mock controller, API client) fold the prior slice through here.
 */
export function addTallies(prior: RoastTally, fresh: RoastTally): RoastTally {
  return {
    pass: prior.pass + fresh.pass,
    mixed: prior.mixed + fresh.mixed,
    slop: prior.slop + fresh.slop,
    context: prior.context + fresh.context,
    error: prior.error + fresh.error,
  };
}
