/** POST plan change `{plan, interval?}` (set-to-target; yearly with interval `year`) or Keep `{keep: true}`. */
import type { NextRequest } from 'next/server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { PAID_TIERS, type PaidTier } from '@/lib/ai-credits/contracts';
import { BillingUnresolved, PlanRefusal, changePlanToTarget, keepPlan } from '@/lib/billing-sync';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logError } from '@/lib/log';

export async function POST(request: NextRequest): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  let body: unknown;
  try { body = await request.json(); } catch {
    return Response.json({ error: 'unknown_plan' }, { status: 400 });
  }
  if (new URL(request.url).search || !body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json({ error: 'unknown_plan' }, { status: 400 });
  }
  const admin = createAdminSupabase();
  try {
    if ('keep' in body) {
      if (Object.keys(body).length !== 1 || body.keep !== true) return Response.json({ error: 'unknown_plan' }, { status: 400 });
      return Response.json(await keepPlan(admin, auth.user.id), { headers: { 'Cache-Control': 'no-store' } });
    }
    const keys = Object.keys(body);
    if (!keys.every((key) => key === 'plan' || key === 'interval') || !('plan' in body) ||
        !PAID_TIERS.includes(body.plan as PaidTier)) {
      return Response.json({ error: 'unknown_plan' }, { status: 400 });
    }
    const interval = 'interval' in body ? body.interval : 'month';
    if (interval !== 'month' && interval !== 'year') return Response.json({ error: 'unknown_plan' }, { status: 400 });
    const result = await changePlanToTarget(admin, auth.user.id, { tier: body.plan as PaidTier, interval });
    if (result.disposition === 'upgraded' || result.disposition === 'already_current' || result.disposition === 'kept') {
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }
    return Response.json(result, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof PlanRefusal) return Response.json({ error: error.code }, { status: error.status });
    if (error instanceof BillingUnresolved) return Response.json({ error: 'subscription_unresolved' }, { status: 409 });
    logError('billing-checkout', 'plan_change_pending', 'provider_or_proof_unavailable', { userId: auth.user.id });
    return Response.json({ error: 'plan_change_unavailable' }, { status: 503 });
  }
}
