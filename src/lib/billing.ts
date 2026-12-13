/**
 * billing.ts - server-only
 *
 * Effective-access gate (spec § 4).
 *
 * Exports:
 *   BillingRequiredError  - thrown when a user lacks effective access
 *   requireActiveBilling  - async gate: loads row, throws if no access
 *   billingGateResponse   - helper for API routes: returns 402 JSON Response
 *
 * Effective access comes only from the canonical owned paid/legacy evidence projection.
 * Subscription status and allowance exhaustion are not access authority.
 *
 * The vitest.config.ts alias maps 'server-only' to an empty stub so tests work.
 */

import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import { readEffectiveEntitlement } from '@/lib/ai-credits/entitlements';
import type { EffectiveEntitlement } from '@/lib/ai-credits/contracts';
import { hasEffectivePaidAccess } from '@/lib/ai-credits/access';
import { introDiscountId, productIdForSlot } from '@/lib/services/polar';
import { logWarn } from '@/lib/log';
// (no catalog import: the intro read is database-only)

 
export type IntroState = 'eligible' | 'resumable' | 'ineligible' | 'unknown';

// ─── Error class ──────────────────────────────────────────────────────────────

export class BillingRequiredError extends Error {
  constructor(public readonly reason: 'none' | 'expired') {
    super(`billing_required: ${reason}`);
    this.name = 'BillingRequiredError';
  }
}

// ─── Billing row shape (subset we care about) ─────────────────────────────────

export interface BillingRow {
  owner_id: string;
  plan: string;
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  max_workspaces: number;
  max_seats: number;
  created_at: string;
  updated_at: string;
  effectiveEntitlement: EffectiveEntitlement;
}

// ─── Error-aware read ─────────────────────────────────────────────────────────

const BILLING_COLUMNS =
  'owner_id, plan, status, current_period_end, cancel_at_period_end, max_workspaces, max_seats, created_at, updated_at';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));



export async function readBillingRow(
  userId: string,
  opts: { retries?: number; backoffMs?: number; effectiveEntitlement?: () => Promise<EffectiveEntitlement> } = {},
): Promise<BillingRow | null> {
  const retries = opts.retries ?? 2;
  const backoffMs = opts.backoffMs ?? 50;
  const admin = createAdminSupabase();

  let lastMessage = 'unknown error';
  for (let attempt = 0; attempt <= retries; attempt++) {
    const { data, error } = await admin
      .from('billing_account')
      .select(BILLING_COLUMNS)
      .eq('owner_id', userId)
      .maybeSingle();

    if (!error) {
      if (!data) return null;
      return {
        ...(data as Omit<BillingRow, 'effectiveEntitlement'>),
        effectiveEntitlement: await (opts.effectiveEntitlement?.() ?? readEffectiveEntitlement(admin, userId)),
      };
    }

    lastMessage = error.message;
    console.error(
      `[billing] readBillingRow(${userId}) attempt ${attempt + 1}/${retries + 1} failed: ${error.message}`,
    );
    if (attempt < retries) await sleep(backoffMs * (attempt + 1));
  }

  throw new Error(
    `readBillingRow(${userId}) failed after ${retries + 1} attempts: ${lastMessage}`,
  );
}
 

/**
 * Owner-scoped intro eligibility for Plans and Account. Read-only and database-only: no write, no provider call,
 * no catalog registration. The same predicate as billing_reserve_advanced_promo (p_intro true) decides it. Any
 * failure is `unknown`, which renders the normal monthly price.
 */
export async function readIntroState(userId: string): Promise<IntroState> {
  const discountId = introDiscountId();
  const productId = productIdForSlot('starter_monthly');
  if (!productId || !discountId) return 'ineligible';
  try {
    const { data, error } = await createAdminSupabase().rpc('billing_read_advanced_promo_state', {
      p_owner: userId, p_product_id: productId, p_discount_id: discountId,
    });
    if (error) throw error;
    if (data === 'eligible' || data === 'resumable' || data === 'ineligible') return data;
    throw new Error('intro_state_invalid');
  } catch (error) {
    logWarn('billing-sync', 'intro_state_unavailable', {
      userId, error: error instanceof Error ? error.name : 'UnknownError',
    });
    return 'unknown';
  }
}

 

/**
 * End of the owner's free period, or null. Only a $0 promo-lineage create is ever admitted (the zero-net gate), so a
 * stored zero-net paid order whose period has not ended is the free period. Read-only; a failure shows no line.
 */
export async function readFreeUntil(userId: string): Promise<string | null> {
  try {
    const admin = createAdminSupabase();
    // The free period belongs to the CURRENT subscription only: a revoked earlier free subscription never shows one.
    const { data: account, error: accountError } = await admin.from('billing_account').select('polar_subscription_id')
      .eq('owner_id', userId).maybeSingle();
    if (accountError) throw accountError;
    if (!account?.polar_subscription_id) return null;
    const { data, error } = await admin.from('ai_accounting_evidence').select('facts')
      .eq('account_id', userId).eq('kind', 'paid_order').eq('facts->>netAmountCents', '0')
      .eq('facts->period->>subscriptionId', account.polar_subscription_id);
    if (error) throw error;
    const now = Date.now();
    let latest: string | null = null;
    for (const row of data ?? []) {
      // Base order (create or cycle), funded (subtotal > 0) and net 0, whose paid period is the current one.
      const facts = row.facts as {
        billingReason?: unknown; subtotalAmountCents?: unknown; period?: { startsAt?: unknown; endsAt?: unknown };
      } | null;
      if (facts?.billingReason !== 'subscription_create' && facts?.billingReason !== 'subscription_cycle') continue;
      if (!(Number(facts?.subtotalAmountCents) > 0)) continue;
      const start = Date.parse(String(facts?.period?.startsAt));
      const end = Date.parse(String(facts?.period?.endsAt));
      if (!(start <= now && now < end)) continue;
      if (latest === null || end > Date.parse(latest)) latest = String(facts?.period?.endsAt);
    }
    return latest;
  } catch (error) {
    logWarn('billing-sync', 'free_until_unavailable', { userId, error: error instanceof Error ? error.name : 'UnknownError' });
    return null;
  }
}

// ─── Async gate ───────────────────────────────────────────────────────────────

/**
 * Load the billing_account row for userId and assert effective access.
 *
 * - Missing row is treated as status 'none' (throws BillingRequiredError('none')).
 * - status 'none'        -> throws BillingRequiredError('none')
 * - no effective access  -> throws BillingRequiredError('expired')
 * - effective access     -> returns the full billing row
 *
 * Delegates the read to readBillingRow so a transient read failure retries and
 * then throws (a plain Error), rather than masquerading as a missing row.
 */
export async function requireActiveBilling(userId: string): Promise<BillingRow> {
  const data = await readBillingRow(userId);

  if (!data) throw new BillingRequiredError('none');
  if (!hasEffectivePaidAccess(data.effectiveEntitlement)) {
    throw new BillingRequiredError(data.status === 'none' ? 'none' : 'expired');
  }

  return data;
}

 

/**
 * Read verified paid access for retained feature switches. Quota exhaustion does not
 * revoke access. A failed evidence read fails closed, never trusting subscription status.
 */
export async function hasEffectiveAccessForUser(userId: string): Promise<boolean> {
  try {
    const row = await readBillingRow(userId);
    return row !== null && hasEffectivePaidAccess(row.effectiveEntitlement);
  } catch {
    return false;
  }
}

// ─── API route helper ─────────────────────────────────────────────────────────

/**
 * Convert a BillingRequiredError into a 402 Response for use in Route Handlers.
 *
 * Usage:
 *   try {
 *     await requireActiveBilling(userId);
 *   } catch (err) {
 *     if (err instanceof BillingRequiredError) return billingGateResponse(err);
 *     throw err;
 *   }
 */
export function billingGateResponse(err: BillingRequiredError): Response {
  return Response.json(
    { error: 'billing_required', reason: err.reason },
    { status: 402 },
  );
}
