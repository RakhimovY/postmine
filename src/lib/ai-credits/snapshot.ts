import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { checkedAddInt64, CREDIT_UNIT_SCALE, INT64_MAX } from './arithmetic';
import { createAiCreditLedger } from './ledger';
import type { Allocation, Resource, ResourceBalance, Snapshot, Tier } from './contracts';
import { AI_ACTION_PRICES } from './quote';

export type AiCreditState = 'normal' | 'low' | 'exhausted';
export type AiCreditBalanceCause = 'sufficient' | 'reserved' | 'insufficient' | 'exhausted';
export interface AiCreditBalance {
  totalCredits: number;
  availableCredits: number;
  reservedCredits: number;
  spentCredits: number;
  actionCostCredits: number;
  actionAffordable: boolean;
  cause: AiCreditBalanceCause;
}
export type WireAllocation = Omit<Allocation, 'units'> & { units: string };
export type WireResourceBalance =
  | { kind: 'metered'; availableUnits: string; reservedUnits: string; spentUnits: string; allocations: WireAllocation[] }
  | Extract<ResourceBalance, { kind: 'legacy_unmetered' }>;
export type WireSnapshot = Omit<Snapshot, 'resources'> & { resources: Record<Resource, WireResourceBalance> };

/** Measured account state, including the actual three-resource provenance. No plan-size fallback. */
export interface AiCreditSnapshot {
  tier: Tier;
  percentRemaining: number;
  state: AiCreditState;
  resetAt: string | null;
  allowance: number;
  policyVersion: string;
  balance: AiCreditBalance;
  ledger: WireSnapshot;
}

function toCredits(units: bigint): number {
  return Number(units) / Number(CREDIT_UNIT_SCALE);
}
function wireBalance(balance: ResourceBalance): WireResourceBalance {
  if (balance.kind === 'legacy_unmetered') return balance;
  return {
    ...balance,
    availableUnits: balance.availableUnits.toString(),
    reservedUnits: balance.reservedUnits.toString(),
    spentUnits: balance.spentUnits.toString(),
    allocations: balance.allocations.map((allocation) => ({ ...allocation, units: allocation.units.toString() })),
  };
}
export function deriveAiCreditSnapshot(input: {
  snapshot: Snapshot;
  policyVersion: string;
  actionCostUnits: bigint;
}): AiCreditSnapshot {
  const { snapshot, actionCostUnits } = input;
  const ai = snapshot.resources.ai;
  if (ai.kind !== 'metered' || actionCostUnits <= BigInt('0') || actionCostUnits > INT64_MAX) {
    throw new Error('invalid_credit_snapshot');
  }
  let totalUnits = BigInt('0');
  for (const allocation of ai.allocations) totalUnits = checkedAddInt64(totalUnits, allocation.units);
  const actionAffordable = ai.availableUnits >= actionCostUnits;
  const cause: AiCreditBalanceCause = actionAffordable ? 'sufficient'
    : ai.reservedUnits > BigInt('0') && checkedAddInt64(ai.availableUnits, ai.reservedUnits) >= actionCostUnits ? 'reserved'
    : ai.availableUnits > BigInt('0') ? 'insufficient' : 'exhausted';
  const percentRemaining = ai.availableUnits === BigInt('0') ? 0
    : Math.max(1, Math.min(100, Number(ai.availableUnits * BigInt('100') / totalUnits)));
  return {
    tier: snapshot.entitlement.tier,
    percentRemaining,
    state: cause === 'exhausted' ? 'exhausted' : cause === 'sufficient' ? 'normal' : 'low',
    resetAt: snapshot.monthlyRefreshAt,
    allowance: toCredits(totalUnits),
    policyVersion: input.policyVersion,
    balance: {
      totalCredits: toCredits(totalUnits),
      availableCredits: toCredits(ai.availableUnits),
      reservedCredits: toCredits(ai.reservedUnits),
      spentCredits: toCredits(ai.spentUnits),
      actionCostCredits: toCredits(actionCostUnits),
      actionAffordable,
      cause,
    },
    ledger: {
      ...snapshot,
      resources: {
        ai: wireBalance(snapshot.resources.ai),
        publishing: wireBalance(snapshot.resources.publishing),
        api_reply: wireBalance(snapshot.resources.api_reply),
      },
    },
  };
}

/** One `billing_read_snapshot` read (the owner billing lock is unchanged). */
export async function readLedgerSnapshot(client: SupabaseClient, { accountId }: { accountId: string }): Promise<Snapshot> {
  const result = await createAiCreditLedger(client).readSnapshot({ accountId });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

 
export async function deriveAiCreditSnapshotFrom(client: SupabaseClient, snapshot: Snapshot): Promise<AiCreditSnapshot> {
  const policyVersion = `billing-v2-${snapshot.entitlement.tier}`;
  const policy = await client.from('ai_budget_policies').select('id').eq('version', policyVersion).single();
  if (policy.error || !policy.data) throw new Error('policy_unresolved');
  return deriveAiCreditSnapshot({
    snapshot, policyVersion,
    actionCostUnits: BigInt(AI_ACTION_PRICES.replyGenerate) * CREDIT_UNIT_SCALE,
  });
}

export async function readAiCreditSnapshot(
  client: SupabaseClient,
  { accountId }: { accountId: string },
): Promise<AiCreditSnapshot> {
  return deriveAiCreditSnapshotFrom(client, await readLedgerSnapshot(client, { accountId }));
}
