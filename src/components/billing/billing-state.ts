/**
 * billing-state.ts - pure billing-view derivation (spec § 4 / § 5).
 *
 * deriveBillingView() turns a billing_account snapshot into the small set of
 * flags the Billing page + shell pills + read-only banners render off. No IO,
 * no React - unit-tested in __tests__/billing-state.test.ts across every state.
 *
 * Subscription status describes management UI, not paid access authority.
 * Access comes from the canonical verified entitlement window.
 */

import type { EffectiveEntitlement } from '@/lib/ai-credits/contracts';
import { hasEffectivePaidAccess } from '@/lib/ai-credits/access';
import type { AiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import type { BillingPaymentHistoryEntry } from '@/app/api/polar/history/route';
import { LOW_CREDIT_THRESHOLD, PLAN_RANK, catalogPlan, isCatalogPlanId, type CatalogPlanId, type Interval } from './catalog';
// ─── Input shape (subset of billing_account we read) ──────────────────────────

 
export type LivePending = { plan: CatalogPlanId; interval: Interval; effectiveAt: string } | null;
 
export type LiveRead =
  | { state: 'unknown' }
  | { state: 'known'; current: BillingPlanChoice | null; pending: LivePending };

export interface BillingSnapshot {
  /** none | trialing | solo | agency | agency_plus */
  plan: string;
  /** none | trialing | active | past_due | canceled | revoked */
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  effectiveEntitlement: EffectiveEntitlement;
  live?: LiveRead;
   
  introEligible?: boolean;
   
  freeUntil?: string | null;
}

/**
 * Billing portal is a redirecting API route, not a Next page. Consumers must use a plain anchor
 * so one user navigation creates exactly one hosted Polar session.
 */
export const PORTAL_HREF = '/api/portal';

// ─── Derived view ─────────────────────────────────────────────────────────────

export type BillingViewState =
  | 'none' // never subscribed → show plan picker
  | 'trialing' // in trial → countdown + manage
  | 'active' // paying (incl. voluntary cancel still inside the period) → renewal + manage
  | 'past_due' // payment failed → dunning banner, read-only
  | 'resubscribe'; // canceled-expired / revoked → resubscribe (plan picker)

export interface BillingView {
  state: BillingViewState;
  /** whole days until current_period_end (only set for trialing/active). null otherwise. */
  daysLeft: number | null;
  /** ISO date the period ends (renewal for active, trial end for trialing). */
  periodEnd: string | null;
  /** true when the user voluntarily cancelled but access still runs to period end. */
  cancelAtPeriodEnd: boolean;
  /** Show the 3-tier plan picker (none + resubscribe). */
  showPicker: boolean;
  /** Show the past_due dunning banner. */
  showDunning: boolean;
  /** Show the resubscribe banner. */
  showResubscribe: boolean;
  /** Manage button enabled (a Polar customer exists). */
  manageEnabled: boolean;
  /** Effective access right now (drives read-only banners app-wide). */
  hasAccess: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Whole days from `now` until an ISO instant; floored at 0. */
export function daysUntil(iso: string | null, now: Date = new Date()): number | null {
  if (!iso) return null;
  const end = new Date(iso).getTime();
  if (Number.isNaN(end)) return null;
  const diff = Math.ceil((end - now.getTime()) / (1000 * 60 * 60 * 24));
  return Math.max(0, diff);
}

/** Legacy `plan` is cosmetic; labels and badges share the effective paid window and tier. */
export function displayedBillingTier(billing: BillingSnapshot | null, now: Date = new Date()): EffectiveEntitlement['tier'] {
  return billing && hasEffectivePaidAccess(billing.effectiveEntitlement, now)
    ? billing.effectiveEntitlement.tier : 'free';
}

// ─── Main derivation ──────────────────────────────────────────────────────────

/**
 * Derive the Billing view from a billing_account snapshot.
 *
 * State map (§ 4 / § 5):
 *   - status 'none' (or missing)                         → 'none'        (picker)
 *   - status 'trialing'                                  → 'trialing'    (countdown + manage)
 *   - status 'active'                                    → 'active'      (renewal + manage)
 *   - status 'canceled' AND period still in the future   → 'active'      (manage existing subscription)
 *   - status 'past_due'                                  → 'past_due'    (dunning)
 *   - status 'canceled' AND period expired               → 'resubscribe' (picker)
 *   - status 'revoked'                                   → 'resubscribe' (picker)
 *
 * `manageEnabled` requires a Polar customer to exist (passed separately because
 * polar_customer_id is owner-private and the page already loads it).
 */
export function deriveBillingView(
  b: BillingSnapshot | null,
  opts: { hasCustomer: boolean; now?: Date } = { hasCustomer: false },
): BillingView {
  const now = opts.now ?? new Date();
  const hasCustomer = opts.hasCustomer;

  // Missing row behaves exactly like status 'none'.
  const status = b?.status ?? 'none';
  const periodEnd = b?.effectiveEntitlement.endsAt ?? b?.current_period_end ?? null;
  const cancelAtPeriodEnd = b?.cancel_at_period_end ?? false;

  const base = {
    daysLeft: null as number | null,
    periodEnd,
    cancelAtPeriodEnd,
    showPicker: false,
    showDunning: false,
    showResubscribe: false,
    manageEnabled: false,
    hasAccess: false,
  };

  if (b && status !== 'past_due' && hasEffectivePaidAccess(b.effectiveEntitlement, now)) {
    return {
      ...base,
      state: status === 'trialing' ? 'trialing' : 'active',
      daysLeft: daysUntil(periodEnd, now),
      manageEnabled: hasCustomer,
      hasAccess: true,
    };
  }

  switch (status) {
    case 'trialing':
    case 'active':
      // Existing subscription management remains available while evidence activation is pending.
      return { ...base, state: status, daysLeft: daysUntil(periodEnd, now), manageEnabled: hasCustomer };
    case 'canceled':
      if (periodEnd !== null && new Date(periodEnd).getTime() > now.getTime()) {
        return { ...base, state: 'active', daysLeft: daysUntil(periodEnd, now), manageEnabled: hasCustomer };
      }
      // Period expired → resubscribe.
      return {
        ...base,
        state: 'resubscribe',
        showPicker: true,
        showResubscribe: true,
        manageEnabled: hasCustomer,
        hasAccess: false,
      };

    case 'past_due':
      return {
        ...base,
        state: 'past_due',
        showDunning: true,
        // Manage card via portal is the recovery path; enabled if a customer exists.
        manageEnabled: hasCustomer,
        hasAccess: false,
      };

    case 'revoked':
      return {
        ...base,
        state: 'resubscribe',
        showPicker: true,
        showResubscribe: true,
        manageEnabled: hasCustomer,
        hasAccess: false,
      };

    case 'none':
    default:
      return {
        ...base,
        state: 'none',
        showPicker: true,
        hasAccess: false,
      };
  }
}





// ─── Owner-private history read (GET /api/polar/history) ──────────────────────

/** `null` = unknown: the owner account read failed, the body was unreadable or the request never landed. */
export type CustomerAvailability = boolean | null;

export interface BillingHistoryRead {
  payments: BillingPaymentHistoryEntry[] | 'unavailable';
  customerAvailable: CustomerAvailability;
   
  configuredMonthly: CatalogPlanId[] | null;
}

/**
 * Classify one history response. Each read replaces availability wholesale: a known boolean
 * survives only when THIS response carries it (200, or a 503 after the account read resolved),
 * so a stale `true` can never outlive a later account-read failure.
 */
export function readBillingHistory(ok: boolean, body: unknown): BillingHistoryRead {
  const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : null;
  const customerAvailable = typeof record?.customerAvailable === 'boolean' ? record.customerAvailable : null;
  const payments = ok && Array.isArray(record?.payments)
    ? record.payments as BillingPaymentHistoryEntry[] : 'unavailable';
  const configured = record?.configuredMonthly;
  const configuredMonthly = ok && Array.isArray(configured)
    ? configured.filter((plan): plan is CatalogPlanId => typeof plan === 'string' && isCatalogPlanId(plan)) : null;
  return { payments, customerAvailable, configuredMonthly };
}

export const UNREAD_BILLING_HISTORY: BillingHistoryRead = { payments: 'unavailable', customerAvailable: null, configuredMonthly: null };



export function monthlySlotConfigured(history: BillingHistoryRead | null, plan: CatalogPlanId): boolean | null {
  if (history === null) return null;
  return history.configuredMonthly === null || history.configuredMonthly.includes(plan);
}

 

/** `free` or a paid plan from the display catalog. */
export type BillingPlanChoice = 'free' | CatalogPlanId | 'legacy_advanced';

/** Everything the Plans page, Account > Billing, the sidebar pill and the Home banner render from. */
export interface BillingDisplay {
  /** Logged-out landing visitor: every plan action is a sign-in link. */
  guest: boolean;
  /** Current plan; null while the owner's facts are not known yet. */
  current: BillingPlanChoice | null;
   
  interval: Interval;
  /** Paid access that will not renew. */
  canceling: boolean;
  pastDue: boolean;
  /** End of the current paid period: the renewal date, or the access end while canceling. */
  periodEnd: string | null;
   
  pendingChange: { plan: CatalogPlanId; interval: Interval; effectiveAt: string } | null;
   
  freeUntil: string | null;
  /** The first-month intro applies to a monthly card. Unknown is never eligible. */
  introEligible: boolean;
  /** AI credits left; null while unknown. */
  credits: number | null;
   
  promoOffer: PromoOffer | null;
}

 
export interface PromoOffer {
  percent: number;
  /** One monthly plan, or every monthly plan. */
  plans: CatalogPlanId[];
}

function currentChoice(tier: string | undefined, view: BillingView): BillingPlanChoice | null {
  if (view.state === 'none' || view.showResubscribe) return 'free';
  if (tier === 'free') return 'free';
  if (tier !== undefined && isCatalogPlanId(tier)) return tier;
  // Legacy Advanced: no catalog card and no selection; production has no Advanced subscribers.
  if (tier === 'advanced') return 'legacy_advanced';
  return null;
}



function liveCurrent(billing: BillingSnapshot | null, tier: string | undefined, view: BillingView): BillingPlanChoice | null {
  const live = billing?.live;
  if (live?.state === 'unknown') return null;
   
  if (live?.state === 'known') return live.current ?? (view.showResubscribe ? 'free' : null);
  // A paid snapshot with no billing row is a known paid owner whose plan facts are missing: unknown, never a fabricated Free (founder rules F2).
  if (billing === null && tier !== 'free') return null;
  return currentChoice(tier, view);
}

/**
 * Real billing view from the existing owner reads (snapshot and billing row). Fields no existing
 * read supplies keep their explicit unknown state: intro never inferred, interval monthly,
 * pending change / free period absent.
 */
export function deriveBillingDisplay(input: {
  billing: BillingSnapshot | null;
  snapshot: AiCreditSnapshot | null;
  guest?: boolean;
  now?: Date;
}): BillingDisplay {
  const base: BillingDisplay = {
    guest: false, current: null, interval: 'monthly', canceling: false, pastDue: false,
    periodEnd: null, pendingChange: null, freeUntil: null, introEligible: false, credits: null, promoOffer: null,
  };
  if (input.guest) return { ...base, guest: true, introEligible: true };
  const { billing, snapshot } = input;
  if (billing === null && snapshot === null) return base;
  const now = input.now ?? new Date();
  const view = deriveBillingView(billing, { hasCustomer: false, now });
  const tier = snapshot?.tier ?? billing?.effectiveEntitlement.tier;
  return {
    ...base,
    current: liveCurrent(billing, tier, view),
    canceling: view.state === 'active' && (view.cancelAtPeriodEnd || billing?.status === 'canceled'),
    pastDue: view.state === 'past_due',
    periodEnd: view.periodEnd,
    introEligible: billing?.introEligible === true,
    freeUntil: billing?.freeUntil ?? null,
    pendingChange: billing?.live?.state === 'known' ? billing.live.pending : null,
    credits: snapshot?.balance.availableCredits ?? null,
  };
}

/** A paid plan (not Free, not unknown). Paid owners never see the promo field or buy Free-only CTAs. */
export function isPaidPlan(display: Pick<BillingDisplay, 'current'>): boolean {
  return display.current !== null && display.current !== 'free';
}

/** Low-credit nudge level: under the threshold, with the period still running. */
export function lowCreditLevel(display: Pick<BillingDisplay, 'credits' | 'periodEnd'>, now: Date = new Date()): 'low' | 'zero' | null {
  if (display.credits === null || display.credits >= LOW_CREDIT_THRESHOLD) return null;
  const daysLeft = daysUntil(display.periodEnd, now);
  if (daysLeft === null || daysLeft <= 0) return null;
  return display.credits <= 0 ? 'zero' : 'low';
}

export interface PlanTarget {
  plan: CatalogPlanId;
  interval: Interval;
}

/** What a plan card's CTA says for the owner's current state (design §4.1). */
export type PlanCta =
  | { kind: 'legacy' }
  | { kind: 'unknown' }
  | { kind: 'current' }
  | { kind: 'buy' }
  | { kind: 'upgrade' }
  | { kind: 'switchAtRenewal'; on: string | null }
  | { kind: 'switchToYearly'; on: string | null }
  | { kind: 'hybrid'; todayUsd: number; on: string | null }
  | { kind: 'pending'; plan: CatalogPlanId; on: string }
  | { kind: 'blocked'; reason: 'resumeFirst' | 'updateCard' | 'availableFrom'; on?: string };

 
export function planCta(display: BillingDisplay, target: PlanTarget, now: Date = new Date()): PlanCta {
  if (display.current === null) return { kind: 'unknown' };
  if (display.current === 'legacy_advanced') return { kind: 'legacy' };
  // A past-due or canceling owner cannot change plan: these states win over a pending change and over the Free buy (round 12g, SPEC §4.1).
  if (display.pastDue) return { kind: 'blocked', reason: 'updateCard' };
  if (display.canceling) return { kind: 'blocked', reason: 'resumeFirst' };
  if (display.current === 'free') return { kind: 'buy' };
  const current = display.current;
  if (display.pendingChange && display.pendingChange.plan === target.plan && display.pendingChange.interval === target.interval) {
    return { kind: 'pending', plan: target.plan, on: display.pendingChange.effectiveAt };
  }
  if (current === target.plan && display.interval === target.interval) return { kind: 'current' };
  if (current === target.plan) {
    return target.interval === 'yearly'
      ? { kind: 'switchToYearly', on: display.periodEnd }
      : { kind: 'switchAtRenewal', on: display.periodEnd };
  }
  // A yearly owner's change to a plan on the monthly interval is taken at renewal, never now (round 12g, SPEC §5.3).
  if (display.interval === 'yearly' && target.interval === 'monthly') return { kind: 'switchAtRenewal', on: display.periodEnd };
  if (PLAN_RANK[target.plan] < PLAN_RANK[current]) return { kind: 'switchAtRenewal', on: display.periodEnd };
  if (display.freeUntil) return { kind: 'blocked', reason: 'availableFrom', on: display.freeUntil };
  if (target.interval === 'yearly' && display.interval === 'monthly') {
    // Today's proration for the rest of the month (D15): the price difference for the days left, out of 30.
    const daysLeft = Math.min(daysUntil(display.periodEnd, now) ?? 0, 30);
    const difference = catalogPlan(target.plan).monthlyUsd - catalogPlan(current).monthlyUsd;
    return { kind: 'hybrid', todayUsd: Math.round(difference * daysLeft * 100 / 30) / 100, on: display.periodEnd };
  }
  return { kind: 'upgrade' };
}
