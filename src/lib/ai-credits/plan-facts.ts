import type { PaidTier, Tier } from './contracts';
import { AI_ACTION_PRICES } from './quote';
import { MISSION_IDS } from '@/lib/onboarding/missions-wire';

/** Each eligible first-step mission grants this many AI credits, once. The DB grant for a mission is 50000000 units (1 credit = 1000000 units; supabase/migrations/20261005181000_billing_mission_producers.sql, `source.grant_units is distinct from 50000000`). */
export const FIRST_STEP_MISSION_CREDITS = 50;
 
export const FIRST_STEP_MISSION_COUNT = MISSION_IDS.length;
export const FIRST_STEP_MISSION_BONUS = FIRST_STEP_MISSION_COUNT * FIRST_STEP_MISSION_CREDITS;

export interface AiCreditPlanFacts {
  credits: number;
  publishing: number;
  apiReply: number;
  approximateDrafts: number;
  approximatePosts: number | null;
  projects: 1;
  creditCadence: 'once' | 'monthly';
}



export const BILLING_MONTHLY_ALLOWANCE = {
  starter: { ai: 900, publishing: 250, apiReply: 250 },
  pro: { ai: 1800, publishing: 500, apiReply: 500 },
  advanced: { ai: 2000, publishing: 800, apiReply: 800 },
  ultra_4k: { ai: 4000, publishing: 1000, apiReply: 1000 },
  ultra_10k: { ai: 10000, publishing: 1000, apiReply: 1000 },
  ultra_20k: { ai: 20000, publishing: 1000, apiReply: 1000 },
  ultra_50k: { ai: 50000, publishing: 1000, apiReply: 1000 },
  ultra_100k: { ai: 100000, publishing: 1000, apiReply: 1000 },
} as const satisfies Record<PaidTier, { ai: number; publishing: number; apiReply: number }>;

function paidPlanFacts(tier: PaidTier): AiCreditPlanFacts {
  const allowance = BILLING_MONTHLY_ALLOWANCE[tier];
  return {
    credits: allowance.ai,
    publishing: allowance.publishing,
    apiReply: allowance.apiReply,
    approximateDrafts: Math.floor(allowance.ai / AI_ACTION_PRICES.postGenerate),
    approximatePosts: Math.floor(allowance.ai / AI_ACTION_PRICES.postGenerate),
    projects: 1,
    creditCadence: 'monthly',
  };
}

/** Package facts only. These are never a live balance, availability fallback, or grant issuer. */
export const AI_CREDIT_PLAN_FACTS = {
  free: {
    credits: 50,
    publishing: 60,
    apiReply: 60,
    approximateDrafts: Math.floor(50 / AI_ACTION_PRICES.postGenerate),
    approximatePosts: Math.floor(50 / AI_ACTION_PRICES.postGenerate),
    projects: 1,
    creditCadence: 'once',
  },
  starter: paidPlanFacts('starter'),
  pro: paidPlanFacts('pro'),
  advanced: paidPlanFacts('advanced'),
  ultra_4k: paidPlanFacts('ultra_4k'),
  ultra_10k: paidPlanFacts('ultra_10k'),
  ultra_20k: paidPlanFacts('ultra_20k'),
  ultra_50k: paidPlanFacts('ultra_50k'),
  ultra_100k: paidPlanFacts('ultra_100k'),
} as const satisfies Record<Tier, AiCreditPlanFacts>;
