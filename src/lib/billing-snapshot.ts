import type { BillingSnapshot } from '@/components/billing/billing-state';
import { readFreeUntil, readIntroState, type BillingRow } from '@/lib/billing';
import { readLiveForLayout } from '@/lib/billing-live-pending';

/** The owner's billing snapshot the dashboard shows: the dashboard layout and the extension's billing route read it through this one function. */
export async function dashboardBillingSnapshot(userId: string, row: BillingRow | null): Promise<BillingSnapshot | null> {
  if (!row) return null;
   
   
  const [live, introState, freeUntil] = await Promise.all([readLiveForLayout(userId), readIntroState(userId), readFreeUntil(userId)]);
  return {
    plan: row.plan,
    status: row.status,
    current_period_end: row.current_period_end,
    cancel_at_period_end: row.cancel_at_period_end,
    effectiveEntitlement: row.effectiveEntitlement,
    live,
    introEligible: introState === 'eligible' || introState === 'resumable',
    freeUntil,
  };
}
