


import 'server-only';
import { HTTPClient, Polar } from '@polar-sh/sdk';
import type { Order as PolarOrder } from '@polar-sh/sdk/models/components/order.js';
import type { Subscription as PolarSubscription } from '@polar-sh/sdk/models/components/subscription.js';
import type { Customer as PolarCustomer } from '@polar-sh/sdk/models/components/customer.js';
import type { Checkout as PolarCheckout } from '@polar-sh/sdk/models/components/checkout.js';
import type { Refund as PolarRefund } from '@polar-sh/sdk/models/components/refund.js';
import type { Discount } from '@polar-sh/sdk/models/components/discount.js';
import { classifyCatalogProduct, type BillingCatalogRow, type SubscriptionSlot, type TopupSlot } from '@/lib/billing-catalog';
import type { PaidTier } from '@/lib/ai-credits/contracts';
type CatalogProductSlot = SubscriptionSlot | TopupSlot;

// ─── Tier / product mapping (PURE) ────────────────────────────────────────────

/** Legacy billing_account projection is cosmetic; the Core owns the three actual tiers. */

export const TIER_LIMITS: Record<'pro', { maxWorkspaces: number; maxSeats: number }> = {
  pro: { maxWorkspaces: 1, maxSeats: 1 },
};

/** New monthly SKUs project onto the retained Pro row; legacy products keep their stored projection. */
export function tierForProduct(productId: string, rows: readonly BillingCatalogRow[]): { tier: 'pro' } | null {
  return classifyCatalogProduct(rows, productId) ? { tier: 'pro' } : null;
}

// ─── SDK client (lazy singleton) ──────────────────────────────────────────────

let cachedPolar: Polar | null = null;

/** Pinned Polar API version. Without the header Polar serves its moving default, so a new default would change billing payloads silently. */
const POLAR_API_VERSION = '2026-10';

/**
 * Lazy Polar client singleton.
 * server defaults to 'sandbox' when NEXT_PUBLIC_POLAR_SERVER is unset/blank.
 * Every request carries the Polar-Version header through a beforeRequest hook (SDK 0.48.1 has no version option).
 */
export function getPolar(): Polar {
  if (!cachedPolar) {
    const httpClient = new HTTPClient().addHook('beforeRequest', (req) => {
      req.headers.set('Polar-Version', POLAR_API_VERSION);
    });
    cachedPolar = new Polar({
      accessToken: process.env.POLAR_ACCESS_TOKEN,
      server: (process.env.NEXT_PUBLIC_POLAR_SERVER?.trim() || 'sandbox') as
        | 'sandbox'
        | 'production',
      httpClient,
    });
  }
  return cachedPolar;
}

// ─── Customer portal ──────────────────────────────────────────────────────────

/**
 * Create a customer session and return the hosted customer-portal URL.
 *
 * @param customerId Polar customer id (from billing_account.polar_customer_id)
 */
export async function getCustomerPortalUrl(customerId: string): Promise<string> {
  const session = await getPolar().customerSessions.create({ customerId });
  return session.customerPortalUrl;
}

/** Paid plan tiers: `advanced` is a legacy row kept for existing subscribers and the first-month promo path. */
export type PlanTier = PaidTier;
 
export type PlanSku = { tier: PlanTier; interval: 'month' | 'year' };
/** Name used by UI modules for a checkout/change tier; identical to PlanTier. */
export type MonthlyPlan = PlanTier;
 export type { PolarOrder, PolarSubscription, PolarCheckout, PolarRefund };
 
 export type OwnedOrderFilter = { subscriptionId?: string; checkoutId?: string; customerId?: string };
 export type MonthlyCheckoutInput = {
   ownerId: string;
   productId: string;
   successUrl: string;
   returnUrl?: string;
  /** Expected net in cents: the list price for an ordinary checkout, expectedNetCents(list, discount) otherwise. */
  netCents: number;
   discountId?: string;
   attemptId?: string;
 };
 
/** Server env names of the catalog product ids. Env alone never authorizes a charge: the catalog proof does. */
const PRODUCT_ENV = {
  starter_monthly: 'POLAR_PRODUCT_ID_STARTER_MONTHLY',
  pro_monthly: 'POLAR_PRODUCT_ID_PRO_MONTHLY',
  advanced_monthly: 'POLAR_PRODUCT_ID_ADVANCED_MONTHLY',
  ultra_4k_monthly: 'POLAR_PRODUCT_ID_ULTRA_4K_MONTHLY',
  ultra_10k_monthly: 'POLAR_PRODUCT_ID_ULTRA_10K_MONTHLY',
  ultra_20k_monthly: 'POLAR_PRODUCT_ID_ULTRA_20K_MONTHLY',
  ultra_50k_monthly: 'POLAR_PRODUCT_ID_ULTRA_50K_MONTHLY',
  ultra_100k_monthly: 'POLAR_PRODUCT_ID_ULTRA_100K_MONTHLY',
  starter_yearly: 'POLAR_PRODUCT_ID_STARTER_YEARLY',
  pro_yearly: 'POLAR_PRODUCT_ID_PRO_YEARLY',
  ultra_4k_yearly: 'POLAR_PRODUCT_ID_ULTRA_4K_YEARLY',
  ultra_10k_yearly: 'POLAR_PRODUCT_ID_ULTRA_10K_YEARLY',
  ultra_20k_yearly: 'POLAR_PRODUCT_ID_ULTRA_20K_YEARLY',
  ultra_50k_yearly: 'POLAR_PRODUCT_ID_ULTRA_50K_YEARLY',
  ultra_100k_yearly: 'POLAR_PRODUCT_ID_ULTRA_100K_YEARLY',
  topup_400: 'POLAR_PRODUCT_ID_TOPUP_400',
  topup_1000: 'POLAR_PRODUCT_ID_TOPUP_1000',
  topup_2000: 'POLAR_PRODUCT_ID_TOPUP_2000',
} as const satisfies Record<CatalogProductSlot, string>;

/** Server env selects the catalog product id of a slot; a missing id leaves that slot unavailable. */
export function productIdForSlot(slot: CatalogProductSlot): string | null {
  return process.env[PRODUCT_ENV[slot]]?.trim() || null;
}

 
export function introDiscountId(): string | null {
  return process.env.POLAR_DISCOUNT_ID_INTRO_FIRST_MONTH?.trim() || null;
}

/** The monthly SKU product slots (every ladder tier): the set an intro or code may discount. */
const MONTHLY_PRODUCT_SLOTS: readonly CatalogProductSlot[] = [
  'starter_monthly', 'pro_monthly', 'advanced_monthly', 'ultra_4k_monthly', 'ultra_10k_monthly',
  'ultra_20k_monthly', 'ultra_50k_monthly', 'ultra_100k_monthly',
];

/** Configured monthly product ids (an unset slot contributes nothing). */
export function monthlyProductIds(): string[] {
  return MONTHLY_PRODUCT_SLOTS.map((slot) => productIdForSlot(slot)).filter((id): id is string => id !== null);
}

export async function getPolarDiscount(id: string): Promise<Discount> {
  return getPolar().discounts.get({ id });
}

/** Only authenticated server SDK reads enter the financial normalizer. */
export async function getPolarOrder(id: string): Promise<PolarOrder> {
  return getPolar().orders.get({ id });
}

/** Owned subscription read. The mutation paths use the 20 s SDK deadline; the dashboard layout passes its own signal. */
export async function getPolarSubscription(id: string, signal?: AbortSignal): Promise<PolarSubscription> {
  return getPolar().subscriptions.get({ id }, signal ? { fetchOptions: { signal } } : { timeoutMs: POLAR_CALL_TIMEOUT_MS });
}

/** Terminal provider cancellation, not cancel-at-period-end. Refund authority lives in SQL. */
export async function revokePolarSubscription(id: string): Promise<PolarSubscription> {
  return getPolar().subscriptions.revoke({ id });
}

export async function getPolarCheckout(id: string): Promise<PolarCheckout> {
  return getPolar().checkouts.get({ id });
}

/** Decides whether a Polar customer belongs to the caller (billing-sync `customerBelongsTo`). */
export type CustomerOwnership = (customer: PolarCustomerRef) => Promise<boolean>;

export interface PolarCustomerRef {
  id: string;
  externalId?: string | null | undefined;
}

/** A complete SDK iterator plus stable unique item count is required for absence proof. */
export async function listOwnedOrders(
  ownerId: string,
  filter: OwnedOrderFilter,
  ownsCustomer: CustomerOwnership,
): Promise<PolarOrder[]> {
  const pages = await getPolar().orders.list({
    ...(filter.customerId ? { customerId: filter.customerId } : { externalCustomerId: ownerId }),
    ...filter, limit: 100,
  });
  const orders: PolarOrder[] = [];
  const ids = new Set<string>();
  let total: number | null = null;
  for await (const page of pages) {
    if (total !== null && total !== page.result.pagination.totalCount) {
      throw new Error('provider_pagination_changed');
    }
    total = page.result.pagination.totalCount;
    for (const order of page.result.items) {
      if (ids.has(order.id) || order.customer.id !== order.customerId ||
          (filter.customerId && order.customerId !== filter.customerId) ||
          (filter.subscriptionId && order.subscriptionId !== filter.subscriptionId) ||
          (filter.checkoutId && order.checkoutId !== filter.checkoutId) ||
          !(await ownsCustomer(order.customer))) {
        throw new Error('provider_identity_or_pagination_mismatch');
      }
      ids.add(order.id);
      orders.push(order);
    }
  }
  if (total === null || orders.length !== total) throw new Error('provider_pagination_incomplete');
  return orders;
}

/** Complete customer-scoped subscription list for the portal's foreign-fact check. */
export async function listCustomerSubscriptions(customerId: string): Promise<PolarSubscription[]> {
  const pages = await getPolar().subscriptions.list({ customerId, limit: 100 });
  const subscriptions: PolarSubscription[] = [];
  const ids = new Set<string>();
  let total: number | null = null;
  for await (const page of pages) {
    if (total !== null && total !== page.result.pagination.totalCount) throw new Error('provider_pagination_changed');
    total = page.result.pagination.totalCount;
    for (const subscription of page.result.items) {
      if (ids.has(subscription.id) || subscription.customerId !== customerId) {
        throw new Error('provider_identity_or_pagination_mismatch');
      }
      ids.add(subscription.id);
      subscriptions.push(subscription);
    }
  }
  if (total === null || subscriptions.length !== total) throw new Error('provider_pagination_incomplete');
  return subscriptions;
}

/** Exact-email customer matches (case handled by the caller). Complete pagination is required. */
export async function listPolarCustomersByEmail(email: string): Promise<PolarCustomer[]> {
  const pages = await getPolar().customers.list({ email, limit: 100 });
  const customers: PolarCustomer[] = [];
  const ids = new Set<string>();
  let total: number | null = null;
  for await (const page of pages) {
    if (total !== null && total !== page.result.pagination.totalCount) throw new Error('provider_pagination_changed');
    total = page.result.pagination.totalCount;
    for (const customer of page.result.items) {
      if (ids.has(customer.id)) throw new Error('provider_identity_or_pagination_mismatch');
      ids.add(customer.id);
      customers.push(customer);
    }
  }
  if (total === null || customers.length !== total) throw new Error('provider_pagination_incomplete');
  return customers;
}

/** Authenticated SDK read of one Polar customer (identity source for every bind and guard). */
export async function getPolarCustomer(id: string): Promise<PolarCustomer> {
  return getPolar().customers.get({ id });
}

 
export async function setPolarCustomerExternalId(id: string, externalId: string): Promise<PolarCustomer> {
  return getPolar().customers.update({ id, customerUpdate: { externalId } }, { timeoutMs: POLAR_CALL_TIMEOUT_MS });
}

 
export async function archivePolarCustomerEmail(id: string, email: string): Promise<PolarCustomer> {
  return getPolar().customers.update({ id, customerUpdate: { email } }, { timeoutMs: POLAR_CALL_TIMEOUT_MS });
}

/** Refunds has list/create, not get, in SDK 0.48.1. Retain every status, including pending. */
export async function listOrderRefunds(orderId: string): Promise<PolarRefund[]> {
  const pages = await getPolar().refunds.list({ orderId, limit: 100 });
  const refunds: PolarRefund[] = [];
  const ids = new Set<string>();
  let total: number | null = null;
  for await (const page of pages) {
    if (total !== null && total !== page.result.pagination.totalCount) throw new Error('provider_pagination_changed');
    total = page.result.pagination.totalCount;
    for (const refund of page.result.items) {
      if (ids.has(refund.id) || refund.orderId !== orderId) throw new Error('provider_identity_or_pagination_mismatch');
      ids.add(refund.id);
      refunds.push(refund);
    }
  }
  if (total === null || refunds.length !== total) throw new Error('provider_pagination_incomplete');
  return refunds;
}

/** There is no metadata query for checkouts in SDK 0.48.1. Inspect all owned pages. */
export async function findOwnedPromoCheckout(
  ownerId: string,
  productId: string,
  attemptId: string,
): Promise<PolarCheckout | null> {
  const pages = await getPolar().checkouts.list({ externalCustomerId: ownerId, productId, limit: 100 });
  const ids = new Set<string>();
  let total: number | null = null;
  let matched: PolarCheckout | null = null;
  let ambiguous = false;
  for await (const page of pages) {
    if (total !== null && total !== page.result.pagination.totalCount) {
      throw new Error('provider_pagination_changed');
    }
    total = page.result.pagination.totalCount;
    for (const checkout of page.result.items) {
      if (ids.has(checkout.id) || checkout.externalCustomerId !== ownerId || checkout.productId !== productId) {
        throw new Error('provider_identity_or_pagination_mismatch');
      }
      ids.add(checkout.id);
      if (checkout.metadata.billingAttemptId === attemptId) {
        if (matched) ambiguous = true;
        matched = checkout;
      }
    }
  }
  if (total === null || ids.size !== total) throw new Error('provider_pagination_incomplete');
  return ambiguous ? null : matched;
}

export async function createCheckoutUrl(args: MonthlyCheckoutInput): Promise<PolarCheckout> {
  const checkout = await getPolar().checkouts.create({
    products: [args.productId],
    successUrl: args.successUrl,
    ...(args.returnUrl ? { returnUrl: args.returnUrl } : {}),
    externalCustomerId: args.ownerId,
    metadata: {
      userId: args.ownerId,
      ...(args.attemptId ? { billingAttemptId: args.attemptId } : {}),
    },
    ...(args.discountId ? { discountId: args.discountId } : {}),
    allowTrial: false,
    allowDiscountCodes: false,
  });
  if (!checkout.url || checkout.externalCustomerId !== args.ownerId || checkout.metadata.userId !== args.ownerId ||
      checkout.productId !== args.productId || checkout.discountId !== (args.discountId ?? null) ||
      checkout.currency !== 'usd' || checkout.netAmount !== args.netCents ||
      checkout.allowTrial !== false || checkout.allowDiscountCodes !== false ||
      (args.attemptId && checkout.metadata.billingAttemptId !== args.attemptId)) {
    // Never create a second session after an ambiguous/rejected/ignored promo.
    throw new Error('checkout_confirmation_mismatch');
  }
  return checkout;
}

/** One set-to-target call: product = target with proration invoice (upgrade) or next_period (downgrade). */
export async function updateMonthlySubscription(
  subscriptionId: string,
  productId: string,
  behavior: 'invoice' | 'next_period',
): Promise<PolarSubscription> {
  return getPolar().subscriptions.update({
    id: subscriptionId,
    subscriptionUpdate: { productId, prorationBehavior: behavior },
  }, { timeoutMs: POLAR_CALL_TIMEOUT_MS });
}

/** Keep: clear the pending update (Polar pending_update = null). Same 20 s deadline. */
export async function clearPendingPolarUpdate(subscriptionId: string): Promise<PolarSubscription> {
  return getPolar().subscriptions.update({
    id: subscriptionId,
    subscriptionUpdate: { pendingUpdate: null },
  }, { timeoutMs: POLAR_CALL_TIMEOUT_MS });
}

 
export const POLAR_CALL_TIMEOUT_MS = 20_000;
