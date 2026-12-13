


import 'server-only';
import type { Discount } from '@polar-sh/sdk/models/components/discount.js';
import { getPolar, productIdForSlot, type PlanTier } from '@/lib/services/polar';
import { MONTHLY_SLOT_PLAN, monthlySlotForPlan } from '@/lib/billing-catalog';
import { logWarn } from '@/lib/log';

export type PromoCodeResult =
  | { valid: true; discountId: string; basisPoints: number; percentOff: number; plans: PlanTier[] }
  | { valid: false };

const INVALID: PromoCodeResult = { valid: false };

/** Every Polar discount, read to the end. A changed total or a repeated id means the listing is not a snapshot. */
async function listAllDiscounts(): Promise<Discount[]> {
  const pages = await getPolar().discounts.list({ limit: 100 });
  const ids = new Set<string>();
  const items: Discount[] = [];
  let total: number | null = null;
  for await (const page of pages) {
    if (total !== null && total !== page.result.pagination.totalCount) throw new Error('provider_pagination_changed');
    total = page.result.pagination.totalCount;
    for (const discount of page.result.items) {
      if (ids.has(discount.id)) throw new Error('provider_identity_or_pagination_mismatch');
      ids.add(discount.id);
      items.push(discount);
    }
  }
  if (total === null || ids.size !== total) throw new Error('provider_pagination_incomplete');
  return items;
}

/** The seven purchasable monthly plans (Starter, Pro, Ultra 4k..100k). Legacy Advanced is never in a code's scope. */
const MONTHLY_PLANS: readonly PlanTier[] = Object.values(MONTHLY_SLOT_PLAN).filter((plan) => plan !== 'advanced');

/** The monthly plans a discount may cover: exactly one monthly product, or exactly all monthly products. */
function scopedPlans(productIds: readonly string[]): PlanTier[] | null {
  const planByProduct = new Map<string, PlanTier>();
  for (const plan of MONTHLY_PLANS) {
    const id = productIdForSlot(monthlySlotForPlan(plan));
    if (id) planByProduct.set(id, plan);
  }
  if (new Set(productIds).size !== productIds.length || productIds.length === 0) return null;
  if (!productIds.every((id) => planByProduct.has(id))) return null;
  if (productIds.length === 1) {
    const only = planByProduct.get(productIds[0]);
    return only ? [only] : null;
  }
  if (productIds.length !== planByProduct.size) return null;
  return MONTHLY_PLANS.filter((plan) => productIdForSlot(monthlySlotForPlan(plan)) !== null);
}

/** Pure validity of one matched discount: percentage whole 1..100, once, active window, redemptions left, monthly scope. */
export function validatePromoCodeDiscount(discount: Discount, now: number): PromoCodeResult {
  if (discount.type !== 'percentage' || !('basisPoints' in discount) || !('products' in discount)) return INVALID;
  const basisPoints = discount.basisPoints;
  if (!Number.isInteger(basisPoints) || basisPoints < 100 || basisPoints > 10000 || basisPoints % 100 !== 0) return INVALID;
  if (discount.duration !== 'once') return INVALID;
  if ((discount.startsAt && discount.startsAt.getTime() > now) || (discount.endsAt && discount.endsAt.getTime() <= now)) {
    return INVALID;
  }
  if (discount.maxRedemptions !== null && discount.redemptionsCount >= discount.maxRedemptions) return INVALID;
  const plans = scopedPlans(discount.products.map((product) => product.id));
  if (!plans) return INVALID;
  return { valid: true, discountId: discount.id, basisPoints, percentOff: basisPoints / 100, plans };
}

/** Read-only lookup of a typed code. Throws on provider failure; never writes. */
export async function findPromoCodeDiscount(code: string): Promise<PromoCodeResult> {
  const wanted = code.trim().toLowerCase();
  const matches = (await listAllDiscounts()).filter((discount) => discount.code?.toLowerCase() === wanted);
  if (matches.length > 1) {
    // Logged without the code value: ambiguity is an operator fact, not buyer input.
    logWarn('billing-promo', 'promo_code_ambiguous', { matches: matches.length });
    return INVALID;
  }
  if (matches.length === 0) return INVALID;
  return validatePromoCodeDiscount(matches[0], Date.now());
}
