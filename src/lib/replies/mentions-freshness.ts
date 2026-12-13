


/** Refresh window: a complete run keeps `covered_to` within it, and an older one triggers a refresh. */
export const MENTIONS_REFRESH_WINDOW_MS = 10 * 60_000;

export function mentionsCoverageFresh(coveredTo: string | null, nowMs: number): boolean {
  if (coveredTo === null) return false;
  const at = Date.parse(coveredTo);
  return Number.isFinite(at) && nowMs - at < MENTIONS_REFRESH_WINDOW_MS;
}
