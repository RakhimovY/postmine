


export const JUDGE_WEIGHT = 0.6;
export const LINT_WEIGHT = 0.4;

export function aiTellsScore(j: number, l: number): number {
  // Rounded in tenths after trimming float noise, so 10 * 0.35 lands on 3.5, not 3.4999...
  return Math.round(Number((100 * (JUDGE_WEIGHT * j + LINT_WEIGHT * l)).toFixed(6))) / 10;
}
