 
import type { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { readOwnedProviderSubscription, startTopupCheckout } from '@/lib/billing-sync';
import type { TopUpPack } from '@/lib/billing-catalog';
import type { PolarSubscription } from '@/lib/services/polar';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logError } from '@/lib/log';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNITS_PER_CREDIT = 1_000_000;
const NO_STORE = { 'Cache-Control': 'no-store' };

type TopUpStatus =
  | { state: 'granted'; credits: number }
  | { state: 'refunded' }
  | { state: 'received' }
  | { state: 'pending' };

function isPack(value: unknown): value is TopUpPack {
  return value === 400 || value === 1000 || value === 2000;
}

function refusal(code: string, status: number): Response {
  return Response.json({ error: code }, { status, headers: NO_STORE });
}

/** Owner-verified checkout start. One live Polar read decides eligibility; the route writes nothing to Polar. */
export async function POST(request: NextRequest): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const requestUrl = new URL(request.url);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refusal('unknown_pack', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
      !('pack' in body) || !isPack(body.pack) || requestUrl.search) {
    return refusal('unknown_pack', 400);
  }
  const admin = createAdminSupabase();
  let subscription: PolarSubscription | null;
  try {
    subscription = await readOwnedProviderSubscription(admin, auth.user.id);
  } catch (error) {
    logError('billing-checkout', 'topup_subscription_unresolved', error, { userId: auth.user.id });
    return refusal('subscription_unresolved', 409);
  }
  if (!subscription || subscription.status !== 'active') {
    const pastDue = subscription?.status === 'past_due' || subscription?.status === 'paused';
    return refusal(pastDue ? 'subscription_past_due' : 'topup_requires_paid', 409);
  }
  const origin = process.env.NEXT_PUBLIC_ORIGIN?.trim() || requestUrl.origin;
  const successUrl = `${origin}/en/dashboard?view=plans&topup=success&checkout_id={CHECKOUT_ID}`;
  const returnUrl = `${origin}/en/dashboard?view=plans&topup=cancel`;
  try {
    const checkout = await startTopupCheckout(admin, auth.user.id, body.pack, successUrl, returnUrl);
    return Response.json(checkout, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof Error && error.message === 'billing_customer_conflict') {
      return refusal('billing_customer_conflict', 409);
    }
    logError('billing-checkout', 'topup_checkout_pending', 'provider_or_mapping_unavailable', { userId: auth.user.id });
    const message = error instanceof Error ? error.message : '';
    return refusal(message === 'product_not_configured' || message === 'product_unmapped'
      ? 'product_not_configured' : 'checkout_reconciliation_pending', 503);
  }
}

export async function GET(request: NextRequest): Promise<Response> {
  const auth = await requirePermanentUser();
  if (auth.response) return auth.response;
  const checkoutId = request.nextUrl.searchParams.get('checkout_id');
  if (!checkoutId || !UUID_RE.test(checkoutId)) {
    return refusal('invalid_checkout_id', 400);
  }
  try {
    const status = await readTopUpStatus(createAdminSupabase(), auth.user.id, checkoutId);
    return Response.json(status, { headers: NO_STORE });
  } catch (error) {
    logError('billing-checkout', 'topup_status_failed', error, { userId: auth.user.id });
    return refusal('billing_unavailable', 503);
  }
}

/** A receipt exists only for a verified paid purchase; the grant, then the refund tombstone, decide the rest. */
async function readTopUpStatus(admin: SupabaseClient, ownerId: string, checkoutId: string): Promise<TopUpStatus> {
  const { data: receipt, error: receiptError } = await admin.from('webhook_events')
    .select('billing_receipt')
    .eq('billing_receipt->>checkoutId', checkoutId)
    .eq('billing_receipt->>ownerId', ownerId)
    .eq('billing_receipt->>billingReason', 'purchase')
    .limit(1).maybeSingle();
  if (receiptError) throw receiptError;
  const orderId = receipt?.billing_receipt?.orderId;
  if (typeof orderId !== 'string' || orderId.length === 0) return { state: 'pending' };

  const { data: grant, error: grantError } = await admin.from('ai_budget_periods')
    .select('grant_units,revoked_at').eq('account_id', ownerId).eq('resource', 'ai')
    .eq('source_kind', 'topup').eq('order_id', orderId).maybeSingle();
  if (grantError) throw grantError;
  if (grant) {
    if (grant.revoked_at) return { state: 'refunded' };
    return { state: 'granted', credits: Number(grant.grant_units) / UNITS_PER_CREDIT };
  }

  const { data: tombstone, error: tombstoneError } = await admin.from('ai_paid_revocations')
    .select('order_id').eq('account_id', ownerId).eq('order_id', orderId).maybeSingle();
  if (tombstoneError) throw tombstoneError;
  return tombstone ? { state: 'refunded' } : { state: 'received' };
}
