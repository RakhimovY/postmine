export const CANONICAL_PROFILE_SUBJECTS = [
  'profile.one_liner',
  'profile.value_prop',
  'profile.icp',
  'profile.description',
  'profile.about_me',
] as const;

export type CanonicalProfileSubject = (typeof CANONICAL_PROFILE_SUBJECTS)[number];
export type CanonicalProfileConcept = CanonicalProfileSubject extends `profile.${infer Concept}`
  ? Concept
  : never;

const PROFILE_ALIASES: Readonly<Record<string, CanonicalProfileConcept>> = {
  one_liner: 'one_liner',
  one_line: 'one_liner',
  one_line_description: 'one_liner',
  tagline: 'one_liner',
  value_prop: 'value_prop',
  value_proposition: 'value_prop',
  positioning: 'value_prop',
  product_value: 'value_prop',
  icp: 'icp',
  audience: 'icp',
  target_audience: 'icp',
  target_customer: 'icp',
  ideal_customer: 'icp',
  description: 'description',
  product_description: 'description',
  about_product: 'description',
  about_me: 'about_me',
  founder_bio: 'about_me',
  founder_story: 'about_me',
  about_founder: 'about_me',
};

const normalizedAlias = (value: string): string => value
  .normalize('NFKC')
  .trim()
  .toLocaleLowerCase('en')
  .replace(/[\s-]+/g, '_');

export function profileConceptFromAlias(value: string): CanonicalProfileConcept | null {
  return PROFILE_ALIASES[normalizedAlias(value)] ?? null;
}

export function canonicalProfileSubject(concept: CanonicalProfileConcept): CanonicalProfileSubject {
  return `profile.${concept}`;
}
