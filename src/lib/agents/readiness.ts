


import type { ProductProfile } from '@/lib/projects/project-body-schema';

export interface ProfileReadiness {
  /** True only when the profile carries enough real substance to generate truthfully. */
  ready: boolean;
  /** The missing requirement keys (for the "enrich your profile" hint). */
  missing: string[];
}

const has = (s?: string): boolean => typeof s === 'string' && s.trim().length > 0;

/**
 * Is the profile substantive enough to originate a truthful post? Requires, at
 * minimum: a name, at least one "what it is" line (one_liner / tagline /
 * description), and at least one substance signal (value_prop, a feature, ICP,
 * category, or a pain term). Below that, generation is suppressed (thin_profile).
 */
export function assessProfileReadiness(profile: ProductProfile): ProfileReadiness {
  const missing: string[] = [];

  if (!has(profile.name)) missing.push('name');

  const hasWhat = has(profile.one_liner) || has(profile.tagline) || has(profile.description);
  if (!hasWhat) missing.push('summary');

  const substanceSignals =
    (has(profile.value_prop) ? 1 : 0) +
    ((profile.features?.length ?? 0) > 0 ? 1 : 0) +
    (has(profile.icp) ? 1 : 0) +
    (has(profile.category) ? 1 : 0) +
    ((profile.pain_terms?.length ?? 0) > 0 ? 1 : 0);
  if (substanceSignals < 1) missing.push('substance');

  return { ready: missing.length === 0, missing };
}
