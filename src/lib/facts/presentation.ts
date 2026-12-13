import type { FactOrigin, ProjectFact } from './types';

export type PresentedProjectFact = {
  id: string;
  attachmentRef?: string;
  subjectKey: string;
  kind: ProjectFact['kind'];
  value: string;
  volatility: ProjectFact['volatility'];
  sourceKind: FactOrigin;
  sourceRef?: string;
  evidence: string;
  confidence?: number;
  observedAt?: string;
  status: ProjectFact['status'];
};

export type ProjectProfileFactProjection = {
  one_liner?: string | null;
  value_prop?: string | null;
  icp?: string | null;
  description?: string | null;
  onboarding?: { about_me?: unknown } | null;
};

const normalizedFactValue = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();

export function presentStoredFact(fact: ProjectFact): PresentedProjectFact {
  return {
    id: fact.id,
    ...(fact.status === 'active' ? { attachmentRef: fact.id } : {}),
    subjectKey: fact.subjectKey,
    kind: fact.kind,
    value: fact.value,
    volatility: fact.volatility,
    sourceKind: fact.origin,
    ...(fact.sourceRef ? { sourceRef: fact.sourceRef } : {}),
    evidence: fact.evidenceQuote,
    confidence: fact.confidence,
    observedAt: fact.asOf,
    status: fact.status,
  };
}

/** Profile values are readable context, but only persisted project_facts can be attached to Chat. */
export function mergeFactsWithProfileProjection(
  facts: readonly PresentedProjectFact[],
  profile: ProjectProfileFactProjection | null,
  projectUrl: string | null,
): PresentedProjectFact[] {
  if (!profile) return [...facts];
  const aboutMe = typeof profile.onboarding?.about_me === 'string' ? profile.onboarding.about_me : null;
  const candidates: Array<{
    subjectKey: string;
    value: string | null | undefined;
    kind: PresentedProjectFact['kind'];
    sourceKind: PresentedProjectFact['sourceKind'];
  }> = [
    { subjectKey: 'profile.one_liner', value: profile.one_liner, kind: 'product_fact', sourceKind: 'site' },
    { subjectKey: 'profile.value_prop', value: profile.value_prop, kind: 'product_fact', sourceKind: 'site' },
    { subjectKey: 'profile.icp', value: profile.icp, kind: 'product_fact', sourceKind: 'site' },
    { subjectKey: 'profile.description', value: profile.description, kind: 'product_fact', sourceKind: 'site' },
    { subjectKey: 'profile.about_me', value: aboutMe, kind: 'founder_experience', sourceKind: 'user' },
  ];
  const seen = new Set(facts.map((fact) => normalizedFactValue(fact.value)));
  const projection = candidates.flatMap((candidate) => {
    const value = candidate.value?.trim();
    if (!value) return [];
    const normalized = normalizedFactValue(value);
    if (seen.has(normalized)) return [];
    seen.add(normalized);
    return [{
      id: `profile-${candidate.subjectKey}`,
      subjectKey: candidate.subjectKey,
      kind: candidate.kind,
      value,
      volatility: candidate.kind === 'founder_experience' ? 'permanent' as const : 'slow' as const,
      sourceKind: candidate.sourceKind,
      ...(candidate.sourceKind === 'site' && projectUrl ? { sourceRef: projectUrl } : {}),
      evidence: value,
      status: 'active' as const,
    }];
  });
  return [...facts, ...projection];
}
