


export type CatalogPlanId = 'starter' | 'pro' | 'ultra_4k' | 'ultra_10k' | 'ultra_20k' | 'ultra_50k' | 'ultra_100k';
export type Interval = 'monthly' | 'yearly';

export interface CatalogPlan {
  id: CatalogPlanId;
  /** The card family: Starter, Pro, or Ultra (Ultra has five steps). */
  family: 'starter' | 'pro' | 'ultra';
  /** Net USD per month; tax is added by Polar. */
  monthlyUsd: number;
  yearlyUsd: number;
  /** First monthly invoice for an eligible subscriber (50%). Never applies to yearly. */
  introUsd: number;
  aiCredits: number;
  posts: number;
  apiReplies: number;
}

export const CATALOG: readonly CatalogPlan[] = [
  { id: 'starter', family: 'starter', monthlyUsd: 29, yearlyUsd: 290, introUsd: 14.5, aiCredits: 900, posts: 250, apiReplies: 250 },
  { id: 'pro', family: 'pro', monthlyUsd: 49, yearlyUsd: 490, introUsd: 24.5, aiCredits: 1800, posts: 500, apiReplies: 500 },
  { id: 'ultra_4k', family: 'ultra', monthlyUsd: 99, yearlyUsd: 990, introUsd: 49.5, aiCredits: 4000, posts: 1000, apiReplies: 1000 },
  { id: 'ultra_10k', family: 'ultra', monthlyUsd: 219, yearlyUsd: 2190, introUsd: 109.5, aiCredits: 10000, posts: 1000, apiReplies: 1000 },
  { id: 'ultra_20k', family: 'ultra', monthlyUsd: 399, yearlyUsd: 3990, introUsd: 199.5, aiCredits: 20000, posts: 1000, apiReplies: 1000 },
  { id: 'ultra_50k', family: 'ultra', monthlyUsd: 899, yearlyUsd: 8990, introUsd: 449.5, aiCredits: 50000, posts: 1000, apiReplies: 1000 },
  { id: 'ultra_100k', family: 'ultra', monthlyUsd: 1649, yearlyUsd: 16490, introUsd: 824.5, aiCredits: 100000, posts: 1000, apiReplies: 1000 },
];

/** The five Ultra steps, in slider order. */
export const ULTRA_STEPS: readonly CatalogPlanId[] = ['ultra_4k', 'ultra_10k', 'ultra_20k', 'ultra_50k', 'ultra_100k'];
 
export const MONTHLY_PLANS: readonly CatalogPlanId[] = ['starter', 'pro', ...ULTRA_STEPS];
/** Slider labels under the Ultra stops, same order as ULTRA_STEPS. */
export const ULTRA_STEP_LABELS: readonly string[] = ['4k', '10k', '20k', '50k', '100k'];

/** Upgrade order: a higher rank is a higher plan or Ultra step. */
export const PLAN_RANK: Readonly<Record<CatalogPlanId, number>> = {
  starter: 1, pro: 2, ultra_4k: 3, ultra_10k: 4, ultra_20k: 5, ultra_50k: 6, ultra_100k: 7,
};

export const TOP_UP_PACKS: readonly { credits: number; usd: number }[] = [
  { credits: 400, usd: 10 },
  { credits: 1000, usd: 25 },
  { credits: 2000, usd: 50 },
];

/** Credits left below this value show the low-credit nudge (while the period has time left). */
export const LOW_CREDIT_THRESHOLD = 100;

export function catalogPlan(id: CatalogPlanId): CatalogPlan {
  const plan = CATALOG.find((candidate) => candidate.id === id);
  if (!plan) throw new Error(`unknown catalog plan ${id}`);
  return plan;
}

/** True for a catalog plan id (the guest intent and the highlight carry raw URL text). */
export function isCatalogPlanId(value: string): value is CatalogPlanId {
  return CATALOG.some((plan) => plan.id === value);
}

/** Monthly equivalent of a yearly price, to two decimals. */
export function monthlyEquivalent(yearlyUsd: number): number {
  return Math.round((yearlyUsd / 12) * 100) / 100;
}
