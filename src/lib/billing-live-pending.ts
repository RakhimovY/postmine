import 'server-only';

import type { PolarSubscription } from '@/lib/services/polar';
import { classifyCatalogProduct, readBillingCatalog, type BillingCatalogRow } from '@/lib/billing-catalog';
import type { CatalogPlanId, Interval } from '@/components/billing/catalog';
import type { BillingPlanChoice, LivePending, LiveRead } from '@/components/billing/billing-state';
import { readDashboardSubscription } from '@/lib/billing-sync';
import { createAdminSupabase } from '@/lib/services/supabase';

const CATALOG_PLANS: readonly CatalogPlanId[] = ['starter', 'pro', 'ultra_4k', 'ultra_10k', 'ultra_20k', 'ultra_50k', 'ultra_100k'];

/** The pending change of a live subscription, or null when there is none or it is not a display plan (Advanced is history). */
export function livePendingOf(subscription: PolarSubscription | null, catalog: readonly BillingCatalogRow[]): LivePending {
  const pending = subscription?.pendingUpdate;
  if (!pending?.productId) return null;
  const sku = classifyCatalogProduct(catalog, pending.productId);
  if (!sku || !CATALOG_PLANS.includes(sku.tier as CatalogPlanId)) return null;
  return {
    plan: sku.tier as CatalogPlanId,
    interval: (sku.interval === 'month' ? 'monthly' : 'yearly') satisfies Interval,
    effectiveAt: pending.appliesAt.toISOString(),
  };
}

 
export function isLiveSubscription(subscription: PolarSubscription, now: Date = new Date()): boolean {
  if (['revoked', 'incomplete_expired', 'unpaid'].includes(subscription.status)) return false;
  if (subscription.status === 'canceled' && (subscription.endedAt != null || !subscription.cancelAtPeriodEnd)) return false;
  return subscription.endedAt == null || subscription.endedAt.getTime() > now.getTime();
}

/** The plan a live subscription stands for: free with none, legacy_advanced for Advanced, null for a product the catalog does not show or a subscription that is not live. */
export function liveCurrentOf(subscription: PolarSubscription | null, catalog: readonly BillingCatalogRow[]): BillingPlanChoice | null {
  if (subscription === null) return 'free';
  if (!isLiveSubscription(subscription)) return null;
  const sku = classifyCatalogProduct(catalog, subscription.productId);
  if (!sku) return null;
  if (sku.tier === 'advanced') return 'legacy_advanced';
  return CATALOG_PLANS.includes(sku.tier as CatalogPlanId) ? sku.tier as CatalogPlanId : null;
}

/** Dashboard layout read: one page-load read under the 3 s deadline; a failed read is the unknown live state. */
export async function readLiveForLayout(ownerId: string): Promise<LiveRead> {
  try {
    const admin = createAdminSupabase();
    const read = await readDashboardSubscription(admin, ownerId);
    if (read.state === 'unknown') return { state: 'unknown' };
    const catalog = await readBillingCatalog(admin);
    const live = read.subscription && isLiveSubscription(read.subscription) ? read.subscription : null;
    return { state: 'known', current: liveCurrentOf(live, catalog), pending: livePendingOf(live, catalog) };
  } catch {
    return { state: 'unknown' };
  }
}
