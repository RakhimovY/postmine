

export type SeriesBasis = 'observed' | 'publish_date';

/**
 * Observed history covers the period only when every elapsed day (day <= today) has a known observed value. Until then the
 * publish-date series is drawn for the whole period; an unobserved day is never drawn as 0.
 */
export function seriesBasisOf(observed: readonly { day: string; value: number | null }[], today: string): SeriesBasis {
  const elapsed = observed.filter((point) => point.day <= today);
  return elapsed.length > 0 && elapsed.every((point) => point.value !== null) ? 'observed' : 'publish_date';
}
