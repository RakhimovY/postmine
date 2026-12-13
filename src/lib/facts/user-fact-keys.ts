import type { FactKind } from './types';
import { profileConceptFromAlias } from './profile-canon';



type UserFactMultiplicity = 'singleton' | 'multi';
export type UserFactClassDefinition = {
  namespace: 'product' | 'founder' | 'client' | 'metric';
  className: string;
  kind: FactKind;
  multiplicity: UserFactMultiplicity;
  volatility: 'permanent' | 'slow' | 'volatile' | 'event';
};

const USER_FACT_CLASSES = [
  { namespace: 'product', className: 'pricing', kind: 'product_fact', multiplicity: 'singleton', volatility: 'slow' },
  { namespace: 'product', className: 'feature', kind: 'product_fact', multiplicity: 'multi', volatility: 'slow' },
  { namespace: 'product', className: 'update', kind: 'product_fact', multiplicity: 'multi', volatility: 'event' },
  { namespace: 'founder', className: 'preference', kind: 'founder_experience', multiplicity: 'singleton', volatility: 'slow' },
  { namespace: 'founder', className: 'experience', kind: 'founder_experience', multiplicity: 'multi', volatility: 'permanent' },
  { namespace: 'founder', className: 'lesson', kind: 'founder_experience', multiplicity: 'multi', volatility: 'permanent' },
  { namespace: 'client', className: 'story', kind: 'client_story', multiplicity: 'multi', volatility: 'slow' },
  { namespace: 'client', className: 'outcome', kind: 'client_story', multiplicity: 'multi', volatility: 'slow' },
  { namespace: 'metric', className: 'current', kind: 'metric_result', multiplicity: 'singleton', volatility: 'volatile' },
  { namespace: 'metric', className: 'result', kind: 'metric_result', multiplicity: 'multi', volatility: 'event' },
] as const satisfies readonly UserFactClassDefinition[];



const classByName = new Map<string, UserFactClassDefinition>(USER_FACT_CLASSES.map((definition) => [
  `${definition.namespace}.${definition.className}`,
  definition,
]));

export function userFactClass(value: string): UserFactClassDefinition | null {
  return classByName.get(value.normalize('NFKC').trim().toLocaleLowerCase('en')) ?? null;
}

export function normalizeFactQualifier(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/giu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return normalized || null;
}

function durableSourceSegment(value: string): string {
  const normalized = value.normalize('NFKC').trim().toLocaleLowerCase('en');
  if (!/^[a-z0-9_-]{1,128}$/.test(normalized)) throw new Error('invalid_durable_source_id');
  return normalized;
}

export function deriveUserFactSubject(input: {
  subjectClass: string;
  durableSourceId?: string;
  facetIndex?: number;
}): string {
  const normalizedClass = input.subjectClass.normalize('NFKC').trim().toLocaleLowerCase('en');
  const possibleAlias = normalizedClass.split('.').at(-1) ?? '';
  if (profileConceptFromAlias(possibleAlias)) throw new Error('reserved_profile_concept');
  const definition = userFactClass(normalizedClass);
  if (!definition) throw new Error('unknown_fact_class');
  const prefix = `user.${definition.namespace}.${definition.className}`;
  if (definition.multiplicity === 'singleton') return prefix;
  if (!Number.isInteger(input.facetIndex) || input.facetIndex! < 0 || input.facetIndex! > 2) {
    throw new Error('invalid_fact_facet');
  }
  if (!input.durableSourceId) throw new Error('invalid_durable_source_id');
  return `${prefix}.${durableSourceSegment(input.durableSourceId)}.${input.facetIndex}`;
}
