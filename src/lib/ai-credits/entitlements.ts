import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { createAiCreditLedger } from './ledger';
import type { EffectiveEntitlement, Snapshot } from './contracts';

/** Accounting projection recovers protected never-started holds; subscription status cannot create access or grants. */
export async function readEffectiveEntitlement(
  client: SupabaseClient,
  accountId: string,
): Promise<EffectiveEntitlement> {
  const result = await createAiCreditLedger(client).readSnapshot({ accountId });
  if (!result.ok) throw new Error(result.error);
  return result.value.entitlement;
}

export interface AiAdmissionContext {
  tier: EffectiveEntitlement['tier'];
  periodEndsAt: string | null;
  policyId: string;
  policyVersion: string;
  snapshot: Snapshot;
}

/** The canonical action/cost policy is metadata, never a grant or balance fallback. */
export async function readAiAdmissionContext(
  client: SupabaseClient,
  { accountId }: { accountId: string },
): Promise<AiAdmissionContext> {
  const result = await createAiCreditLedger(client).readSnapshot({ accountId });
  if (!result.ok) throw new Error(result.error);
  const snapshot = result.value;
  const { data, error } = await client
    .from('ai_budget_policies')
    .select('id,version')
    .eq('version', `billing-v2-${snapshot.entitlement.tier}`)
    .single();
  if (error || !data || typeof data.id !== 'string' || typeof data.version !== 'string') {
    throw new Error('policy_unresolved');
  }
  return {
    tier: snapshot.entitlement.tier,
    periodEndsAt: snapshot.entitlement.endsAt,
    policyId: data.id,
    policyVersion: data.version,
    snapshot,
  };
}
