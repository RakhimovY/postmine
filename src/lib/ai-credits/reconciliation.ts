import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import {
  createAiCreditAdmin,
  type AiCreditOperatorMetadata,
  type AiCreditOperatorResult,
} from './admin';
import type { AiCreditRpcClient } from './ledger';

export interface ReconcileAiCreditsInput {
  accountId?: string;
  requestId?: string;
}

export interface ReconciliationCandidate {
  accountId: string;
  requestId: string;
  disposition: 'finalize' | 'release' | 'pending';
  chargeUnits: bigint;
}

export interface ReconciliationResult extends AiCreditOperatorResult {
  operation: 'reconcile';
  details: Record<string, unknown> & { candidates: ReconciliationCandidate[] };
}

function asReconciliationResult(result: AiCreditOperatorResult): ReconciliationResult {
  if (result.operation !== 'reconcile') throw new Error('invalid_reconciliation_operation');
  const candidates = result.details.candidates;
  if (!Array.isArray(candidates)) throw new Error('invalid_reconciliation_candidates');
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('invalid_reconciliation_candidate');
    }
    const row = candidate as Record<string, unknown>;
    if (
      typeof row.accountId !== 'string'
      || typeof row.requestId !== 'string'
      || !['finalize', 'release', 'pending'].includes(String(row.disposition))
      || typeof row.chargeUnits !== 'bigint'
    ) {
      throw new Error('invalid_reconciliation_candidate');
    }
  }
  return result as ReconciliationResult;
}

function reconciliationOperation(input: ReconcileAiCreditsInput) {
  if (input.requestId && !input.accountId) throw new Error('reconciliation_account_required');
  return {
    operation: 'reconcile' as const,
    accountId: input.accountId,
    requestId: input.requestId,
  };
}

export function createAiCreditReconciliation(client: AiCreditRpcClient) {
  const admin = createAiCreditAdmin(client);
  return {
    async preview(input: ReconcileAiCreditsInput): Promise<ReconciliationResult> {
      const result = await admin.preview(reconciliationOperation(input));
      return asReconciliationResult(result);
    },

    async apply(
      input: ReconcileAiCreditsInput,
      metadata: AiCreditOperatorMetadata,
    ): Promise<ReconciliationResult> {
      const result = await admin.apply(reconciliationOperation(input), metadata);
      return asReconciliationResult(result);
    },
  };
}

export function createServerAiCreditReconciliation() {
  return createAiCreditReconciliation(createAdminSupabase());
}
