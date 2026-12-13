import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import type { EffectiveEntitlement } from './contracts';
import { deriveAiCreditSnapshotFrom, readLedgerSnapshot, type AiCreditSnapshot } from './snapshot';



export async function readDashboardBilling<Row>(input: {
  client: SupabaseClient;
  accountId: string;
  readRow: (effectiveEntitlement: () => Promise<EffectiveEntitlement>) => Promise<Row>;
  onSnapshotUnavailable: (error: unknown) => void;
}): Promise<{ row: Row; creditSnapshot: AiCreditSnapshot | null }> {
  const ledger = readLedgerSnapshot(input.client, { accountId: input.accountId });
  const creditSnapshot = ledger
    .then((snapshot) => deriveAiCreditSnapshotFrom(input.client, snapshot))
    .catch((error: unknown) => {
      input.onSnapshotUnavailable(error);
      return null;
    });
  const [row, credit] = await Promise.all([
    input.readRow(() => ledger.then((snapshot) => snapshot.entitlement)),
    creditSnapshot,
  ]);
  return { row, creditSnapshot: credit };
}
