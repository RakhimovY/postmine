/** Canonical TypeScript and validation model matching the project_facts DB mapping. */
import { z } from 'zod';
import type { GroundingEvidenceKind } from './evidence';

export const factKindSchema = z.enum(['product_fact', 'founder_experience', 'client_story', 'metric_result']);
export const factVolatilitySchema = z.enum(['permanent', 'slow', 'volatile', 'event']);
export const factOriginSchema = z.enum(['site', 'github', 'user', 'analytics', 'x', 'reddit']);
export const factAuthoritySchema = z.enum([
  'chat_correction',
  'profile_edit',
  'site_parser',
  'github',
  'user_extraction',
  'analytics',
]);
export const factProvenanceSchema = z.enum([
  'chat_correction',
  'profile_edit',
  'onboarding',
  'site_parser',
  'github',
  'legacy_backfill',
  'user_extraction',
  'client_confirmation',
  'analytics',
]);
export type FactKind = z.infer<typeof factKindSchema>;
export type FactOrigin = z.infer<typeof factOriginSchema>;
export type FactAuthority = z.infer<typeof factAuthoritySchema>;
export type FactProvenance = z.infer<typeof factProvenanceSchema>;

export interface ProjectFact {
  id: string;
  projectId: string;
  workspaceId: string;
  subjectKey: string;
  kind: GroundingEvidenceKind;
  value: string;
  volatility: z.infer<typeof factVolatilitySchema>;
  origin: FactOrigin;
  sourceRef: string | null;
  displayQualifier?: string | null;
  authority?: FactAuthority | null;
  provenance?: FactProvenance | null;
  evidenceQuote: string;
  confidence: number;
  asOf: string;
  status: 'active' | 'superseded' | 'retracted';
  supersedesFactId: string | null;
  containsThirdPartyPii: boolean;
  githubRepositoryId?: number | null;
  sourceVisibility?: 'public' | 'private';
  privateCode?: boolean;
  automaticInventory?: boolean;
}

export function factFromRow(row: Record<string, unknown>): ProjectFact {
  return {
    id: row.id as string, projectId: row.project_id as string, workspaceId: row.workspace_id as string,
    subjectKey: row.subject_key as string, kind: row.kind as GroundingEvidenceKind, value: row.value as string,
    volatility: row.volatility as ProjectFact['volatility'], origin: row.source_kind as ProjectFact['origin'],
    sourceRef: (row.source_ref as string | null) ?? null, evidenceQuote: row.evidence_quote as string,
    displayQualifier: (row.display_qualifier as string | null) ?? null,
    authority: (row.write_authority as ProjectFact['authority']) ?? null,
    provenance: (row.provenance as ProjectFact['provenance']) ?? null,
    confidence: row.confidence as number, asOf: row.observed_at as string,
    status: row.status as ProjectFact['status'],
    supersedesFactId: (row.supersedes_fact_id as string | null) ?? null,
    containsThirdPartyPii: Boolean(row.contains_third_party_pii),
    githubRepositoryId: typeof row.github_repository_id === 'number' ? row.github_repository_id : null,
    sourceVisibility: row.source_visibility === 'private' ? 'private' : 'public',
    privateCode: Boolean(row.private_code),
    automaticInventory: row.automatic_inventory !== false,
  };
}
