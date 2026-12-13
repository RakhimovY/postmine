 
import type { NextRequest } from 'next/server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { readBillingRow } from '@/lib/billing';
import { hasEffectivePaidAccess } from '@/lib/ai-credits/access';
import { PAID_TIERS, type PaidTier } from '@/lib/ai-credits/contracts';
import { PlanRefusal, readDashboardSubscription, startCheckout } from '@/lib/billing-sync';
import { isLiveSubscription } from '@/lib/billing-live-pending';
import { createAdminSupabase } from '@/lib/services/supabase';
import { trackServer } from '@/lib/analytics-server';
import { logError } from '@/lib/log';
import { RATE_LIMITS, rateLimit, rateLimitIdentifier, tooManyRequestsResponse } from '@/lib/rate-limit';

const PROMO_CODE_MAX_LENGTH = 64;
const ALLOWED_BODY_KEYS: Record<string, true> = { plan: true, promoCode: true, interval: true };

type CheckoutBody = { plan: PaidTier; promoCode?: string; interval: 'month' | 'year' };

/** Closed shape: `{plan}`, `{plan, promoCode}`, with an optional `interval`. Any other key or value is unknown_plan. */
function parseCheckoutBody(body: unknown): CheckoutBody | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!('plan' in body) || Object.keys(body).some((key) => !Object.hasOwn(ALLOWED_BODY_KEYS, key))) return null;
  const { plan, promoCode, interval = 'month' } = body as Record<string, unknown>;
  if (typeof plan !== 'string' || !PAID_TIERS.includes(plan as PaidTier)) return null;
  if (interval !== 'month' && interval !== 'year') return null;
  if (promoCode !== undefined) {
    if (typeof promoCode !== 'string') return null;
    const trimmed = promoCode.trim();
    if (trimmed.length === 0 || trimmed.length > PROMO_CODE_MAX_LENGTH) return null;
    return { plan: plan as PaidTier, promoCode: trimmed, interval };
  }
  return { plan: plan as PaidTier, interval };
}

export async function POST(request: NextRequest): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const { user } = auth;
  const requestUrl = new URL(request.url);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'unknown_plan' }, { status: 400 });
  }
  const parsed = parseCheckoutBody(body);
  if (!parsed || requestUrl.search) {
    return Response.json({ error: 'unknown_plan' }, { status: 400 });
  }
  if (parsed.plan === 'advanced') return Response.json({ error: 'plan_unavailable' }, { status: 400 });
  const origin = process.env.NEXT_PUBLIC_ORIGIN?.trim() || requestUrl.origin;
  const dashboardUrl = `${origin}/en/dashboard`;
   
  // Status prevents duplicate purchase during evidence-production lag, never grants access.
  try {
    const row = await readBillingRow(user.id);
    if (row && (row.status === 'active' || row.status === 'trialing' ||
        (row.status === 'canceled' && row.current_period_end !== null &&
          Date.parse(row.current_period_end) > Date.now()) || hasEffectivePaidAccess(row.effectiveEntitlement))) {
      // The local projection only decides which answer is owed; a live past_due subscription is refused as such.
      // A failed or unknown live read keeps today's answer: only a live past_due changes it.
      const live = await readDashboardSubscription(createAdminSupabase(), user.id).catch(() => null);
      if (live?.state === 'known' && live.subscription?.status === 'past_due') {
        return Response.json({ error: 'subscription_past_due' }, { status: 409 });
      }
       
      const ended = live?.state === 'known' && live.subscription !== null && !isLiveSubscription(live.subscription);
      if (!ended || hasEffectivePaidAccess(row.effectiveEntitlement)) {
        return Response.json({ disposition: 'already_subscribed', url: dashboardUrl }, { status: 409 });
      }
    }
  } catch (error) {
    logError('billing-checkout', 'billing_read_failed', error);
    return Response.json({ error: 'billing_unavailable', url: dashboardUrl }, { status: 503 });
  }
  if (parsed.promoCode !== undefined) {
    try {
      const limit = await rateLimit(RATE_LIMITS.promoCodeLookup, rateLimitIdentifier(request, user.id));
      if (!limit.success) return tooManyRequestsResponse(limit);
    } catch {
      return Response.json({ error: 'promo_code_unavailable' }, { status: 503 });
    }
  }
  try {
    const checkout = await startCheckout(
      createAdminSupabase(), user.id, parsed.plan, parsed.interval, `${dashboardUrl}?success=1`, parsed.promoCode,
    );
    if (checkout.disposition === 'reconciliation_pending') {
      return Response.json(checkout, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    }
    void trackServer('checkout_started', {
      userId: user.id,
      props: { product: parsed.plan, interval: parsed.interval === 'year' ? 'y' : 'm' },
    });
    return Response.json(checkout, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof PlanRefusal) {
      return Response.json({ error: error.code }, { status: error.status });
    }
     
    const message = error instanceof Error ? error.message : '';
    if (message === 'billing_customer_conflict') {
      return Response.json({ error: 'billing_customer_conflict' }, { status: 409 });
    }
    if (message === 'promo_code_invalid') return Response.json({ error: 'promo_code_invalid' }, { status: 422 });
    if (message === 'promo_code_unavailable') return Response.json({ error: 'promo_code_unavailable' }, { status: 503 });
    if (message === 'checkout_in_progress') return Response.json({ error: 'checkout_in_progress' }, { status: 409 });
    logError('billing-checkout', 'checkout_pending', 'provider_or_mapping_unavailable', { userId: user.id });
    return Response.json({
      error: message === 'product_not_configured' || message === 'product_unmapped'
        ? 'product_not_configured' : 'checkout_reconciliation_pending',
    }, { status: 503 });
  }
}
