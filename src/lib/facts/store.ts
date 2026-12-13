/** Canonical server-only persistence seam for active project facts and atomic versions. */
import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { factFromRow, type ProjectFact } from './types';
import {
  FactOperationFailure,
  normalizeFactOperationCode,
  runFactOperation,
  type FactOperationCode,
} from './operations';

export interface FactWrite {
  action?: 'upsert' | 'retract';
  subjectKey: string; kind: ProjectFact['kind']; value: string; volatility: ProjectFact['volatility'];
  origin: ProjectFact['origin']; sourceRef?: string | null; evidenceQuote: string; confidence: number;
  asOf: string; containsThirdPartyPii?: boolean;
  expectedFactId?: string | null;
  displayQualifier?: string | null;
  authority?: ProjectFact['authority'];
  provenance?: ProjectFact['provenance'];
}

export class FactWriteError extends FactOperationFailure {
  constructor(code: FactOperationCode) {
    super(code);
    this.name = 'FactWriteError';
  }
}

type FactBatchResult = {
  outcome: 'completed' | 'no_change';
  code: FactOperationCode;
  writtenCount: number;
  unchangedCount: number;
  facts: ProjectFact[];
};

export async function listFacts(projectId: string, workspaceId: string): Promise<ProjectFact[]> {
  const { data, error } = await createAdminSupabase().from('project_facts').select('*')
    .eq('project_id', projectId).eq('workspace_id', workspaceId).eq('status', 'active')
    .eq('automatic_inventory', true).order('observed_at', { ascending: false });
  if (error) throw new Error(`listFacts: ${error.message}`);
  return (data ?? []).map((row) => factFromRow(row as Record<string, unknown>));
}

export async function retractFact(
  projectId: string,
  workspaceId: string,
  factId: string,
  createdBy: string,
): Promise<boolean> {
  const { data, error } = await createAdminSupabase().from('project_facts').select('*')
    .eq('id', factId).eq('project_id', projectId).eq('workspace_id', workspaceId).eq('status', 'active').maybeSingle();
  if (error) throw new FactWriteError('storage_error');
  if (!data) return false;
  const fact = factFromRow(data as Record<string, unknown>);
  const result = await writeFactBatch(projectId, workspaceId, createdBy, [{
    action: 'retract',
    subjectKey: fact.subjectKey,
    kind: fact.kind,
    value: fact.value,
    volatility: fact.volatility,
    origin: fact.origin,
    sourceRef: fact.sourceRef,
    evidenceQuote: fact.evidenceQuote,
    confidence: fact.confidence,
    asOf: fact.asOf,
    containsThirdPartyPii: fact.containsThirdPartyPii,
    expectedFactId: fact.id,
    displayQualifier: fact.displayQualifier,
    authority: 'chat_correction',
    provenance: 'chat_correction',
  }]);
  return result.writtenCount === 1;
}

export async function writeFactBatch(
  projectId: string,
  workspaceId: string,
  createdBy: string,
  writes: readonly FactWrite[],
): Promise<FactBatchResult> {
  if (writes.length === 0) return {
    outcome: 'no_change', code: 'no_change', writtenCount: 0, unchangedCount: 0, facts: [],
  };
  return runFactOperation({
    operation: 'write', projectId, workspaceId, userId: createdBy, inputCount: writes.length,
  }, async () => {
    const { data, error } = await createAdminSupabase().rpc('write_project_facts', {
      p_project_id: projectId,
      p_workspace_id: workspaceId,
      p_created_by: createdBy,
      p_writes: writes.map((fact) => ({
        action: fact.action ?? 'upsert',
        subject_key: fact.subjectKey,
        kind: fact.kind,
        value: fact.value,
        volatility: fact.volatility,
        source_kind: fact.origin,
        source_ref: fact.sourceRef ?? null,
        evidence_quote: fact.evidenceQuote,
        confidence: fact.confidence,
        observed_at: fact.asOf,
        contains_third_party_pii: fact.containsThirdPartyPii ?? false,
        expected_fact_id: fact.expectedFactId ?? null,
        display_qualifier: fact.displayQualifier ?? null,
        write_authority: fact.authority ?? 'user_extraction',
        provenance: fact.provenance ?? 'user_extraction',
      })),
    });
    if (error) throw new FactWriteError('storage_error');
    const payload = data as {
      outcome?: unknown;
      code?: unknown;
      written_count?: unknown;
      unchanged_count?: unknown;
      facts?: unknown;
    } | null;
    const code = normalizeFactOperationCode(payload?.code);
    if (payload?.outcome === 'failed') throw new FactWriteError(code);
    if (payload?.outcome !== 'completed' && payload?.outcome !== 'no_change') {
      throw new FactWriteError('storage_error');
    }
    const result: FactBatchResult = {
      outcome: payload.outcome,
      code,
      writtenCount: typeof payload.written_count === 'number' ? payload.written_count : 0,
      unchangedCount: typeof payload.unchanged_count === 'number' ? payload.unchanged_count : 0,
      facts: Array.isArray(payload.facts)
        ? payload.facts.map((row) => factFromRow(row as Record<string, unknown>))
        : [],
    };
    const expectedActiveRows = writes.filter((fact) => fact.action !== 'retract').length;
    if (result.facts.length !== expectedActiveRows) throw new FactWriteError('storage_error');
    return result;
  }, (result) => ({
    code: result.code,
    writtenCount: result.writtenCount,
    unchangedCount: result.unchangedCount,
  }));
}

export async function supersedeFact(projectId: string, workspaceId: string, createdBy: string, fact: FactWrite): Promise<ProjectFact> {
  const result = await writeFactBatch(projectId, workspaceId, createdBy, [fact]);
  const saved = result.facts[0];
  if (!saved) throw new FactWriteError('storage_error');
  return saved;
}


