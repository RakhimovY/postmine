import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { createAdminSupabase } from '@/lib/services/supabase';
import { customerBelongsTo, ownFactPredicate } from '@/lib/billing-sync';
import { listOwnedOrders } from '@/lib/services/polar';
import { logError } from '@/lib/log';
import { z } from 'zod';
import { periodSchema } from '@/lib/ai-credits/wire-schema';
import { MONTHLY_SLOT_PLAN, ensureBillingCatalog, newestCatalogSlot, readBillingCatalog, type BillingCatalogRow, type MonthlySlot } from '@/lib/billing-catalog';

const retainedOrder = z.object({ orderId: z.string().min(1), period: periodSchema.nullish() });

 
function parseEvidence<T>(values: readonly unknown[], schema: z.ZodType<T>, kind: string): T[] {
  const parsed: T[] = [];
  for (const value of values) {
    const result = schema.safeParse(value);
    if (result.success) parsed.push(result.data);
    else logError('billing-sync', 'history_evidence_skipped', result.error, { kind });
  }
  return parsed;
}
const confirmedRefund = z.object({ orderId: z.string().min(1), outcome: z.literal('confirmed_refund') });
const heldOrders = z.array(z.string().min(1));

export type BillingPaymentHistoryEntry = {
  orderId: string; checkoutId: string | null; createdAt: string; currency: string;
  subtotalCents: string; discountCents: string; netCents: string; taxCents: string; totalCents: string;
  period: { startsAt: string; endsAt: string } | null;
  status: 'paid' | 'refunded' | 'reconciliation_pending';
};

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

 
function configuredMonthlyPlans(rows: readonly BillingCatalogRow[]): string[] {
  return (Object.keys(MONTHLY_SLOT_PLAN) as MonthlySlot[])
    .filter((slot) => newestCatalogSlot(rows, slot) !== null)
    .map((slot) => MONTHLY_SLOT_PLAN[slot]);
}

/**
 * Owner-private payment history plus one presentation fact: whether the owner has a Polar customer.
 * `customerAvailable` is present only when the owner account read resolved; an account-read failure
 * omits it (unknown), so a client can never derive a false "no customer" from a store fault.
 */
export async function GET(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const admin = createAdminSupabase();
  const owner = auth.user.id;
  let customerAvailable: boolean | undefined;
  try {
    const { data: account, error: accountError } = await admin.from('billing_account')
      .select('polar_customer_id').eq('owner_id', owner).maybeSingle();
    if (accountError) throw accountError;
    const customerId = account?.polar_customer_id ?? null;
    customerAvailable = customerId !== null;
    // SDK cash history includes legacy invoices and does not depend on whether v2 grants were admitted.
    const orders = await listOwnedOrders(owner, customerId ? { customerId } : {},
      (customer) => customerBelongsTo(admin, customer, owner));
     
    const isOwn = await ownFactPredicate(admin, owner, customerId);
    const ownOrders = orders.filter((order) => isOwn({
      orderId: order.id, subscriptionId: order.subscriptionId, metadata: order.metadata,
    }));
    const { data: paid, error: paidError } = await admin.from('ai_accounting_evidence')
      .select('facts').eq('account_id', owner).eq('kind', 'paid_order');
    if (paidError) throw paidError;
    const { data: refunds, error: refundError } = await admin.from('ai_accounting_evidence')
      .select('facts').eq('account_id', owner).eq('kind', 'refund').eq('facts->>outcome', 'confirmed_refund');
    if (refundError) throw refundError;
    const { data: holds, error: holdError } = await admin.from('ai_paid_refund_holds')
      .select('order_ids').eq('account_id', owner).in('state', ['held', 'unknown']);
    if (holdError) throw holdError;
    const receipts = new Map<string, z.infer<typeof retainedOrder>>();
    for (const receipt of parseEvidence((paid ?? []).map((row) => row.facts), retainedOrder, 'paid_order')) receipts.set(receipt.orderId, receipt);
    const refunded = new Set<string>();
    for (const refund of parseEvidence((refunds ?? []).map((row) => row.facts), confirmedRefund, 'refund')) refunded.add(refund.orderId);
    const held = new Set<string>();
    for (const row of holds ?? []) {
      for (const id of heldOrders.parse(row.order_ids)) held.add(id);
    }
    const payments: BillingPaymentHistoryEntry[] = ownOrders.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map((order) => {
      const receipt = receipts.get(order.id);
      const fullRefund = order.netAmount > 0 && order.refundedAmount === order.netAmount && order.refundedTaxAmount === order.taxAmount;
      return {
        orderId: order.id, checkoutId: order.checkoutId, createdAt: order.createdAt.toISOString(), currency: order.currency,
        subtotalCents: String(order.subtotalAmount), discountCents: String(order.discountAmount), netCents: String(order.netAmount),
        taxCents: String(order.taxAmount), totalCents: String(order.totalAmount),
        period: receipt?.period ? { startsAt: receipt.period.startsAt, endsAt: receipt.period.endsAt } : null,
        status: refunded.has(order.id) || fullRefund ? 'refunded'
          : held.has(order.id) || !order.paid || order.refundedAmount > 0 || order.refundedTaxAmount > 0
            ? 'reconciliation_pending' : 'paid',
      };
    });
    // Closed DTO: no grant calls, customer/subscription ids, credentials or raw SDK objects.
     
     
    await ensureBillingCatalog();
    const configuredMonthly = await readBillingCatalog(admin).then(configuredMonthlyPlans, () => null);
    return Response.json({ payments, customerAvailable, configuredMonthly }, { headers: NO_STORE });
  } catch (error) {
    logError('billing-sync', 'history_unavailable', error, { userId: owner });
    // Only a resolved account read carries the customer fact; never fabricate payments or a false.
    const body = customerAvailable === undefined
      ? { error: 'billing_history_unavailable' }
      : { error: 'billing_history_unavailable', customerAvailable };
    return Response.json(body, { status: 503, headers: NO_STORE });
  }
}
