import type { FactKind, ProjectFact } from './types';
import {
  canonicalProfileSubject,
  profileConceptFromAlias,
} from './profile-canon';
import { deriveUserFactSubject, userFactClass } from './user-fact-keys';

export type ExtractedFactTarget = {
  subjectKey: string;
  kind: FactKind;
  volatility: ProjectFact['volatility'];
  expectedFactId: string | null;
} | {
  clarificationReason: 'fact_version_conflict' | 'kind_mismatch' | 'reserved_profile_concept' | 'unknown_fact_class';
};

export function resolveExtractedFactTarget(input: {
  subjectClass: string;
  profileConcept?: string | null;
  kind: FactKind;
  expectedFactId?: string | null;
  durableSourceId: string;
  facetIndex?: number | null;
  activeFacts: readonly Pick<ProjectFact, 'id' | 'subjectKey' | 'kind' | 'volatility'>[];
  trustedCorrectionFactIds?: readonly string[];
}): ExtractedFactTarget {
  const profileConcept = input.profileConcept
    ? profileConceptFromAlias(input.profileConcept)
    : profileConceptFromAlias(input.subjectClass.split('.').at(-1) ?? '');
  if (profileConcept) {
    const subjectKey = canonicalProfileSubject(profileConcept);
    const current = input.activeFacts.find((fact) => fact.subjectKey === subjectKey);
    const expectedFactId = input.expectedFactId
      ?? (current && input.trustedCorrectionFactIds?.includes(current.id) ? current.id : null);
    if (!current || expectedFactId !== current.id) return { clarificationReason: 'fact_version_conflict' };
    if (current.kind !== input.kind) return { clarificationReason: 'kind_mismatch' };
    return { subjectKey, kind: input.kind, volatility: current.volatility, expectedFactId };
  }

  if (input.expectedFactId) {
    const current = input.activeFacts.find((fact) => fact.id === input.expectedFactId);
    if (!current) return { clarificationReason: 'fact_version_conflict' };
    if (current.kind !== input.kind) return { clarificationReason: 'kind_mismatch' };
    return {
      subjectKey: current.subjectKey,
      kind: input.kind,
      volatility: current.volatility,
      expectedFactId: current.id,
    };
  }

  const definition = userFactClass(input.subjectClass);
  if (!definition) {
    try {
      deriveUserFactSubject({ subjectClass: input.subjectClass });
    } catch (error) {
      return {
        clarificationReason: error instanceof Error && error.message === 'reserved_profile_concept'
          ? 'reserved_profile_concept'
          : 'unknown_fact_class',
      };
    }
    return { clarificationReason: 'unknown_fact_class' };
  }
  if (definition.kind !== input.kind) return { clarificationReason: 'kind_mismatch' };
  try {
    return {
      subjectKey: deriveUserFactSubject({
        subjectClass: input.subjectClass,
        durableSourceId: input.durableSourceId,
        facetIndex: input.facetIndex ?? 0,
      }),
      kind: definition.kind,
      volatility: definition.volatility,
      expectedFactId: null,
    };
  } catch (error) {
    return {
      clarificationReason: error instanceof Error && error.message === 'reserved_profile_concept'
        ? 'reserved_profile_concept'
        : 'unknown_fact_class',
    };
  }
}
