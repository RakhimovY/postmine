/** Planning-facing projection: active facts, explicit freshness mode, and safe provenance. */
import { type EvidenceEvaluation, type GroundingEvidence } from './evidence';

export interface CatalogFact extends GroundingEvidence {
  evaluation: EvidenceEvaluation;
  evidenceQuote: string;
  sourceRef: string | null;
  containsThirdPartyPii: boolean;
}



export type PromptFact = Pick<GroundingEvidence, 'id' | 'kind' | 'origin' | 'volatility' | 'asOf' | 'text'> & {
  evaluation: EvidenceEvaluation;
};

/** Canonical sanitizer for untrusted prose crossing into a model prompt as data. */
export function sanitizePromptDataText(text: string, maxChars = 600): string {
  return text
    .normalize('NFKC')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}




