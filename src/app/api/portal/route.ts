/**
 * GET /api/portal
 *
 * Redirects the authenticated user to their Polar customer portal (spec § 5).
 *
 * Looks up billing_account.polar_customer_id (admin client, owner_id scoped),
 * creates a Polar customer session, and redirects to its hosted portal URL.
 *
 * Responses:
 *   307 redirect to the customer-portal URL   - happy path
 *   401 { error: 'unauthorized' }             - no session
 *   404 { error: 'no_customer' }              - no polar_customer_id on file
 */

import { NextResponse } from 'next/server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { getCustomerPortalUrl } from '@/lib/services/polar';
import { logError } from '@/lib/log';
import { assertPortalFacts } from '@/lib/billing-sync';

export async function GET(): Promise<Response> {
  // Auth
  const { user } = await resolveServerAuth();
  if (!user) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }

  // Look up the Polar customer id (admin client; owner_id scoped).
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('billing_account')
    .select('polar_customer_id')
    .eq('owner_id', user.id)
    .maybeSingle();

  if (error) {
    logError('billing-sync', 'portal_store_unavailable', 'store_unavailable', { userId: user.id });
    return Response.json({ error: 'portal_unavailable' }, { status: 503 });
  }

  const customerId = data?.polar_customer_id;
  if (!customerId) {
    return Response.json({ error: 'no_customer' }, { status: 404 });
  }

   
  try {
    await assertPortalFacts(admin, user.id, customerId);
  } catch (error) {
    const check = error instanceof Error && error.message.startsWith('portal_') ? error.message : 'unknown';
    logError('billing-sync', 'portal_unavailable', 'foreign_or_unproven_facts', { userId: user.id, check });
    return Response.json({ error: 'portal_unavailable' }, { status: 503 });
  }

  try {
    const portalUrl = await getCustomerPortalUrl(customerId);
    return NextResponse.redirect(portalUrl, 307);
  } catch {
    logError('billing-sync', 'portal_unavailable', 'provider_unavailable', { userId: user.id });
    return Response.json({ error: 'portal_unavailable' }, { status: 503 });
  }
}
