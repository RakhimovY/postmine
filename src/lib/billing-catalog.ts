import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Product } from '@polar-sh/sdk/models/components/product.js';
import type { Discount } from '@polar-sh/sdk/models/components/discount.js';
import { createAdminSupabase } from '@/lib/services/supabase';
import { getPolar, productIdForSlot, monthlyProductIds, type PlanSku, type PlanTier } from '@/lib/services/polar';
import { logError, logWarn } from '@/lib/log';

/** TS money authority; the real-DB parity case pins SQL's slot-derived amounts. Yearly = 10 x monthly. */
export const BILLING_NET_CENTS = {
  starter: 2900, pro: 4900, advanced: 9900, advancedPromo: 3900,
  ultra_4k: 9900, ultra_10k: 21900, ultra_20k: 39900, ultra_50k: 89900, ultra_100k: 164900,
  starter_yearly: 29000, pro_yearly: 49000,
  ultra_4k_yearly: 99000, ultra_10k_yearly: 219000, ultra_20k_yearly: 399000, ultra_50k_yearly: 899000, ultra_100k_yearly: 1649000,
  topup_400: 1000, topup_1000: 2500, topup_2000: 5000,
} as const;

/** Monthly subscription slots (one per tier). Advanced stays for existing subscribers and the promo path. */
export const MONTHLY_SLOT_PLAN = {
  starter_monthly: 'starter', pro_monthly: 'pro', advanced_monthly: 'advanced',
  ultra_4k_monthly: 'ultra_4k', ultra_10k_monthly: 'ultra_10k', ultra_20k_monthly: 'ultra_20k',
  ultra_50k_monthly: 'ultra_50k', ultra_100k_monthly: 'ultra_100k',
} as const satisfies Record<string, PlanTier>;
 
export const YEARLY_SLOT_PLAN = {
  starter_yearly: 'starter', pro_yearly: 'pro', ultra_4k_yearly: 'ultra_4k', ultra_10k_yearly: 'ultra_10k',
  ultra_20k_yearly: 'ultra_20k', ultra_50k_yearly: 'ultra_50k', ultra_100k_yearly: 'ultra_100k',
} as const satisfies Record<string, PlanTier>;
export const TOPUP_SLOTS = ['topup_400', 'topup_1000', 'topup_2000'] as const;
 
export const TOP_UP_SLOTS = {
  topup_400: { credits: 400, netCents: BILLING_NET_CENTS.topup_400 },
  topup_1000: { credits: 1000, netCents: BILLING_NET_CENTS.topup_1000 },
  topup_2000: { credits: 2000, netCents: BILLING_NET_CENTS.topup_2000 },
} as const satisfies Record<TopupSlot, { credits: number; netCents: number }>;
export type TopUpPack = (typeof TOP_UP_SLOTS)[TopupSlot]['credits'];
export type MonthlySlot = keyof typeof MONTHLY_SLOT_PLAN;
export type YearlySlot = keyof typeof YEARLY_SLOT_PLAN;
export type TopupSlot = (typeof TOPUP_SLOTS)[number];
export type SubscriptionSlot = MonthlySlot | YearlySlot;
export type CatalogSlot = SubscriptionSlot | TopupSlot | 'advanced_first_month_promo';
/** Kept for callers that name a monthly tier; every monthly tier is a PlanTier. */
export type MonthlyCatalogPlan = PlanTier;

const SUBSCRIPTION_SKU: Record<SubscriptionSlot, PlanSku> = {
  ...Object.fromEntries(Object.entries(MONTHLY_SLOT_PLAN).map(([slot, tier]) => [slot, { tier, interval: 'month' }])),
  ...Object.fromEntries(Object.entries(YEARLY_SLOT_PLAN).map(([slot, tier]) => [slot, { tier, interval: 'year' }])),
} as Record<SubscriptionSlot, PlanSku>;
const ALL_SLOTS: readonly (SubscriptionSlot | TopupSlot)[] = [
  ...(Object.keys(SUBSCRIPTION_SKU) as SubscriptionSlot[]), ...TOPUP_SLOTS,
];

export function isSubscriptionSlot(slot: string): slot is SubscriptionSlot {
  return Object.hasOwn(SUBSCRIPTION_SKU, slot);
}

export function skuSlot(sku: PlanSku): SubscriptionSlot {
  const slot = `${sku.tier}_${sku.interval === 'month' ? 'monthly' : 'yearly'}`;
  if (!isSubscriptionSlot(slot)) throw new Error('product_unmapped');
  return slot;
}

export function netCentsForSku(sku: PlanSku): (typeof BILLING_NET_CENTS)[keyof typeof BILLING_NET_CENTS] {
  if (sku.interval === 'month') return BILLING_NET_CENTS[sku.tier];
  const yearly = `${sku.tier}_yearly`;
  if (!Object.hasOwn(BILLING_NET_CENTS, yearly)) throw new Error('product_unmapped');
  return BILLING_NET_CENTS[yearly as keyof typeof BILLING_NET_CENTS];
}

export function monthlySlotForPlan(plan: PlanTier): MonthlySlot {
  const slot = (Object.keys(MONTHLY_SLOT_PLAN) as MonthlySlot[]).find((key) => MONTHLY_SLOT_PLAN[key] === plan);
  if (!slot) throw new Error('product_unmapped');
  return slot;
}

export type BillingCatalogRow = {
  slot: CatalogSlot; generation: number; product_id: string; price_id: string | null;
  discount_id: string | null; currency: 'usd'; net_amount_cents: number;
};
export const BILLING_CATALOG_COLUMNS = 'slot,generation,product_id,price_id,discount_id,currency,net_amount_cents';

export function newestCatalogSlot(rows: readonly BillingCatalogRow[], slot: CatalogSlot): BillingCatalogRow | null {
  let newest: BillingCatalogRow | null = null;
  for (const row of rows) if (row.slot === slot && (!newest || row.generation > newest.generation)) newest = row;
  return newest;
}

/** Retired generations still classify existing subscriptions and paid receipts. Promo and top-ups are not subscriptions. */
export function classifyCatalogProduct(rows: readonly BillingCatalogRow[], productId: string): PlanSku | null {
  for (const row of rows) {
    if (row.product_id === productId && isSubscriptionSlot(row.slot)) return SUBSCRIPTION_SKU[row.slot];
  }
  return null;
}

export async function readBillingCatalog(admin: SupabaseClient): Promise<BillingCatalogRow[]> {
  const { data, error } = await admin.from('billing_product_catalog').select(BILLING_CATALOG_COLUMNS);
  if (error) throw error;
  return data ?? [];
}

/** Exactly one live fixed recurring price of the SKU's interval; the price must equal the SKU's net. */
export function proveProduct(product: Product, productId: string, sku: PlanSku): string | null {
  const interval = sku.interval === 'month' ? 'month' : 'year';
  if (product.id !== productId || product.isArchived || !product.isRecurring ||
      product.recurringInterval !== interval || product.recurringIntervalCount !== 1) return null;
  const active = product.prices.filter((price) => !price.isArchived);
  if (active.length !== 1) return null;
  const price = active[0];
  if (price.amountType !== 'fixed' || price.productId !== productId || price.priceCurrency !== 'usd' ||
      price.priceAmount !== netCentsForSku(sku) || !price.id ||
      ('recurringInterval' in price && price.recurringInterval !== interval)) return null;
  return price.id;
}

/** A one-time top-up pack: exactly one live fixed non-recurring price equal to the slot's net. */
export function proveOneTimeProduct(product: Product, productId: string, slot: TopupSlot): string | null {
  if (product.id !== productId || product.isArchived || product.isRecurring) return null;
  const active = product.prices.filter((price) => !price.isArchived);
  if (active.length !== 1) return null;
  const price = active[0];
  if (price.amountType !== 'fixed' || price.productId !== productId || price.priceCurrency !== 'usd' ||
      price.priceAmount !== BILLING_NET_CENTS[slot] || !price.id) return null;
  return price.id;
}

 
export function proveIntroDiscount(discount: Discount, discountId: string, productId: string, now = Date.now()): boolean {
  if (discount.id !== discountId || discount.type !== 'percentage' || !('basisPoints' in discount) ||
      discount.basisPoints !== 5000 || discount.duration !== 'once' || !('products' in discount)) return false;
  const monthly = new Set(monthlyProductIds());
  return (!discount.startsAt || discount.startsAt.getTime() <= now) &&
    (!discount.endsAt || discount.endsAt.getTime() > now) &&
    discount.products.some((product) => product.id === productId) &&
    discount.products.every((product) => monthly.has(product.id));
}

function slotNetCents(slot: CatalogSlot): number {
  if (slot === 'advanced_first_month_promo') return BILLING_NET_CENTS.advancedPromo;
  if (isSubscriptionSlot(slot)) return netCentsForSku(SUBSCRIPTION_SKU[slot]);
  return BILLING_NET_CENTS[slot];
}

// One independent bounded failure episode per slot/environment; no request data is an input.
const slotState = new Map<CatalogSlot, { identity: string; verified: boolean; failures: number; retryAt: number }>();
let ensuring: Promise<void> | null = null;

/** Filled slots are DB-first: a stored generation of the env product needs no provider call. A different env product is proved, then registered as the next generation.
 * Never throw into refund, revocation or legacy paths; ordinary callers still fail closed on read. */
export async function ensureBillingCatalog(): Promise<void> {
  if (ensuring) return ensuring;
  ensuring = ensureSlots().catch(() => {
    logWarn('billing-sync', 'catalog_unavailable', { error: 'provider_or_mapping_unavailable' });
  }).finally(() => { ensuring = null; });
  return ensuring;
}

async function ensureSlots(): Promise<void> {
  // Process-local memo is valid only for the exact server configuration proved/read back.
  // Consumers still read newest DB generations, so a stale process cannot charge retired ids.
  const identityOf = (slot: SubscriptionSlot | TopupSlot) => {
    const productId = productIdForSlot(slot);
    return { productId, identity: `${process.env.NEXT_PUBLIC_POLAR_SERVER ?? 'sandbox'}:${productId}` };
  };
  if (ALL_SLOTS.every((slot) => {
    const { productId, identity } = identityOf(slot);
    return !productId || (slotState.get(slot)?.verified && slotState.get(slot)?.identity === identity);
  })) return;
  const admin = createAdminSupabase();
  let rows = await readBillingCatalog(admin);
  for (const slot of ALL_SLOTS) {
    const { productId, identity } = identityOf(slot);
    if (!productId) continue;
    const state = slotState.get(slot);
    const net = slotNetCents(slot);
    const stored = newestCatalogSlot(rows, slot);
     
    if (stored?.product_id === productId) {
      if (stored.discount_id === null && stored.net_amount_cents === net) {
        slotState.set(slot, { identity, verified: true, failures: 0, retryAt: 0 });
      } else {
        logWarn('billing-sync', 'catalog_conflict', { slot });
      }
      continue;
    }
    if (state?.identity === identity && Date.now() < state.retryAt) continue;
    try {
      const product = await getPolar().products.get({ id: productId });
      const priceId = isSubscriptionSlot(slot)
        ? proveProduct(product, productId, SUBSCRIPTION_SKU[slot])
        : proveOneTimeProduct(product, productId, slot);
      if (!priceId) throw new Error('catalog_proof_refused');
      const { data, error } = await admin.rpc('billing_register_catalog_slot', {
        p_slot: slot, p_product_id: productId, p_price_id: priceId, p_discount_id: null,
      });
      if (error) throw error;
      const registered = newestCatalogSlot(data ?? [], slot);
      if (!registered || registered.product_id !== productId || registered.price_id !== priceId ||
          registered.discount_id !== null || registered.currency !== 'usd' || registered.net_amount_cents !== net) {
        throw new Error('catalog_readback_mismatch');
      }
      rows = [...rows, registered];
      slotState.set(slot, { identity, verified: true, failures: 0, retryAt: 0 });
    } catch {
      const failures = state?.identity === identity ? state.failures + 1 : 1;
      slotState.set(slot, { identity, verified: false, failures, retryAt: Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(failures - 1, 6)) });
      if (stored) logError('billing', 'catalog_env_unproven', 'provider_or_mapping_unavailable', { slot });
      else logWarn('billing-sync', 'catalog_registration_pending', { slot, error: 'provider_or_mapping_unavailable' });
    }
  }
}
