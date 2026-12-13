


import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { AlreadyCanceledSubscription } from '@polar-sh/sdk/models/errors/alreadycanceledsubscription.js';
import { logError, logEvent, logWarn } from '@/lib/log';

import { createAdminSupabase } from '@/lib/services/supabase';
import {
  tierForProduct, TIER_LIMITS, getPolarOrder, getPolarSubscription, getPolarCheckout,
  listOwnedOrders, findOwnedPromoCheckout, createCheckoutUrl, listOrderRefunds,
  productIdForSlot, introDiscountId, getPolarDiscount, updateMonthlySubscription, clearPendingPolarUpdate, revokePolarSubscription,
  getPolarCustomer, listPolarCustomersByEmail, listCustomerSubscriptions, setPolarCustomerExternalId,
  archivePolarCustomerEmail, getPolar,
} from '@/lib/services/polar';
import type { PlanSku, PlanTier, PolarOrder, PolarCheckout, PolarRefund, PolarSubscription } from '@/lib/services/polar';
import { randomUUID } from 'node:crypto';
import { readEffectiveEntitlement } from '@/lib/ai-credits/entitlements';
import { billingTierRank } from '@/lib/ai-credits/contracts';
import {
  BILLING_NET_CENTS, ensureBillingCatalog, readBillingCatalog, newestCatalogSlot, proveProduct, proveIntroDiscount,
  monthlySlotForPlan, classifyCatalogProduct, skuSlot, netCentsForSku, TOP_UP_SLOTS, TOPUP_SLOTS, type TopupSlot, type TopUpPack,
  type BillingCatalogRow,
} from '@/lib/billing-catalog';
import { planChangeAllowed } from '@/lib/billing-matrix';
import { PaymentFailed } from '@polar-sh/sdk/models/errors/paymentfailed.js';
import { PaymentActionRequired } from '@polar-sh/sdk/models/errors/paymentactionrequired.js';
import { PolarError } from '@polar-sh/sdk/models/errors/polarerror.js';
import { PaymentNotReady } from '@polar-sh/sdk/models/errors/paymentnotready.js';
import { ConnectionError, RequestAbortedError, RequestTimeoutError } from '@polar-sh/sdk/models/errors/httpclienterrors.js';
import { ResponseValidationError } from '@polar-sh/sdk/models/errors/responsevalidationerror.js';
import { SubscriptionLocked } from '@polar-sh/sdk/models/errors/subscriptionlocked.js';
import { isDailyNoticePass, sendDueNotices, type NoticeProduct } from '@/lib/billing-reminders';
import { findPromoCodeDiscount, type PromoCodeResult } from '@/lib/billing-promo';
import { expectedNetCents } from '@/lib/billing-discount';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PolarWebhookEvent {
  /** Standard Webhooks `webhook-id` header - the idempotency key. */
  id: string;
  /** e.g. 'subscription.created' */
  type: string;
  /** The event payload (subscription object for subscription.* events). */
  data: Record<string, unknown>;
}

export interface ApplyResult {
  applied: boolean;
  reason?:
    | 'duplicate'
    | 'ignored_type'
    | 'stale_event'
    | 'revoked'
    | 'no_money_refunded'
    | 'record_failed'
    | UnresolvedReason;
  

  userId?: string;
  /**
   * The owner's billing status before this event (null when none). Subscription events only.
   * Lets the webhook fire trial_started on the transition into `trialing` alone.
   */
  previousStatus?: string | null;
}

export interface ApplyDeps {
  admin?: SupabaseClient;
  completeWebhookEvent?: typeof markWebhookEventCompleted;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** Strict UUID guard: customer.external_id and metadata.userId are trusted only
 *  when they ARE UUIDs - Polar sandbox tests put junk like 'test-user-123' there. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The subscription lifecycle events we mutate billing state for. */
const SUBSCRIPTION_EVENTS: Record<
  'subscription.created' | 'subscription.updated' | 'subscription.active' | 'subscription.past_due' |
  'subscription.canceled' | 'subscription.uncanceled' | 'subscription.revoked', true
> = {
  'subscription.created': true,
  'subscription.updated': true,
  'subscription.active': true,
  'subscription.past_due': true,
  'subscription.canceled': true,
  'subscription.uncanceled': true,
  'subscription.revoked': true,
};

// ─── Payload field helpers (camelCase + snake_case tolerant) ─────────────────

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

/** Normalize a Date | ISO string to ISO string; anything else → null. */
function toIso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string' && v.trim()) {
    const t = new Date(v);
    return Number.isNaN(t.getTime()) ? null : t.toISOString();
  }
  return null;
}

function field(data: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (data[k] !== undefined && data[k] !== null) return data[k];
  }
  return undefined;
}

function intOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number.parseInt(v, 10);
    return n > 0 ? n : null;
  }
  return null;
}

 

/** One owner candidate plus the link that produced it (reported on conflict). */
interface OwnerCandidate {
  ownerId: string;
  via: string;
}

type OwnerResolution =
  | { ownerId: string }
  | { ownerId: null; cause: 'no_candidate' | 'conflict'; detail?: string };

/**
 * Distinct billing_account owners mapped to `value` on `column`.
 *
 * owner_id is the PK, so one row is one owner. polar_subscription_id is unique
 * (migration 00) but polar_customer_id is NOT - two rows claiming one Polar
 * customer is itself a disagreement, so EVERY match is returned and reported
 * instead of an arbitrary `.limit(1)` pick. A lookup error THROWS: an outage
 * must not read as "this id maps to nobody" (money path).
 */
async function ownersByColumn(
  admin: SupabaseClient,
  column: 'polar_subscription_id' | 'polar_customer_id',
  value: string,
): Promise<string[]> {
  const { data, error } = await admin
    .from('billing_account')
    .select('owner_id')
    .eq(column, value);

  if (error) {
    throw new Error(`[billing-sync] owner lookup by ${column} failed: ${error.message}`);
  }

  const owners = (data ?? [])
    .map((row: { owner_id?: unknown }) => str(row.owner_id))
    .filter((owner): owner is string => owner !== null);
  return [...new Set(owners)];
}

 
export type UnresolvedReason = 'no_user' | 'conflict' | 'owner_absent' | 'reconciliation_pending' |
  'invoice_period_unproven' | 'period_mismatch' | 'provider_owner_conflict' | 'unsupported_billing_reason' |
  'order_id_missing' | 'customer_mismatch' | 'order_unpaid' | 'order_mismatch' | 'catalog_mismatch' |
  'upgrade_evidence_mismatch' | 'checkout_missing' | 'checkout_mismatch' | 'topup_plan_inactive' | 'customer_unbound';

const UNRESOLVED_REASONS: Record<UnresolvedReason, true> = {
  no_user: true, conflict: true, owner_absent: true, reconciliation_pending: true,
  invoice_period_unproven: true, period_mismatch: true, provider_owner_conflict: true,
  unsupported_billing_reason: true, order_id_missing: true, customer_mismatch: true, order_unpaid: true,
  order_mismatch: true, catalog_mismatch: true, upgrade_evidence_mismatch: true, checkout_missing: true,
  checkout_mismatch: true, topup_plan_inactive: true, customer_unbound: true,
};

 
function isUnresolvedReason(reason: string | undefined): reason is UnresolvedReason {
  return reason !== undefined && Object.hasOwn(UNRESOLVED_REASONS, reason);
}

/** A data problem raised inside the pipeline: applyEvent records the reason and answers 200. */
export class BillingUnresolved extends Error {
  readonly reason: UnresolvedReason;
  readonly detail: string | undefined;
  constructor(reason: UnresolvedReason, detail?: string) {
    super(`[billing-sync] unresolved: ${reason}`);
    this.reason = reason;
    this.detail = detail;
  }
}

/** The Polar customer identity the predicate reads; externalId is the CURRENT provider value. */
export interface PolarCustomerIdentity {
  id: string;
  externalId?: string | null | undefined;
}



async function ownerIsLive(admin: SupabaseClient, ownerId: string): Promise<boolean> {
  if (!UUID_RE.test(ownerId)) return false;
  const { data, error } = await admin.auth.admin.getUserById(ownerId);
  if (error) {
    if (error.status === 404 || error.code === 'user_not_found') return false;
    throw new Error(`[billing-sync] owner lookup failed: ${error.message}`);
  }
  return Boolean(data.user);
}

async function requireLiveOwner(admin: SupabaseClient, ownerId: string): Promise<void> {
  if (!(await ownerIsLive(admin, ownerId))) throw new BillingUnresolved('owner_absent');
}

/** An owner-scoped write failed. Owner disappearance is re-read once: a confirmed absence quarantines; any other error keeps throwing. */
async function ownerWriteFailure(admin: SupabaseClient, ownerId: string, error: unknown): Promise<unknown> {
  const detail = error as { code?: string; message?: string; details?: string } | null;
  // Owner-missing signals: PGRST116 (single row absent), the FK naming owner_id, and the exact `account_not_found`
  // raised by private.billing_lock_owner for every owner-dependent financial RPC (F2).
  const disappeared = detail?.code === 'PGRST116' ||
    (detail?.code === '23503' && /owner_id/.test(`${detail.message ?? ''} ${detail.details ?? ''}`)) ||
    (detail?.code === 'P0001' && detail.message === 'account_not_found');
  if (disappeared && !(await ownerIsLive(admin, ownerId))) return new BillingUnresolved('owner_absent');
  return error;
}

interface RebindRow {
  owner_id: string;
  stale_external_id: string | null;
  history_grant: boolean;
}

 
async function rebindFor(admin: SupabaseClient, polarCustomerId: string): Promise<RebindRow | null> {
  const { data, error } = await admin.from('billing_customer_rebinds')
    .select('owner_id,stale_external_id,history_grant').eq('polar_customer_id', polarCustomerId).maybeSingle();
  if (error) throw new Error(`[billing-sync] rebind lookup failed: ${error.message}`);
  return (data as RebindRow | null) ?? null;
}



export async function customerBelongsTo(
  admin: SupabaseClient,
  customer: PolarCustomerIdentity,
  ownerId: string,
): Promise<boolean> {
  const externalId = str(customer.externalId);
  if (externalId === ownerId) return true;
  if (externalId !== null && await ownerIsLive(admin, externalId)) return false;
  const rebind = await rebindFor(admin, customer.id);
  return rebind?.owner_id === ownerId;
}


/** The no-owner outcome of resolveOwner as a data problem: a disagreement is `conflict`, a missing identity `no_user`. */
function unownedError(resolution: Extract<OwnerResolution, { ownerId: null }>): BillingUnresolved {
  return new BillingUnresolved(resolution.cause === 'conflict' ? 'conflict' : 'no_user', resolution.detail);
}



async function resolveOwner(
  admin: SupabaseClient,
  data: Record<string, unknown>,
  isOrder = false,
): Promise<OwnerResolution> {
  const candidates: OwnerCandidate[] = [];
  const customer = (field(data, 'customer') ?? {}) as Record<string, unknown>;
  const polarCustomerId = str(field(data, 'customerId', 'customer_id') ?? customer['id']);
  const rebind = polarCustomerId ? await rebindFor(admin, polarCustomerId) : null;

  // 1. customer.external_id - the identity we set at checkout creation; Polar keeps it organization-unique.
  const externalId = str(field(customer, 'externalId', 'external_id'));
  if (externalId && UUID_RE.test(externalId) &&
      (!rebind || externalId === rebind.owner_id || await ownerIsLive(admin, externalId))) {
    candidates.push({ ownerId: externalId, via: 'customer.external_id' });
  }

  // 2. metadata.userId, UUID-guarded (Polar sandbox tests put junk here).
  const metadata = (field(data, 'metadata') ?? {}) as Record<string, unknown>;
  const metaUserId = str(metadata['userId']);
  if (metaUserId && UUID_RE.test(metaUserId)) {
    candidates.push({ ownerId: metaUserId, via: 'metadata.userId' });
  }

  // 3. the owner behind a known subscription id.
  const subscriptionId = str(isOrder
    ? field(data, 'subscriptionId', 'subscription_id')
    : field(data, 'id'));
  if (subscriptionId) {
    for (const ownerId of await ownersByColumn(admin, 'polar_subscription_id', subscriptionId)) {
      candidates.push({ ownerId, via: 'polar_subscription_id' });
    }
  }

  // 4. the owner behind a known customer id.
  if (polarCustomerId) {
    for (const ownerId of await ownersByColumn(admin, 'polar_customer_id', polarCustomerId)) {
      candidates.push({ ownerId, via: 'polar_customer_id' });
    }
  }

  // 5. the operator-recorded rebind, if any.
  if (rebind) candidates.push({ ownerId: rebind.owner_id, via: 'billing_customer_rebinds' });

  if (candidates.length === 0) return { ownerId: null, cause: 'no_candidate' };

  const distinct = new Set(candidates.map((c) => c.ownerId));
  if (distinct.size > 1) {
    return {
      ownerId: null,
      cause: 'conflict',
      detail: candidates.map((c) => `${c.via}=${c.ownerId}`).join(' vs '),
    };
  }

   
  const resolvedOwner = candidates[0].ownerId;
  if (!polarCustomerId || !(await customerBelongsTo(admin, { id: polarCustomerId, externalId }, resolvedOwner))) {
    return { ownerId: null, cause: 'conflict', detail: `customer=${polarCustomerId ?? 'none'}` };
  }
  return { ownerId: resolvedOwner };
}



async function recordUnresolved(
  admin: SupabaseClient, evt: PolarWebhookEvent, reason: UnresolvedReason, detail: string | undefined,
): Promise<void> {
  const { data: claim, error: readError } = await admin.from('webhook_events').select('unresolved_reason')
    .eq('event_id', evt.id).is('completed_at', null).maybeSingle();
  if (readError) throw new Error(`[billing-sync] webhook_events unresolved reason read failed: ${readError.message}`);
  const { error } = await admin.from('webhook_events').update({ unresolved_reason: reason })
    .eq('event_id', evt.id).is('completed_at', null);
  if (error) throw new Error(`[billing-sync] webhook_events unresolved reason failed: ${error.message}`);
  const fields = { event: evt.id, type: evt.type, candidates: detail ?? null };
  if (claim?.unresolved_reason === reason) logEvent('billing-sync', 'unresolved_event', { error: reason, ...fields });
  else logError('billing-sync', 'unresolved_event', reason, fields);
}

export interface PolarFact {
  orderId?: string;
  subscriptionId: string | null;
  metadata: unknown;
}



export async function ownFactPredicate(
  admin: SupabaseClient,
  ownerId: string,
  polarCustomerId: string | null,
): Promise<(fact: PolarFact) => boolean> {
  const rebind = polarCustomerId ? await rebindFor(admin, polarCustomerId) : null;
  const { data: account, error: accountError } = await admin.from('billing_account')
    .select('polar_subscription_id').eq('owner_id', ownerId).maybeSingle();
  if (accountError) throw new Error(`[billing-sync] billing_account fact read failed: ${accountError.message}`);
  const { data: paid, error: paidError } = await admin.from('ai_accounting_evidence')
    .select('ref').eq('account_id', ownerId).eq('kind', 'paid_order');
  if (paidError) throw new Error(`[billing-sync] paid fact read failed: ${paidError.message}`);
  const currentSubscription = (account as { polar_subscription_id?: string | null } | null)?.polar_subscription_id ?? null;
  const paidRefs = new Set((paid ?? []).map((row: { ref: string }) => row.ref));
  const grantedStaleId = rebind?.owner_id === ownerId && rebind.history_grant ? rebind.stale_external_id : null;
  return (fact) => {
     
    // the caller's own userId, or the stale id only under the operator history_grant; any other userId is foreign.
    const userId = str((fact.metadata as Record<string, unknown> | null | undefined)?.['userId']);
    if (userId !== null) return userId === ownerId || (grantedStaleId !== null && userId === grantedStaleId);
    if (fact.subscriptionId !== null && fact.subscriptionId === currentSubscription) return true;
    return fact.orderId !== undefined && paidRefs.has(`polar-paid:${fact.orderId}`);
  };
}

 
const LIVE_SUBSCRIPTION_STATUSES: Record<string, true> = { active: true, trialing: true, past_due: true };



async function foreignFactClears(admin: SupabaseClient, metadata: unknown, live: boolean): Promise<boolean> {
  if (live) return false;
  const owner = str((metadata as Record<string, unknown> | null | undefined)?.['userId']);
  return owner === null || !(await ownerIsActive(admin, owner));
}



export async function assertPortalFacts(admin: SupabaseClient, ownerId: string, polarCustomerId: string): Promise<void> {
  const customer = await getPolarCustomer(polarCustomerId);
  if (!(await customerBelongsTo(admin, customer, ownerId))) throw new Error(`portal_customer_foreign ${polarCustomerId}`);
  const isOwn = await ownFactPredicate(admin, ownerId, polarCustomerId);
  const subscriptions = await listCustomerSubscriptions(polarCustomerId);
  const liveSubscriptionIds = new Set(subscriptions
    .filter((subscription) => LIVE_SUBSCRIPTION_STATUSES[subscription.status] === true)
    .map((subscription) => subscription.id));
  const orders = await listOwnedOrders(ownerId, { customerId: polarCustomerId },
    (c) => customerBelongsTo(admin, c, ownerId));
  for (const order of orders) {
    if (isOwn({ orderId: order.id, subscriptionId: order.subscriptionId, metadata: order.metadata })) continue;
    const refunded = order.refundedAmount > 0 && order.refundedAmount === order.netAmount &&
      order.refundedTaxAmount === order.taxAmount;
    const live = !refunded && Boolean(order.subscriptionId && liveSubscriptionIds.has(order.subscriptionId));
    if (!(await foreignFactClears(admin, order.metadata, live))) throw new Error(`portal_foreign_order ${order.id}`);
  }
  for (const subscription of subscriptions) {
    if (isOwn({ subscriptionId: subscription.id, metadata: subscription.metadata })) continue;
    if (!(await foreignFactClears(admin, subscription.metadata, liveSubscriptionIds.has(subscription.id)))) {
      throw new Error(`portal_foreign_subscription ${subscription.id}`);
    }
  }
}



async function ownerIsActive(admin: SupabaseClient, ownerId: string): Promise<boolean> {
  if (!UUID_RE.test(ownerId)) return false;
  const { data, error } = await admin.auth.admin.getUserById(ownerId);
  if (error) {
    if (error.status === 404 || error.code === 'user_not_found') return false;
    throw new Error(`[billing-sync] owner lookup failed: ${error.message}`);
  }
  return Boolean(data.user && !data.user.deleted_at);
}



async function claimBuyerPolarCustomers(admin: SupabaseClient, ownerId: string): Promise<void> {
  const { data, error } = await admin.auth.admin.getUserById(ownerId);
  if (error) throw new Error(`[billing-sync] owner email lookup failed: ${error.message}`);
  const email = data.user?.email?.trim().toLowerCase();
  if (!email) return;
  for (const customer of await listPolarCustomersByEmail(email)) {
    if (customer.email?.trim().toLowerCase() !== email) continue;
    if (await customerBelongsTo(admin, customer, ownerId)) continue;
    const externalId = str(customer.externalId);
    const activeOther = externalId !== null && await ownerIsActive(admin, externalId);
    if (activeOther || await rebindFor(admin, customer.id)) {
      logWarn('billing-sync', 'billing_customer_conflict', {
        error: 'billing_customer_conflict', userId: ownerId, customerId: customer.id,
      });
      throw new Error('billing_customer_conflict');
    }
    if (externalId === null) {
      await setPolarCustomerExternalId(customer.id, ownerId);
      continue;
    }
    const at = email.lastIndexOf('@');
    await archivePolarCustomerEmail(customer.id, `${email.slice(0, at)}+archived${externalId.slice(0, 8)}${email.slice(at)}`);
  }
}

// ─── Product → plan/limits mapping ────────────────────────────────────────────

interface PlanPatch {
  plan?: string;
  max_workspaces?: number;
  max_seats?: number;
}

/**
 * Map the payload's product to plan + limits (spec § 5): product metadata
 * max_workspaces/max_seats win; TIER_LIMITS[tier] fills the gaps. Unknown
 * product → empty patch (existing plan preserved) + console.warn.
 */
function planPatchFromProduct(data: Record<string, unknown>, catalog: readonly BillingCatalogRow[]): PlanPatch {
  const product = (field(data, 'product') ?? {}) as Record<string, unknown>;
  const productId = str(field(data, 'productId', 'product_id') ?? product['id']);

  if (!productId) {
    console.warn('[billing-sync] subscription payload carries no product id; keeping plan');
    return {};
  }

  const mapped = tierForProduct(productId, catalog);
  if (!mapped) {
    console.warn(`[billing-sync] unknown Polar product ${productId}; keeping plan`);
    return {};
  }

  const defaults = TIER_LIMITS[mapped.tier];

  // metadata sources: subscription metadata, then product metadata
  const subMeta = (field(data, 'metadata') ?? {}) as Record<string, unknown>;
  const prodMeta = (product['metadata'] ?? {}) as Record<string, unknown>;

  const maxWorkspaces =
    intOrNull(field(subMeta, 'max_workspaces', 'maxWorkspaces')) ??
    intOrNull(field(prodMeta, 'max_workspaces', 'maxWorkspaces')) ??
    defaults.maxWorkspaces;
  const maxSeats =
    intOrNull(field(subMeta, 'max_seats', 'maxSeats')) ??
    intOrNull(field(prodMeta, 'max_seats', 'maxSeats')) ??
    defaults.maxSeats;

  return {
    plan: mapped.tier,
    max_workspaces: maxWorkspaces,
    max_seats: maxSeats,
  };
}

async function markWebhookEventCompleted(
  admin: SupabaseClient,
  evt: Pick<PolarWebhookEvent, 'id' | 'type'>,
): Promise<void> {
  const { data: completed, error } = await admin
    .from('webhook_events')
    .update({ completed_at: new Date().toISOString(), unresolved_reason: null })
    .eq('event_id', evt.id)
    .eq('event_type', evt.type)
    .is('completed_at', null)
    .select('event_id')
    .maybeSingle();

  if (error) {
    throw new Error(`[billing-sync] webhook_events completion failed: ${error.message}`);
  }
  if (completed) return;

  // A concurrent retry may have completed the same claim first. Accept only
  // that exact durable terminal state; a missing or conflicting row must fail
  // loudly so Polar retries.
  const { data: claim, error: loadError } = await admin
    .from('webhook_events')
    .select('event_type, completed_at')
    .eq('event_id', evt.id)
    .single();

  if (loadError || claim?.event_type !== evt.type || !claim.completed_at) {
    throw new Error(
      `[billing-sync] webhook_events completion verification failed: ${
        loadError?.message ?? 'claim is missing or incomplete'
      }`,
    );
  }
}

 
async function refundTerminalApplied(admin: SupabaseClient, refundId: string): Promise<boolean> {
  const { data, error } = await admin
    .from('webhook_events')
    .select('event_id')
    .eq('billing_receipt->>refundId', refundId)
    .not('completed_at', 'is', null)
    .limit(1);
  if (error) throw new Error(`[billing-sync] refund delivery lookup failed: ${error.message}`);
  return (data ?? []).length > 0;
}



async function closeOtherRefundDeliveries(admin: SupabaseClient, refundId: string, eventId: string): Promise<void> {
  const { error } = await admin
    .from('webhook_events')
    .update({ completed_at: new Date().toISOString(), unresolved_reason: null })
    .eq('billing_receipt->>refundId', refundId)
    .neq('event_id', eventId)
    .is('completed_at', null);
  if (error) throw new Error(`[billing-sync] refund delivery closure failed: ${error.message}`);
}

 
const RECORDED_ENDED_STATUSES: Record<string, true> = { canceled: true, revoked: true };

/**
 * Grants the Free starter + lifecycle evidence to an owner whose paid access has ended and who was
 * skipped by the one-time existing-owner conversion. Failure never fails the webhook: the owner stays
 * eligible and the billing-reconcile pass retries it without webhook redelivery.
 */
async function convertEndedPaidOwner(admin: SupabaseClient, ownerId: string): Promise<void> {
  const { error } = await admin.rpc('billing_convert_ended_paid', { p_owner: ownerId });
  if (error) {
    logError('billing-sync', 'ended_paid_conversion_pending', 'conversion_rpc_failed', { userId: ownerId });
  }
}

// ─── applyEvent ───────────────────────────────────────────────────────────────



export async function applyEvent(
  evt: PolarWebhookEvent,
  deps: ApplyDeps = {},
): Promise<ApplyResult> {
  const admin = deps.admin ?? createAdminSupabase();
  const completeWebhookEvent =
    deps.completeWebhookEvent ?? markWebhookEventCompleted;
  let outcome: ApplyResult;
  let detail: string | undefined;
  try {
    outcome = await applyClaimedEvent(admin, completeWebhookEvent, evt);
  } catch (error) {
    if (!(error instanceof BillingUnresolved)) throw error;
    outcome = { applied: false, reason: error.reason };
    detail = error.detail;
  }
  if (!outcome.applied && isUnresolvedReason(outcome.reason)) {
    await recordUnresolved(admin, evt, outcome.reason, detail);
  }
  if (outcome.reason === 'revoked') {
    logError('billing-sync', 'revoked_completion', 'revoked', { event: evt.id, type: evt.type });
  }
  return outcome;
}

async function applyClaimedEvent(
  admin: SupabaseClient,
  completeWebhookEvent: typeof markWebhookEventCompleted,
  evt: PolarWebhookEvent,
): Promise<ApplyResult> {
  const { data } = evt;

  // 1. Retained claim lifecycle. Every event is recorded; only a matching
  //    incomplete claim may resume. Completed or conflicting claims are no-ops.
  const subscriptionClaim = Object.hasOwn(SUBSCRIPTION_EVENTS, evt.type) ? str(field(data, 'id')) : null;
  const { error: insertError } = await admin
    .from('webhook_events')
    .insert({ event_id: evt.id, event_type: evt.type, ...(subscriptionClaim ? { subscription_id: subscriptionClaim } : {}) });

  if (insertError) {
    if (insertError.code !== '23505') {
      throw new Error(`[billing-sync] webhook_events insert failed: ${insertError.message}`);
    }

    const { data: claim, error: claimError } = await admin
      .from('webhook_events')
      .select('event_type, completed_at')
      .eq('event_id', evt.id)
      .single();

    if (claimError || !claim) {
      throw new Error(
        `[billing-sync] webhook_events claim load failed: ${
          claimError?.message ?? 'missing claim'
        }`,
      );
    }
    if (claim.event_type !== evt.type || claim.completed_at) {
      return { applied: false, reason: 'duplicate' };
    }
  }

  // Financial receipts are independent of subscription projection timestamps.
  if (evt.type === 'order.paid' || evt.type === 'order.refunded' ||
      evt.type === 'refund.created' || evt.type === 'refund.updated') {
    const outcome = evt.type === 'refund.created' || evt.type === 'refund.updated'
      ? await applyVerifiedRefundEvent(admin, evt) : await applyVerifiedOrderEvent(admin, evt);
    if (outcome.applied || outcome.reason === 'duplicate' || outcome.reason === 'revoked' || outcome.reason === 'no_money_refunded') {
      if (evt.type === 'refund.created' || evt.type === 'refund.updated') {
        await closeOtherRefundDeliveries(admin, (evt.data as unknown as PolarRefund).id, evt.id);
      }
      await completeWebhookEvent(admin, evt);
    }
    return outcome;
  }
  if (!Object.hasOwn(SUBSCRIPTION_EVENTS, evt.type)) {
    await completeWebhookEvent(admin, evt);
    return { applied: false, reason: 'ignored_type' };
  }

   
  const resolution = await resolveOwner(admin, data);
  if (resolution.ownerId === null) throw unownedError(resolution);
  const userId = resolution.ownerId;
  await requireLiveOwner(admin, userId);
   
  // stale-event guard. Credit rows only; the billing_account projection below is unchanged. A monthly revoke finds no term.
  if (evt.type === 'subscription.revoked') {
    const subscriptionId = str(field(data, 'id'));
    let endedAt = toIso(field(data, 'endedAt', 'ended_at'));
    if (!subscriptionId) throw new Error('revoke_evidence_mismatch');
    if (!endedAt) {
      // Polar sent no endedAt: the stored webhook receipt time closes the term (not processing time); logged once per event.
      const { data: receipt, error: receiptError } = await admin.from('webhook_events')
        .select('received_at').eq('event_id', evt.id).single();
      if (receiptError) throw receiptError;
      endedAt = toIso(receipt.received_at);
      logWarn('billing-sync', 'revoke_ended_at_fallback', { subscriptionId, event: evt.id });
    }
    const { error: expireError } = await admin.rpc('billing_expire_yearly_term', {
      p_owner: userId, p_input: { subscriptionId, endedAt },
    });
    if (expireError) throw expireError;
  }

  // 4. Out-of-order guard (spec § 5): payload timestamp vs last_event_at.
  const payloadTs =
    toIso(field(data, 'modifiedAt', 'modified_at')) ??
    toIso(field(data, 'createdAt', 'created_at')) ??
    new Date().toISOString();

  const { data: existing, error: loadError } = await admin
    .from('billing_account')
    .select('owner_id, plan, status, last_event_at')
    .eq('owner_id', userId)
    .maybeSingle();

  if (loadError) {
    throw new Error(`[billing-sync] billing_account load failed: ${loadError.message}`);
  }

  if (
    existing?.last_event_at &&
    new Date(payloadTs).getTime() < new Date(existing.last_event_at).getTime()
  ) {
    await completeWebhookEvent(admin, evt);
    return { applied: false, reason: 'stale_event' };
  }

  // 5. State write (single upsert; spec § 5 + § 6.17).
  const status = String(field(data, 'status') ?? 'canceled');
  const subscriptionId = str(field(data, 'id'));
  const customerId = str(field(data, 'customerId', 'customer_id'));
  const currentPeriodEnd = toIso(field(data, 'currentPeriodEnd', 'current_period_end'));

  const row: Record<string, unknown> = {
    owner_id: userId,
    status,
    last_event_at: payloadTs,
    updated_at: new Date().toISOString(),
  };
  if (subscriptionId) row.polar_subscription_id = subscriptionId;
  if (customerId) row.polar_customer_id = customerId;
  if (currentPeriodEnd) row.current_period_end = currentPeriodEnd;

  if (evt.type === 'subscription.revoked') {
    // spec § 5: revoked → plan 'none', limits reset,
    // status 'revoked' (single hard exit; workspaces stay).
    row.plan = 'none';
    row.status = 'revoked';
    row.max_workspaces = 1;
    row.max_seats = 1;
    row.cancel_at_period_end = false;
  } else {
    // created / updated / active / canceled / uncanceled:
    // Classify every catalog generation; legacy products keep their stored projection.
    await ensureBillingCatalog();
    Object.assign(row, planPatchFromProduct(data, await readBillingCatalog(admin)));

    if (evt.type === 'subscription.canceled') {
      // spec § 5 + § 6.17: voluntary cancel → flag set, status verbatim from
      // payload (canceled during trial keeps 'trialing'), access continues
      // until period end via the § 4 effective-access rule. NO post flips.
      row.cancel_at_period_end = field(data, 'cancelAtPeriodEnd', 'cancel_at_period_end') ?? true;
    } else {
      row.cancel_at_period_end =
        field(data, 'cancelAtPeriodEnd', 'cancel_at_period_end') ?? false;
    }
  }

  const { error: upsertError } = await admin
    .from('billing_account')
    .upsert(row, { onConflict: 'owner_id' });

  if (upsertError) throw await ownerWriteFailure(admin, userId, upsertError);

   
  // database function re-reads that state under the owner lock; a live, stale-active or never-subscribed owner is a no-op.
  if (RECORDED_ENDED_STATUSES[String(row.status)] === true) {
    await convertEndedPaidOwner(admin, userId);
  }

  // Projection never grants/revokes a protected package or blocks a Free-funded scheduled post.
  // Verified paid/refund/legacy-exit receipts invoke the accounting Core independently.

  await completeWebhookEvent(admin, evt);

   
  // user's person - the same owner step 3 resolved.
  return { applied: true, userId, previousStatus: existing?.status ?? null };
}

interface PaymentPeriod {
  subscriptionId: string;
  startsAt: string;
  endsAt: string;
}

/** Credential-free normalized receipt retained only after signature/owned SDK verification. */
interface PaymentReceipt {
  ownerId: string;
  orderId: string;
  customerId: string;
  checkoutId: string | null;
  productId: string;
  discountId: string | null;
  billingReason: 'subscription_create' | 'subscription_cycle' | 'subscription_update' | 'purchase';
  currency: 'usd';
  paid: true;
  subtotalCents: number;
  discountCents: number;
  netCents: number;
  taxCents: number;
  totalCents: number;
  createdAt: string;
  period: PaymentPeriod | null;
  oldPriceId: string | null;
  newPriceId: string | null;
  upgradeCreditCents: number | null;
  upgradeChargeCents: number | null;
  retainedDiscount: RetainedDiscount | null;
}

const PAID_REASONS: Record<PaymentReceipt['billingReason'], true> = {
  subscription_create: true,
  subscription_cycle: true,
  subscription_update: true,
  purchase: true,
};
type PendingPeriod = { pendingReason: 'invoice_period_unproven' | 'period_mismatch' | 'catalog_mismatch' | 'upgrade_evidence_mismatch' | 'order_mismatch' | 'unsupported_billing_reason' | 'provider_owner_conflict' };

function validPeriod(period: PaymentPeriod, createdAt: string, upgrade: boolean): boolean {
  const start = Date.parse(period.startsAt);
  const end = Date.parse(period.endsAt);
  const at = Date.parse(createdAt);
  return Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(at) &&
    start < end && start <= at && (upgrade ? at <= end : at < end);
}

 
function isPaidPeriodInterval(subscription: { recurringInterval: string }): boolean {
  return subscription.recurringInterval === 'month' || subscription.recurringInterval === 'year';
}



async function bindVerifiedCustomer(admin: SupabaseClient, ownerId: string, customer: PolarCustomerIdentity) {
  if (!(await customerBelongsTo(admin, customer, ownerId))) throw new BillingUnresolved('provider_owner_conflict');
  const customerId = customer.id;
  const otherOwners = await ownersByColumn(admin, 'polar_customer_id', customerId);
  if (otherOwners.some((id) => id !== ownerId)) throw new BillingUnresolved('provider_owner_conflict');
  const { data: row, error } = await admin.from('billing_account')
    .select('polar_customer_id').eq('owner_id', ownerId).single();
  if (error) throw await ownerWriteFailure(admin, ownerId, error);
  if (row.polar_customer_id && row.polar_customer_id !== customerId) throw new BillingUnresolved('provider_owner_conflict');
  if (!row.polar_customer_id) {
    const { error: updateError } = await admin.from('billing_account')
      .update({ polar_customer_id: customerId }).eq('owner_id', ownerId).is('polar_customer_id', null);
    if (updateError) throw await ownerWriteFailure(admin, ownerId, updateError);
    const { data: bound, error: readError } = await admin.from('billing_account')
      .select('polar_customer_id').eq('owner_id', ownerId).single();
    if (readError) throw await ownerWriteFailure(admin, ownerId, readError);
    if (bound.polar_customer_id !== customerId) throw new BillingUnresolved('provider_owner_conflict');
  }
}

/** Top-up purchase: read-only. The checkout bind must already have happened; a purchase never writes billing_account. */
async function assertPurchaseCustomerBound(admin: SupabaseClient, ownerId: string, customer: PolarCustomerIdentity) {
  if (!(await customerBelongsTo(admin, customer, ownerId))) throw new BillingUnresolved('provider_owner_conflict');
  const otherOwners = await ownersByColumn(admin, 'polar_customer_id', customer.id);
  if (otherOwners.some((id) => id !== ownerId)) throw new BillingUnresolved('provider_owner_conflict');
  const { data: row, error } = await admin.from('billing_account')
    .select('polar_customer_id').eq('owner_id', ownerId).single();
  if (error) throw error;
  if (!row.polar_customer_id) throw new BillingUnresolved('customer_unbound');
  if (row.polar_customer_id !== customer.id) throw new BillingUnresolved('provider_owner_conflict');
}

/** Purchase orders take the read-only guard; subscription orders keep the verified customer bind. */
async function bindOrderCustomer(admin: SupabaseClient, ownerId: string, order: PolarOrder) {
  const customer = { id: order.customerId, externalId: order.customer.externalId };
  if (order.billingReason === 'purchase') return assertPurchaseCustomerBound(admin, ownerId, customer);
  return bindVerifiedCustomer(admin, ownerId, customer);
}

/** Expected identity of a discounted checkout this server created or is joining. The paid-webhook bind passes none:
 *  SQL admission then matches the paid order against the stored attempt (product, discount, net, generation). */
type DiscountedCheckoutExpectation = { productId: string; discountId: string; netCents: number };

function assertOwnedPromoCheckout(ownerId: string, checkout: PolarCheckout, expected?: DiscountedCheckoutExpectation): string {
  const attemptId = checkout.metadata.billingAttemptId;
  if (checkout.externalCustomerId !== ownerId || checkout.metadata.userId !== ownerId ||
      typeof attemptId !== 'string' || !UUID_RE.test(attemptId) ||
      !checkout.productId || !checkout.discountId || !checkout.url ||
      (expected && (checkout.productId !== expected.productId || checkout.discountId !== expected.discountId ||
        checkout.netAmount !== expected.netCents)) ||
      checkout.currency !== 'usd' || checkout.allowTrial !== false || checkout.allowDiscountCodes !== false) {
    throw new Error('provider_checkout_binding_mismatch');
  }
  return attemptId;
}

async function bindOwnedPromoCheckout(
  admin: SupabaseClient, ownerId: string, checkout: PolarCheckout, expected?: DiscountedCheckoutExpectation,
) {
  const attemptId = assertOwnedPromoCheckout(ownerId, checkout, expected);
  if (checkout.customerId) await bindVerifiedCustomer(admin, ownerId, await getPolarCustomer(checkout.customerId));
  const { error } = await admin.rpc('billing_bind_advanced_promo_checkout', {
    p_owner: ownerId, p_claim_id: attemptId, p_provider_checkout_id: checkout.id,
    p_customer_id: checkout.customerId, p_product_id: checkout.productId,
    p_discount_id: checkout.discountId, p_provider_expires_at: checkout.expiresAt.toISOString(),
  });
  if (error) throw await ownerWriteFailure(admin, ownerId, error);
}



type RetainedEvidence = { period: PaymentPeriod; evidenced: boolean; retained: RetainedDiscount | null | undefined };

async function retainedEvidence(admin: SupabaseClient, ownerId: string, orderId: string): Promise<RetainedEvidence | null> {
  const { data: evidence, error } = await admin.from('ai_accounting_evidence')
    .select('facts').eq('ref', `polar-paid:${orderId}`).eq('account_id', ownerId).eq('kind', 'paid_order').maybeSingle();
  if (error) throw error;
  const { data: deliveries, error: deliveryError } = await admin.from('webhook_events')
    .select('billing_receipt').eq('billing_order_id', orderId).eq('billing_receipt->>paid', 'true')
    .order('received_at', { ascending: true }).limit(1);
  if (deliveryError) throw deliveryError;
  const receipt = deliveries?.[0]?.billing_receipt as PaymentReceipt | undefined;
  const owned = receipt?.ownerId === ownerId ? receipt : undefined;
  const period = evidence ? evidence.facts.period as PaymentPeriod : owned?.period;
  if (!period) return null;
  // Immutable evidence is read first; the receipt is the second stored source. Either supplies terms only with the field.
  const retained = evidence && 'retainedDiscount' in evidence.facts ? evidence.facts.retainedDiscount as RetainedDiscount | null
    : owned && 'retainedDiscount' in owned ? owned.retainedDiscount : undefined;
  return { period, evidenced: evidence !== null, retained };
}

/** Polar's subscription discount reduced to what proration needs; absent or unsupported terms are not retained. */
type RetainedDiscount =
  | { discountId: string; type: 'percentage'; basisPoints: number }
  | { discountId: string; type: 'fixed'; amountCents: number };

function retainedDiscountOf(discount: PolarSubscription['discount']): RetainedDiscount | null {
  if (!discount) return null;
  if ('basisPoints' in discount) {
    return Number.isSafeInteger(discount.basisPoints) && discount.basisPoints >= 0 && discount.basisPoints <= 10_000
      ? { discountId: discount.id, type: 'percentage', basisPoints: discount.basisPoints } : null;
  }
  const usd = discount.amounts.usd;
  return Number.isSafeInteger(usd) && usd >= 0 ? { discountId: discount.id, type: 'fixed', amountCents: usd } : null;
}

/** Polar DiscountPercentage: polar_round(base x bp / 10000) per price. DiscountFixed: min(cap, base) for one price. */
function retainedDiscountCents(discount: RetainedDiscount, baseCents: number): number {
  return discount.type === 'percentage'
    ? Math.floor((2 * baseCents * discount.basisPoints + 10_000) / 20_000)
    : Math.min(discount.amountCents, baseCents);
}

function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  return value - floor === 0.5 ? floor + (floor % 2) : Math.round(value);
}

/** Polar prorates each side as round((list - allocation) x time remaining): credit = old, charge = new. */
function expectedUpgradeLines(oldCents: number, newCents: number, fraction: number, discount: RetainedDiscount | null) {
  const oldAllocation = discount ? retainedDiscountCents(discount, oldCents) : 0;
  const newAllocation = discount ? retainedDiscountCents(discount, newCents) : 0;
  return {
    credit: roundHalfEven((oldCents - oldAllocation) * fraction),
    charge: roundHalfEven((newCents - newAllocation) * fraction),
  };
}

/** A one-time top-up order: a purchase with no subscription whose product is a top-up slot of the catalog. */
async function isTopUpOrder(admin: SupabaseClient, order: PolarOrder): Promise<boolean> {
  if (order.billingReason !== 'purchase' || order.subscriptionId) return false;
  const prices = await readBillingCatalog(admin);
  return prices.some((row) => row.product_id === order.productId && isTopupSlot(row.slot));
}

function isTopupSlot(slot: string): slot is TopupSlot {
  return (TOPUP_SLOTS as readonly string[]).includes(slot);
}

/** A top-up has no subscription, period, promo or proration: one line at the top-up price, equal to the net. */
async function normalizePurchaseOrder(admin: SupabaseClient, ownerId: string, order: PolarOrder): Promise<PaymentReceipt | PendingPeriod> {
  if (!order.paid || !order.productId || order.customer.id !== order.customerId || order.currency !== 'usd' ||
      order.subscriptionId != null || order.subscription != null || order.discountId != null || order.discountAmount !== 0 ||
      (order.seats != null && order.seats !== 1)) {
    return { pendingReason: 'order_mismatch' };
  }
  const money = [order.subtotalAmount, order.discountAmount, order.netAmount, order.taxAmount, order.totalAmount];
  if (money.some((amount) => !Number.isSafeInteger(amount) || amount < 0) ||
      order.subtotalAmount - order.discountAmount !== order.netAmount || order.netAmount + order.taxAmount !== order.totalAmount) {
    return { pendingReason: 'order_mismatch' };
  }
  const prices = await readBillingCatalog(admin);
  const slot = prices.find((row) => row.product_id === order.productId && isTopupSlot(row.slot))?.slot;
  if (!slot || !isTopupSlot(slot)) return { pendingReason: 'catalog_mismatch' };
  if (order.subtotalAmount !== TOP_UP_SLOTS[slot].netCents) return { pendingReason: 'catalog_mismatch' };
  if (order.items.length !== 1 || order.items[0].proration || order.items[0].amount !== order.netAmount ||
      !prices.some((row) => row.slot === slot && row.product_id === order.productId && row.price_id === order.items[0].productPriceId)) {
    return { pendingReason: 'order_mismatch' };
  }
  return {
    ownerId, orderId: order.id, customerId: order.customerId, checkoutId: order.checkoutId,
    productId: order.productId, discountId: null, billingReason: 'purchase', currency: 'usd', paid: true,
    subtotalCents: order.subtotalAmount, discountCents: 0, netCents: order.netAmount, taxCents: order.taxAmount,
    totalCents: order.totalAmount, createdAt: order.createdAt.toISOString(), period: null,
    oldPriceId: null, newPriceId: null, upgradeCreditCents: null, upgradeChargeCents: null, retainedDiscount: null,
  };
}

/** Current nested period is accepted only while it positively contains this immutable invoice. */
async function normalizePaidOrder(admin: SupabaseClient, ownerId: string, order: PolarOrder): Promise<PaymentReceipt | PendingPeriod> {
  if (!Object.hasOwn(PAID_REASONS, order.billingReason)) return { pendingReason: 'unsupported_billing_reason' };
  const reason = order.billingReason as PaymentReceipt['billingReason'];
  if (reason === 'purchase') return normalizePurchaseOrder(admin, ownerId, order);
  if (!order.paid ||
      order.customer.id !== order.customerId ||
      !order.productId || !order.subscriptionId || order.currency !== 'usd' ||
      [order.subtotalAmount, order.discountAmount, order.netAmount, order.taxAmount, order.totalAmount]
        .some((amount) => !Number.isSafeInteger(amount) || amount < 0) ||
      order.subtotalAmount - order.discountAmount !== order.netAmount ||
      order.netAmount + order.taxAmount !== order.totalAmount || (order.seats != null && order.seats !== 1)) {
    return { pendingReason: 'order_mismatch' };
  }
  if (!(await customerBelongsTo(admin, { id: order.customer.id, externalId: order.customer.externalId }, ownerId))) {
    return { pendingReason: 'provider_owner_conflict' };
  }
  const createdAt = order.createdAt.toISOString();
  const upgrade = order.billingReason === 'subscription_update';
  const retained = await retainedEvidence(admin, ownerId, order.id);
  let period = retained?.period ?? null;
  if (!period && upgrade) {
     
    // containing it (half-open, so a slice boundary finds one row). Monthly keeps the inclusive monthly lookup.
    const { data: term, error: termError } = await admin.from('billing_yearly_terms')
      .select('term_start,term_end').eq('owner_id', ownerId).eq('subscription_id', order.subscriptionId)
      .lte('term_start', createdAt).gt('term_end', createdAt).maybeSingle();
    if (termError) throw termError;
    if (term) {
      const { data: slice, error: sliceError } = await admin.from('ai_budget_periods')
        .select('subscription_id,starts_at,ends_at').eq('account_id', ownerId)
        .eq('source_kind', 'paid_base').eq('resource', 'ai')
        .eq('subscription_id', order.subscriptionId).lte('starts_at', createdAt)
        .gt('ends_at', createdAt).maybeSingle();
      if (sliceError) throw sliceError;
      if (slice?.ends_at) period = { subscriptionId: order.subscriptionId, startsAt: term.term_start, endsAt: term.term_end };
    } else {
      const { data: base, error } = await admin.from('ai_budget_periods')
        .select('subscription_id,starts_at,ends_at').eq('account_id', ownerId)
        .eq('source_kind', 'paid_base').eq('resource', 'ai')
        .eq('subscription_id', order.subscriptionId).lte('starts_at', createdAt)
        .gte('ends_at', createdAt).maybeSingle();
      if (error) throw error;
      if (base?.ends_at) period = { subscriptionId: base.subscription_id, startsAt: base.starts_at, endsAt: base.ends_at };
    }
  }
  if (!period && !upgrade) {
    if (order.subscription) {
      // SDK OrderSubscription has no customerId/productId; those identities belong to its signed parent order.
      const subscription = order.subscription;
      if (subscription.id !== order.subscriptionId || !isPaidPeriodInterval(subscription) ||
          subscription.recurringIntervalCount !== 1 || subscription.currency !== 'usd') {
        return { pendingReason: 'invoice_period_unproven' };
      }
      period = { subscriptionId: subscription.id,
        startsAt: subscription.currentPeriodStart.toISOString(), endsAt: subscription.currentPeriodEnd.toISOString() };
    } else {
      const subscription = await getPolarSubscription(order.subscriptionId);
      if (subscription.id !== order.subscriptionId || subscription.customerId !== order.customerId ||
          subscription.productId !== order.productId || !isPaidPeriodInterval(subscription) ||
          subscription.recurringIntervalCount !== 1 || subscription.currency !== 'usd' ||
          !(await customerBelongsTo(admin, subscription.customer, ownerId))) {
        return { pendingReason: 'invoice_period_unproven' };
      }
      period = { subscriptionId: subscription.id,
        startsAt: subscription.currentPeriodStart.toISOString(), endsAt: subscription.currentPeriodEnd.toISOString() };
    }
  }
  if (!period) return { pendingReason: 'invoice_period_unproven' };
  if (period.subscriptionId !== order.subscriptionId || !validPeriod(period, createdAt, upgrade)) {
    return { pendingReason: 'period_mismatch' };
  }
  const prices = await readBillingCatalog(admin);
  // Actual proration fraction of the period still ahead at the invoice instant (Polar _calculate_time_proration).
  const fraction = Math.min(1, Math.max(0, (Date.parse(period.endsAt) - Date.parse(createdAt)) /
    (Date.parse(period.endsAt) - Date.parse(period.startsAt))));
  let oldPriceId: string | null = null;
  let newPriceId: string | null = null;
  let credit: number | null = null;
  let charge: number | null = null;
  let retainedDiscount: RetainedDiscount | null = null;
  if (!upgrade) {
    // Ordinary monthly order: the subtotal is the list price; any Polar discount only lowers net (policy lives in Polar).
    // A non-catalog product keeps the legacy mapping path in SQL, but a discounted one is never legacy.
    const list = prices.find((row) => row.product_id === order.productId && row.slot !== 'advanced_first_month_promo');
    if (list ? order.subtotalAmount !== list.net_amount_cents : order.discountId != null) {
      return { pendingReason: 'catalog_mismatch' };
    }
  } else {
    // No seats, promo, meters or unexplained lines. Actual amounts are never rounded here.
    if (order.discountAmount !== 0 || order.items.length !== 2 ||
        order.items.some((item) => !item.proration || !item.productPriceId ||
          !Number.isSafeInteger(item.amount) || !Number.isSafeInteger(item.taxAmount)) ||
        (order.items.reduce((sum, item) => sum + item.taxAmount, 0) !== order.taxAmount &&
          !order.items.every((item) => item.taxAmount === 0))) return { pendingReason: 'upgrade_evidence_mismatch' };
    // Lines are identified by their catalog price, never by sign or array position: a zero-valued line of a
    // 100 % discount matches either side, so the target price is resolved first and the other price is the old one.
    const newLine = order.items.find((item) => prices.some((row) => row.slot !== 'advanced_first_month_promo' &&
      row.product_id === order.productId && row.price_id === item.productPriceId));
    const oldLine = order.items.find((item) => item.productPriceId !== newLine?.productPriceId &&
      prices.some((row) => row.slot !== 'advanced_first_month_promo' && row.price_id === item.productPriceId));
    if (!oldLine || !newLine || oldLine.amount > 0 || newLine.amount < 0) {
      return { pendingReason: 'upgrade_evidence_mismatch' };
    }
    oldPriceId = oldLine.productPriceId;
    newPriceId = newLine.productPriceId;
    credit = -oldLine.amount;
    charge = newLine.amount;
    const oldList = prices.find((row) => row.price_id === oldPriceId && row.slot !== 'advanced_first_month_promo');
    const newList = prices.find((row) => row.price_id === newPriceId && row.slot !== 'advanced_first_month_promo');
    if (charge - credit !== order.netAmount || !oldList || !newList) {
      return { pendingReason: 'upgrade_evidence_mismatch' };
    }
    const linesMatch = (discount: RetainedDiscount | null) => {
      const expected = expectedUpgradeLines(oldList.net_amount_cents, newList.net_amount_cents, fraction, discount);
      return Math.abs(credit! - expected.credit) <= 1 && Math.abs(charge! - expected.charge) <= 1;
    };
    // Upgrade terms, in one ordered rule. (1) Stored terms, including an explicit authenticated null snapshot, are
    // authoritative and never re-read. (2) Absent terms, a null signed order discountId and lines that fit the undiscounted
    // proration take today's undiscounted path with zero provider reads. (3) Absent terms with a non-null signed discountId,
    // or with lines the undiscounted proration does not explain, read the authenticated subscription once; the paid evidence
    // then stays immutable and cannot acquire terms it never recorded.
    const known = retained?.retained;
    if (known !== undefined) {
      retainedDiscount = known;
    } else if (order.discountId != null || !linesMatch(null)) {
      const subscription = await getPolarSubscription(order.subscriptionId);
      if (subscription.id !== order.subscriptionId || subscription.currency !== 'usd') {
        return { pendingReason: 'upgrade_evidence_mismatch' };
      }
      retainedDiscount = subscription.discount ? retainedDiscountOf(subscription.discount) : null;
      if ((subscription.discount && !retainedDiscount) || (retained?.evidenced && retainedDiscount)) {
        return { pendingReason: 'upgrade_evidence_mismatch' };
      }
    }
    if ((order.discountId != null && order.discountId !== retainedDiscount?.discountId) || !linesMatch(retainedDiscount)) {
      return { pendingReason: 'upgrade_evidence_mismatch' };
    }
  }
  return {
    ownerId, orderId: order.id, customerId: order.customerId, checkoutId: order.checkoutId,
    productId: order.productId, discountId: order.discountId, billingReason: reason,
    currency: 'usd', paid: true, subtotalCents: order.subtotalAmount,
    discountCents: order.discountAmount, netCents: order.netAmount, taxCents: order.taxAmount,
    totalCents: order.totalAmount, createdAt, period, oldPriceId, newPriceId,
    upgradeCreditCents: credit, upgradeChargeCents: charge,
    retainedDiscount,
  };
}

/** The durable claim fences local finalization; terminal provider revocation is at-least-once. */
async function applyPendingProviderRevocation(
  admin: SupabaseClient, ownerId: string, subscriptionId: string,
): Promise<boolean> {
  let attemptToken: string | null = null;
  try {
    const { data: claim, error: claimError } = await admin.rpc('billing_claim_provider_revocation', {
      p_owner: ownerId, p_subscription_id: subscriptionId,
    });
    if (claimError) throw claimError;
    if (claim?.disposition === 'confirmed') return true;
    if (claim?.disposition === 'busy') return false;
    if (claim?.disposition !== 'claimed' || typeof claim.attemptToken !== 'string' ||
        typeof claim.customerId !== 'string') throw new Error('provider_revocation_claim_invalid');
    attemptToken = claim.attemptToken;
    const assertOwned = async (subscription: PolarSubscription) => {
      if (subscription.id !== subscriptionId || subscription.customerId !== claim.customerId ||
          subscription.customer.id !== claim.customerId ||
          !(await customerBelongsTo(admin, subscription.customer, ownerId))) {
        throw new Error('provider_owner_conflict');
      }
    };
    const terminal = (subscription: PolarSubscription) =>
      subscription.status === 'revoked' ||
      (subscription.status === 'canceled' &&
        (subscription.endedAt != null || !subscription.cancelAtPeriodEnd));
    let subscription = await getPolarSubscription(subscriptionId);
    await assertOwned(subscription);
    if (!terminal(subscription)) {
      try {
        subscription = await revokePolarSubscription(subscriptionId);
      } catch (error) {
        if (!(error instanceof AlreadyCanceledSubscription)) throw error;
        // Resolve a duplicate/ambiguous call against actual owned terminal state.
        subscription = await getPolarSubscription(subscriptionId);
      }
      await assertOwned(subscription);
    }
    if (!terminal(subscription)) throw new Error('provider_revocation_unconfirmed');
    const { data: result, error: finalizeError } = await admin.rpc('billing_finalize_provider_revocation', {
      p_owner: ownerId, p_subscription_id: subscriptionId, p_attempt_token: attemptToken,
      p_evidence: {
        subscriptionId: subscription.id, customerId: subscription.customerId,
        externalCustomerId: subscription.customer.externalId, status: subscription.status,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd, endedAt: toIso(subscription.endedAt),
        modifiedAt: toIso(subscription.modifiedAt ?? subscription.createdAt),
      },
    });
    if (finalizeError) throw finalizeError;
    if (result?.disposition !== 'confirmed') throw new Error('provider_revocation_finalize_invalid');
    return true;
  } catch {
    // Financial refund completion is independent. Failed/crashed work remains discoverable.
    logError('billing-sync', 'provider_revocation_pending', 'provider_or_projection_unavailable', { userId: ownerId });
    if (attemptToken) {
      await admin.rpc('billing_release_provider_revocation', {
        p_owner: ownerId, p_subscription_id: subscriptionId, p_attempt_token: attemptToken,
      }).then(() => {}, () => {});
    }
    return false;
  }
}

/** A full original order refund revokes its dependent grant chain; extra cash refunds are separate. */
async function applyConfirmedOrderRefund(
  admin: SupabaseClient, userId: string, order: PolarOrder, deliveryId: string, refund?: PolarRefund,
): Promise<ApplyResult> {
  // A zero-money order (100 % code) has nothing to return: no revocation and no grant change.
  if (order.netAmount === 0 && order.taxAmount === 0 && order.currency === 'usd' &&
      (refund ? refund.amount === 0 && refund.taxAmount === 0 : order.refundedAmount === 0 && order.refundedTaxAmount === 0)) {
    return { applied: false, reason: 'no_money_refunded', userId };
  }
  const topUp = await isTopUpOrder(admin, order);
  if ((!topUp && !order.subscriptionId) || !Number.isSafeInteger(order.netAmount) || order.netAmount <= 0 ||
      !Number.isSafeInteger(order.taxAmount) || order.taxAmount < 0 || order.currency !== 'usd') {
    return { applied: false, reason: 'reconciliation_pending', userId };
  }
  const modifiedAt = toIso(refund ? refund.modifiedAt : order.modifiedAt);
  const confirmed = refund
    ? refund.status === 'succeeded' && refund.amount === order.netAmount && refund.taxAmount === order.taxAmount
    : order.refundedAmount === order.netAmount && order.refundedTaxAmount === order.taxAmount;
  if (!confirmed || !modifiedAt) return { applied: false, reason: 'reconciliation_pending', userId };
  // An update order has no paid_base: the revoker expires only that order's own paid_delta rows.
  const { data: hold, error: holdError } = await admin.from('ai_paid_refund_holds')
    .select('hold_id').eq('account_id', userId).eq('first_order_id', order.id)
    .in('state', ['held', 'unknown']).maybeSingle();
  if (holdError) throw holdError;
  const { data: result, error } = await admin.rpc('billing_record_refund_outcome', {
    p_owner: userId, p_order_id: order.id, p_delivery_id: deliveryId,
    p_customer_id: order.customerId, p_subscription_id: order.subscriptionId,
    p_billing_reason: order.billingReason ?? null,
    p_refund_receipt_id: refund?.id ?? `polar-order-observation:${order.id}:${modifiedAt}:${order.refundedAmount}`,
    p_refunded_cents: order.netAmount, p_provider_modified_at: modifiedAt,
    p_hold_id: hold?.hold_id ?? null, p_outcome: 'confirmed_refund',
  });
  if (error) throw await ownerWriteFailure(admin, userId, error);
  if (result?.providerRevocationSubscriptionId) {
    await applyPendingProviderRevocation(admin, userId, result.providerRevocationSubscriptionId);
  }
  return result?.disposition === 'replay' ? { applied: false, reason: 'duplicate', userId } : { applied: true, userId };
}

/** Zero refunded money is never no-refund evidence; a correlated terminal SDK operation is required. */
async function applyVerifiedRefundEvent(admin: SupabaseClient, evt: PolarWebhookEvent): Promise<ApplyResult> {
  const refund = evt.data as unknown as PolarRefund;
  if (!refund.orderId || !refund.id) return { applied: false, reason: 'reconciliation_pending' };
  const { error: retainError } = await admin.from('webhook_events')
    .update({ billing_order_id: refund.orderId, billing_receipt: { kind: 'refund', refundId: refund.id, orderId: refund.orderId } })
    .eq('event_id', evt.id).is('billing_receipt', null);
  if (retainError) throw retainError;
   
  if (refund.status !== 'succeeded' && refund.status !== 'failed' && refund.status !== 'canceled' &&
      await refundTerminalApplied(admin, refund.id)) {
    return { applied: false, reason: 'duplicate' };
  }
  const order = await getPolarOrder(refund.orderId);
  const resolution = await resolveOwner(admin, order as unknown as Record<string, unknown>, true);
  if (resolution.ownerId === null) throw unownedError(resolution);
  const userId = resolution.ownerId;
  await requireLiveOwner(admin, userId);
  if (order.id !== refund.orderId || !order.customer || order.customer.id !== refund.customerId ||
      (order.subscriptionId ?? null) !== (refund.subscriptionId ?? null) ||
      refund.currency !== 'usd') {
    return { applied: false, reason: 'reconciliation_pending', userId };
  }
  await bindOrderCustomer(admin, userId, order);
  if (refund.status === 'succeeded') return applyConfirmedOrderRefund(admin, userId, order, evt.id, refund);
  const holdId = str(refund.metadata.billingRefundHoldId);
  const modifiedAt = toIso(refund.modifiedAt);
  if ((refund.status !== 'failed' && refund.status !== 'canceled') || !holdId || !modifiedAt ||
      !order.subscriptionId || order.currency !== 'usd' || !Number.isSafeInteger(order.netAmount) ||
      order.netAmount <= 0 || refund.amount !== order.netAmount) {
    return { applied: false, reason: 'reconciliation_pending', userId };
  }
  const { data: hold, error: holdError } = await admin.from('ai_paid_refund_holds')
    .select('hold_id,state').eq('account_id', userId).eq('first_order_id', order.id)
    .eq('hold_id', holdId).maybeSingle();
  if (holdError) throw holdError;
  if (hold?.state === 'revoked') return { applied: false, reason: 'revoked', userId };
  if (!hold || order.refundedAmount !== 0 || order.refundedTaxAmount !== 0) {
    return { applied: false, reason: 'reconciliation_pending', userId };
  }
  const receipts = await listOrderRefunds(order.id);
  const terminal = receipts.find((receipt) => receipt.id === refund.id);
  if (!terminal || terminal.status !== refund.status || terminal.amount !== refund.amount ||
      terminal.metadata.billingRefundHoldId !== holdId || toIso(terminal.modifiedAt) !== modifiedAt ||
      receipts.some((receipt) => receipt.customerId !== order.customerId ||
        receipt.subscriptionId !== order.subscriptionId || receipt.currency !== 'usd' ||
        (receipt.status !== 'failed' && receipt.status !== 'canceled'))) {
    return { applied: false, reason: 'reconciliation_pending', userId };
  }
  const { data: result, error } = await admin.rpc('billing_record_refund_outcome', {
    p_owner: userId, p_order_id: order.id, p_delivery_id: evt.id, p_customer_id: order.customerId,
    p_subscription_id: order.subscriptionId, p_refund_receipt_id: terminal.id,
    p_billing_reason: order.billingReason ?? null,
    p_refunded_cents: 0, p_provider_modified_at: modifiedAt,
    p_hold_id: holdId, p_outcome: 'confirmed_no_refund',
  });
  if (error) throw await ownerWriteFailure(admin, userId, error);
  return result?.disposition === 'replay' ? { applied: false, reason: 'duplicate', userId } : { applied: true, userId };
}

/** A refused paid event: thrown as a data problem, so applyEvent records the reason on the claim and logs it once. */
function refusePaidEvent(reason: UnresolvedReason): never {
  throw new BillingUnresolved(reason);
}

/** Caller is the verified Webhooks parser or an owned authenticated SDK reader only. */
async function applyVerifiedOrderEvent(admin: SupabaseClient, evt: PolarWebhookEvent): Promise<ApplyResult> {
  const orderId = str(field(evt.data, 'id'));
  if (!orderId) return refusePaidEvent('order_id_missing');
  const { error: retainIdError } = await admin.from('webhook_events')
    .update({ billing_order_id: orderId }).eq('event_id', evt.id);
  if (retainIdError) throw retainIdError;
  const resolution = await resolveOwner(admin, evt.data, true);
  if (resolution.ownerId === null) throw unownedError(resolution);
  const userId = resolution.ownerId;
  await requireLiveOwner(admin, userId);
  // Signed payload owns the first contemporaneous period. Do not replace it with a late projection.
  // SDK models provide camelCase Dates; raw normalized test fixtures use the same verified seam.
  const order = evt.data as unknown as PolarOrder;
  if (!order.customer || order.customer.id !== order.customerId) {
    return refusePaidEvent('customer_mismatch');
  }
  await bindOrderCustomer(admin, userId, order);
  if (evt.type === 'order.refunded') {
    return applyConfirmedOrderRefund(admin, userId, order, evt.id);
  }
  if (!order.paid) return refusePaidEvent('order_unpaid');
  await ensureBillingCatalog();
  const receipt = await normalizePaidOrder(admin, userId, order);
  if ('pendingReason' in receipt) throw new BillingUnresolved(receipt.pendingReason);
  const { data: claim, error: claimError } = await admin.from('webhook_events')
    .select('billing_receipt').eq('event_id', evt.id).single();
  if (claimError) throw claimError;
  if (!claim.billing_receipt) {
    const { error: retainError } = await admin.from('webhook_events')
      .update({ billing_receipt: receipt }).eq('event_id', evt.id).is('billing_receipt', null);
    if (retainError) throw retainError;
  }
  if (receipt.billingReason === 'subscription_create' || receipt.billingReason === 'purchase') {
    if (!receipt.checkoutId) return refusePaidEvent('checkout_missing');
    const checkout = await getPolarCheckout(receipt.checkoutId);
    if (checkout.externalCustomerId !== userId || checkout.metadata.userId !== userId ||
        checkout.customerId !== receipt.customerId || checkout.productId !== receipt.productId ||
        checkout.discountId !== receipt.discountId) {
      return refusePaidEvent('checkout_mismatch');
    }
    // A payment may beat the local create response/bind. The actual owned SDK metadata is authority.
    if (checkout.metadata.billingAttemptId) await bindOwnedPromoCheckout(admin, userId, checkout);
  }
  const { data: result, error } = await admin.rpc('billing_record_paid_order', {
    p_owner: userId, p_order_id: receipt.orderId, p_delivery_id: evt.id,
    p_customer_id: receipt.customerId, p_checkout_id: receipt.checkoutId,
    p_product_id: receipt.productId, p_discount_id: receipt.discountId,
    p_billing_reason: receipt.billingReason, p_subtotal_cents: receipt.subtotalCents,
    p_discount_cents: receipt.discountCents, p_net_cents: receipt.netCents,
    p_tax_cents: receipt.taxCents, p_total_cents: receipt.totalCents,
    p_order_created_at: receipt.createdAt, p_subscription_id: receipt.period?.subscriptionId ?? null,
    p_period_start: receipt.period?.startsAt ?? null, p_period_end: receipt.period?.endsAt ?? null,
    p_old_price_id: receipt.oldPriceId, p_new_price_id: receipt.newPriceId,
    p_upgrade_credit_cents: receipt.upgradeCreditCents, p_upgrade_charge_cents: receipt.upgradeChargeCents,
    p_retained_discount: receipt.retainedDiscount,
  });
  if (error?.message === 'topup_plan_inactive') return refusePaidEvent('topup_plan_inactive');
  if (error) throw await ownerWriteFailure(admin, userId, error);
  if (result?.disposition === 'revoked') return { applied: false, reason: 'revoked', userId };
  if (result?.disposition === 'replay') return { applied: false, reason: 'duplicate', userId };
  if (result?.disposition !== 'applied') throw new Error('payment_result_invalid');
  return { applied: true, userId };
}

export type MonthlyCheckoutResult =
  | { disposition: 'checkout'; checkoutId: string; url: string }
  | { disposition: 'reconciliation_pending' };

 
export class PlanRefusal extends Error {
  constructor(readonly code: string, readonly status: number = PLAN_REFUSAL_STATUS[code] ?? 409) {
    super(code);
    this.name = 'PlanRefusal';
  }
}
const PLAN_REFUSAL_STATUS: Record<string, number> = {
  yearly_not_available: 409, subscription_unresolved: 409, subscription_past_due: 409, subscription_canceling: 409,
  free_period_upgrade_blocked: 409, plan_change_blocked: 409, plan_change_busy: 409, paid_subscription_required: 409,
  payment_failed: 402, plan_change_invalid: 422, plan_change_unavailable: 503, provider_unconfirmed: 502,
};

/** The one owner-verified live read of a mutation: a throw, a failed Polar read or an unknown owner fails closed. */
async function readLiveSubscription(admin: SupabaseClient, ownerId: string): Promise<PolarSubscription | null> {
  try {
    return await readOwnedProviderSubscription(admin, ownerId);
  } catch {
    throw new PlanRefusal('subscription_unresolved');
  }
}

/** The welcome-claim reservation (billing_reserve_advanced_promo). Attempt-bearing results carry the attempt. */
type WelcomeReserve =
  | { disposition: 'already_consumed' | 'not_eligible' }
  | {
    disposition: 'elected_creator' | 'join_existing' | 'reconciliation_pending';
    attemptId: string; checkoutId: string | null; customerId: string | null;
    productId: string; discountId: string; expectedNetCents: number | null;
  };
type AttemptReserve = Extract<WelcomeReserve, { attemptId: string }>;

type DiscountTarget = DiscountedCheckoutExpectation;

function openCheckout(checkout: PolarCheckout): MonthlyCheckoutResult {
  return { disposition: 'checkout', checkoutId: checkout.id, url: checkout.url };
}

/** The intro discount is attached only after its server-side proof; an unproven id is never reserved. */
async function introTarget(productId: string): Promise<{ discountId: string; basisPoints: number }> {
  const discountId = introDiscountId();
  if (!discountId) throw new Error('product_not_configured');
  if (!proveIntroDiscount(await getPolarDiscount(discountId), discountId, productId)) throw new Error('product_not_configured');
  return { discountId, basisPoints: 5000 };
}

/** A founder code is resolved server-side by its Polar discount; a provider failure never falls back to the intro. */
async function codeTarget(code: string, plan: PlanTier): Promise<{ discountId: string; basisPoints: number }> {
  let result: PromoCodeResult;
  try {
    result = await findPromoCodeDiscount(code);
  } catch {
    throw new Error('promo_code_unavailable');
  }
  if (!result.valid || !result.plans.includes(plan)) throw new Error('promo_code_invalid');
  return { discountId: result.discountId, basisPoints: result.basisPoints };
}

export async function startCheckout(
  admin: SupabaseClient, ownerId: string, plan: PlanTier, interval: 'month' | 'year', successUrl: string, promoCode?: string,
): Promise<MonthlyCheckoutResult> {
  if (plan === 'advanced') throw new PlanRefusal('plan_unavailable', 400);
   
  if (interval === 'year') {
    if (promoCode !== undefined) throw new Error('promo_code_invalid');
    return startYearlyCheckout(admin, ownerId, plan, successUrl);
  }
  await ensureBillingCatalog();
  const live = await readLiveSubscription(admin, ownerId);
  if (live && (live.status === 'past_due' || live.status === 'paused')) throw new PlanRefusal('subscription_past_due');
  const catalog = await readBillingCatalog(admin);
  const monthly = newestCatalogSlot(catalog, monthlySlotForPlan(plan));
  const productId = productIdForSlot(monthlySlotForPlan(plan));
  if (!productId || monthly?.product_id !== productId) throw new Error('product_unmapped');
   
  await claimBuyerPolarCustomers(admin, ownerId);
  const listCents = monthly.net_amount_cents;
  // An unset, expired or unreadable intro is full price, never a 5xx. A live attempt is joined only while it stays open for this target.
  const target = promoCode === undefined ? await introTarget(productId).catch(() => null) : await codeTarget(promoCode, plan);
  if (!target) {
    const live = await readLiveAttempt(admin, ownerId);
    if (live) {
      const joined = await joinLiveCheckout(admin, ownerId, live, { productId, discountId: introDiscountId() ?? '', netCents: listCents });
      if (joined) return joined;
    }
    return fullPriceCheckout(admin, ownerId, productId, successUrl, listCents);
  }
  const netCents = expectedNetCents(listCents, { basisPoints: target.basisPoints });
  const discount = { productId, discountId: target.discountId, netCents };
  const operation = randomUUID();
  const intro = promoCode === undefined;
  let claim = await reserveAdvancedPromo(admin, ownerId, operation, discount, intro, monthly.generation);
  if (claim.disposition === 'join_existing') {
    const joined = await joinLiveCheckout(admin, ownerId, claim, discount);
    if (joined) return joined;
    // The abandoned attempt is superseded: this request elects a fresh one; a concurrent request that took it is refused.
    claim = await reserveAdvancedPromo(admin, ownerId, operation, discount, intro, monthly.generation);
    if (claim.disposition === 'join_existing') throw new Error('checkout_in_progress');
  }
  if (claim.disposition === 'elected_creator') return createDiscountedCheckout(admin, ownerId, claim, operation, successUrl, discount);
  if (claim.disposition === 'reconciliation_pending') return { disposition: 'reconciliation_pending' };
  // A code is never dropped and never falls back to the intro. The intro falls back to today's full-price checkout.
  if (promoCode !== undefined) throw new Error('promo_code_invalid');
  return fullPriceCheckout(admin, ownerId, productId, successUrl, listCents);
}

/** The ordinary monthly checkout at the catalog net, with no discount. */
async function fullPriceCheckout(
  admin: SupabaseClient, ownerId: string, productId: string, successUrl: string, listCents: number,
): Promise<MonthlyCheckoutResult> {
  const checkout = await createCheckoutUrl({ ownerId, productId, successUrl, netCents: listCents });
  if (checkout.customerId) await bindVerifiedCustomer(admin, ownerId, await getPolarCustomer(checkout.customerId));
  return openCheckout(checkout);
}

/** The owner's one live attempt (reserved, creating or bound), read the way the reserve's live-attempt check reads it. */
async function readLiveAttempt(admin: SupabaseClient, ownerId: string): Promise<AttemptReserve | null> {
  const { data, error } = await admin.from('billing_pro_promo_attempts')
    .select('attempt_id,checkout_id,customer_id,product_id,discount_id,expected_net_cents')
    .eq('owner_id', ownerId).in('state', ['reserved', 'creating', 'bound']).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return {
    disposition: 'join_existing', attemptId: data.attempt_id, checkoutId: data.checkout_id, customerId: data.customer_id,
    productId: data.product_id, discountId: data.discount_id, expectedNetCents: data.expected_net_cents,
  };
}

/** One reserve call. A live attempt answers join_existing; otherwise this request elects a fresh attempt. */
async function reserveAdvancedPromo(
  admin: SupabaseClient, ownerId: string, operation: string, target: DiscountTarget, intro: boolean, generation: number,
): Promise<WelcomeReserve> {
  const { data, error } = await admin.rpc('billing_reserve_advanced_promo', {
    p_owner: ownerId, p_request_id: randomUUID(), p_create_operation_id: operation,
    p_product_id: target.productId, p_discount_id: target.discountId, p_expected_net_cents: target.netCents,
    p_intro: intro, p_catalog_generation: generation,
  });
  if (error) throw await ownerWriteFailure(admin, ownerId, error);
  return data as WelcomeReserve;
}



async function joinLiveCheckout(
  admin: SupabaseClient, ownerId: string, claim: AttemptReserve, target: DiscountTarget,
): Promise<MonthlyCheckoutResult | null> {
  const checkout = claim.checkoutId
    ? await getPolarCheckout(claim.checkoutId)
    : await findOwnedPromoCheckout(ownerId, claim.productId, claim.attemptId);
  if (checkout && (checkout.status === 'confirmed' || checkout.status === 'succeeded')) return { disposition: 'reconciliation_pending' };
  const sameTarget = claim.productId === target.productId && claim.discountId === target.discountId;
  if (checkout && sameTarget && checkout.status === 'open' && checkout.expiresAt.getTime() > Date.now()) {
    const expectation: DiscountedCheckoutExpectation = {
      productId: claim.productId, discountId: claim.discountId,
      netCents: claim.expectedNetCents ?? BILLING_NET_CENTS.advancedPromo,
    };
    assertOwnedPromoCheckout(ownerId, checkout, expectation);
    await bindOwnedPromoCheckout(admin, ownerId, checkout, expectation);
    return openCheckout(checkout);
  }
  const { data, error } = await admin.rpc('billing_supersede_advanced_promo_attempt', { p_owner: ownerId, p_claim_id: claim.attemptId });
  if (error) throw await ownerWriteFailure(admin, ownerId, error);
  // A create still in flight is not abandoned: its owner is answered pending, never a second create beside it.
  return data.disposition === 'in_flight' ? { disposition: 'reconciliation_pending' } : null;
}

async function createDiscountedCheckout(
  admin: SupabaseClient, ownerId: string, claim: AttemptReserve, operation: string,
  successUrl: string, target: DiscountTarget,
): Promise<MonthlyCheckoutResult> {
  const { data: start, error: startError } = await admin.rpc('billing_start_advanced_promo_checkout', {
    p_owner: ownerId, p_claim_id: claim.attemptId, p_create_operation_id: operation,
  });
  if (startError) throw await ownerWriteFailure(admin, ownerId, startError);
  if (start.disposition !== 'creation_started') return { disposition: 'reconciliation_pending' };
  const checkout = await createCheckoutUrl({
    ownerId, productId: target.productId, successUrl, netCents: target.netCents,
    discountId: target.discountId, attemptId: claim.attemptId,
  });
   
  await bindOwnedPromoCheckout(admin, ownerId, checkout, target);
  return openCheckout(checkout);
}
 
export async function startYearlyCheckout(
  admin: SupabaseClient, ownerId: string, plan: PlanTier, successUrl: string,
): Promise<MonthlyCheckoutResult> {
  await ensureBillingCatalog();
  const live = await readLiveSubscription(admin, ownerId);
  if (live && (live.status === 'past_due' || live.status === 'paused')) throw new PlanRefusal('subscription_past_due');
  const sku: PlanSku = { tier: plan, interval: 'year' };
  const slot = skuSlot(sku);
  const catalog = await readBillingCatalog(admin);
  const productId = productIdForSlot(slot);
  if (!productId || newestCatalogSlot(catalog, slot)?.product_id !== productId) throw new Error('product_unmapped');
  await claimBuyerPolarCustomers(admin, ownerId);
  const checkout = await createCheckoutUrl({ ownerId, productId, successUrl, netCents: netCentsForSku(sku) });
  if (checkout.customerId) await bindVerifiedCustomer(admin, ownerId, await getPolarCustomer(checkout.customerId));
  return { disposition: 'checkout', checkoutId: checkout.id, url: checkout.url };
}

 
export const DASHBOARD_LIVE_READ_MS = 3_000;

/** Dashboard layout read, fail-soft: a throw, a stalled read or the deadline is the explicit unknown state. */
export async function readDashboardSubscription(
  admin: SupabaseClient, ownerId: string,
): Promise<{ state: 'known'; subscription: PolarSubscription | null } | { state: 'unknown' }> {
  const controller = new AbortController();
  const { promise: deadline, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    controller.abort();
    reject(new Error('dashboard_live_read_deadline'));
  }, DASHBOARD_LIVE_READ_MS);
  try {
    const subscription = await Promise.race([readOwnedProviderSubscription(admin, ownerId, controller.signal), deadline]);
    return { state: 'known', subscription };
  } catch {
    return { state: 'unknown' };
  } finally {
    clearTimeout(timer);
  }
}

 
export async function startTopupCheckout(
  admin: SupabaseClient, ownerId: string, pack: TopUpPack, successUrl: string, returnUrl: string,
): Promise<{ disposition: 'checkout'; checkoutId: string; url: string }> {
  await ensureBillingCatalog();
  const slot = TOP_UP_SLOT_FOR_PACK[pack];
  const row = newestCatalogSlot(await readBillingCatalog(admin), slot);
  const productId = productIdForSlot(slot);
  if (!productId || row?.product_id !== productId) throw new Error('product_unmapped');
   
  await claimBuyerPolarCustomers(admin, ownerId);
  const checkout = await createCheckoutUrl({
    ownerId, productId, successUrl, returnUrl, netCents: TOP_UP_SLOTS[slot].netCents,
  });
  if (checkout.customerId) await bindVerifiedCustomer(admin, ownerId, await getPolarCustomer(checkout.customerId));
  return { disposition: 'checkout', checkoutId: checkout.id, url: checkout.url };
}

const TOP_UP_SLOT_FOR_PACK = { 400: 'topup_400', 1000: 'topup_1000', 2000: 'topup_2000' } as const;

/** Select the canonical funded chain, not a subscription webhook's potentially missing/stale projection. */
export async function readOwnedProviderSubscription(
  admin: SupabaseClient, ownerId: string, signal?: AbortSignal,
): Promise<PolarSubscription | null> {
  const { data: row, error } = await admin.from('billing_account')
    .select('polar_subscription_id,polar_customer_id').eq('owner_id', ownerId).single();
  if (error) throw error;
  const entitlement = await readEffectiveEntitlement(admin, ownerId);
  let subscriptionId = row.polar_subscription_id;
  let customerId = row.polar_customer_id;
  if (entitlement.source === 'legacy_paid_period' && entitlement.legacyProof) {
    subscriptionId = entitlement.legacyProof.subscriptionId;
    customerId = entitlement.legacyProof.customerId;
  } else if (entitlement.source === 'user_paid_v2') {
    const { data: base, error: baseError } = await admin.from('ai_budget_periods')
      .select('subscription_id,evidence_ref').eq('account_id', ownerId).eq('resource', 'ai')
      .eq('source_kind', 'paid_base').in('id', entitlement.grantIds).single();
    if (baseError) throw baseError;
    const { data: proof, error: proofError } = await admin.from('ai_accounting_evidence')
      .select('facts').eq('account_id', ownerId).eq('ref', base.evidence_ref).eq('kind', 'paid_order').single();
    if (proofError) throw proofError;
    subscriptionId = base.subscription_id;
    customerId = proof.facts.customerId;
  }
  if (!subscriptionId) return null;
  if (!customerId) throw new Error('provider_linkage_pending');
  const subscription = await getPolarSubscription(subscriptionId, signal);
  if (subscription.id !== subscriptionId || subscription.customerId !== customerId ||
      subscription.customer.id !== customerId ||
      !(await customerBelongsTo(admin, subscription.customer, ownerId))) {
    throw new BillingUnresolved('provider_owner_conflict');
  }
  return subscription;
}
 
export async function readOwnedSubscription(
  admin: SupabaseClient, ownerId: string, subscriptionId: string,
): Promise<PolarSubscription> {
  const subscription = await getPolarSubscription(subscriptionId);
  if (subscription.id !== subscriptionId || subscription.customerId !== subscription.customer.id ||
      !(await customerBelongsTo(admin, subscription.customer, ownerId))) {
    throw new BillingUnresolved('provider_owner_conflict');
  }
  return subscription;
}

const NOTICE_PLAN_NAME: Record<PlanTier, string> = {
  starter: 'Starter', pro: 'Pro', advanced: 'Advanced', ultra_4k: 'Ultra 4k', ultra_10k: 'Ultra 10k',
  ultra_20k: 'Ultra 20k', ultra_50k: 'Ultra 50k', ultra_100k: 'Ultra 100k',
};

 
async function describeNoticeProduct(admin: SupabaseClient, productId: string): Promise<NoticeProduct | null> {
  const rows = await readBillingCatalog(admin);
  const sku = classifyCatalogProduct(rows, productId);
  const row = rows.find((candidate) => candidate.product_id === productId && candidate.slot !== 'advanced_first_month_promo');
  if (!sku || !row) return null;
  return { planName: NOTICE_PLAN_NAME[sku.tier], amountCents: row.net_amount_cents };
}

export type MonthlyPlanChangeResult = { disposition: 'invoice_pending' | 'next_period'; periodEnd: string };

export type PlanChangeResult =
  | { disposition: 'invoice_pending' | 'next_period'; periodEnd: string }
  | { disposition: 'already_current' }
  | { disposition: 'kept' };



function providerRefusal(error: unknown): PlanRefusal {
  if (error instanceof PaymentFailed || error instanceof PaymentActionRequired) return new PlanRefusal('payment_failed');
  if (error instanceof AlreadyCanceledSubscription || error instanceof PaymentNotReady) return new PlanRefusal('plan_change_blocked');
  if (error instanceof SubscriptionLocked) return new PlanRefusal('plan_change_busy');
  if (error instanceof RequestTimeoutError || error instanceof ConnectionError || error instanceof RequestAbortedError ||
      error instanceof ResponseValidationError) return new PlanRefusal('provider_unconfirmed');
  if (error instanceof PolarError) {
    if (error.statusCode === 403) return new PlanRefusal('plan_change_blocked');
    if (error.statusCode === 409) return new PlanRefusal('plan_change_busy');
    if (error.statusCode === 422) return new PlanRefusal('plan_change_invalid');
  }
  return new PlanRefusal('provider_unconfirmed');
}

async function callProvider<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw providerRefusal(error);
  }
}

 
async function currentPeriodBounds(
  admin: SupabaseClient, ownerId: string, subscription: PolarSubscription, interval: 'month' | 'year',
): Promise<{ startsAt: string; endsAt: string }> {
  if (interval === 'month') {
    return { startsAt: subscription.currentPeriodStart.toISOString(), endsAt: subscription.currentPeriodEnd.toISOString() };
  }
  const now = new Date().toISOString();
  const { data: slice, error } = await admin.from('ai_budget_periods').select('starts_at,ends_at')
    .eq('account_id', ownerId).eq('subscription_id', subscription.id).eq('source_kind', 'paid_base').eq('resource', 'ai')
    .lte('starts_at', now).gt('ends_at', now).maybeSingle();
  if (error) throw error;
  if (!slice) throw new PlanRefusal('plan_change_unavailable', 503);
  return { startsAt: slice.starts_at, endsAt: slice.ends_at };
}

/** Funded tier of the live period: the top-ranked tier of the base and its upgrade deltas (SQL funded_rank twin). */
async function fundedTierOf(
  admin: SupabaseClient, ownerId: string, subscription: PolarSubscription, interval: 'month' | 'year',
): Promise<PlanTier> {
  const bounds = await currentPeriodBounds(admin, ownerId, subscription, interval);
  const { data: sources, error: sourceError } = await admin.from('ai_budget_periods')
    .select('id,resource,tier,order_id,subscription_id,starts_at,ends_at,retired_at,revoked_at,refund_hold_id,status')
    .eq('account_id', ownerId).eq('subscription_id', subscription.id).eq('source_kind', 'paid_base')
    .eq('starts_at', bounds.startsAt).eq('ends_at', bounds.endsAt);
  if (sourceError) throw sourceError;
  const now = Date.now();
  if (sources?.length !== 3 || !['ai', 'publishing', 'api_reply'].every((resource) =>
      sources.some((source) => source.resource === resource)) ||
      sources.some((source) => source.status !== 'active' || source.retired_at || source.revoked_at ||
        source.refund_hold_id || Date.parse(source.starts_at) > now || Date.parse(source.ends_at) <= now)) {
    throw new PlanRefusal('plan_change_unavailable', 503);
  }
  const { data: delta, error: deltaError } = await admin.from('ai_budget_periods')
    .select('tier').eq('account_id', ownerId).eq('subscription_id', subscription.id)
    .eq('source_kind', 'paid_delta').eq('starts_at', bounds.startsAt)
    .is('retired_at', null).is('revoked_at', null);
  if (deltaError) throw deltaError;
  let top: PlanTier | null = null;
  for (const tier of [sources[0].tier, ...(delta ?? []).map((row) => row.tier)]) {
    const rank = billingTierRank(tier);
    if (rank === null) throw new PlanRefusal('plan_change_unavailable', 503);
    if (top === null || rank > billingTierRank(top)!) top = tier as PlanTier;
  }
  return top!;
}



async function periodIsFree(
  admin: SupabaseClient, ownerId: string, subscription: PolarSubscription, interval: 'month' | 'year',
): Promise<boolean> {
  if (interval === 'year') {
    const now = new Date().toISOString();
    const { data: term, error: termError } = await admin.from('billing_yearly_terms').select('base_order_id')
      .eq('owner_id', ownerId).eq('subscription_id', subscription.id).lte('term_start', now).gt('term_end', now).maybeSingle();
    if (termError) throw termError;
    if (!term) throw new PlanRefusal('plan_change_unavailable', 503);
    const { data: order, error: orderError } = await admin.from('ai_accounting_evidence').select('facts')
      .eq('account_id', ownerId).eq('kind', 'paid_order').eq('facts->>orderId', term.base_order_id).maybeSingle();
    if (orderError) throw orderError;
    if (!order) throw new PlanRefusal('plan_change_unavailable', 503);
     
    return false;
  }
  const { data: base, error } = await admin.from('ai_budget_periods').select('evidence_ref')
    .eq('account_id', ownerId).eq('subscription_id', subscription.id).eq('source_kind', 'paid_base').eq('resource', 'ai')
    .eq('starts_at', subscription.currentPeriodStart.toISOString()).maybeSingle();
  if (error) throw error;
  if (!base?.evidence_ref) return false;
  const { data: proof, error: proofError } = await admin.from('ai_accounting_evidence').select('facts')
    .eq('account_id', ownerId).eq('ref', base.evidence_ref).eq('kind', 'paid_order').maybeSingle();
  if (proofError) throw proofError;
  return Number(proof?.facts?.netAmountCents) === 0;
}

async function clearPendingUpdate(admin: SupabaseClient, ownerId: string, subscription: PolarSubscription): Promise<void> {
  const changed = await callProvider(() => clearPendingPolarUpdate(subscription.id));
  if (changed.id !== subscription.id || changed.customer.id !== subscription.customerId ||
      !(await customerBelongsTo(admin, changed.customer, ownerId))) throw new BillingUnresolved('provider_owner_conflict');
  if (changed.pendingUpdate) throw new PlanRefusal('provider_unconfirmed');
}



export async function changePlan(admin: SupabaseClient, ownerId: string, target: PlanSku, proven?: PlanSku): Promise<PlanChangeResult> {
  await ensureBillingCatalog();
  const subscription = await readLiveSubscription(admin, ownerId);
  if (!subscription) throw new PlanRefusal('paid_subscription_required');
  const catalog = await readBillingCatalog(admin);
  const current = classifyCatalogProduct(catalog, subscription.productId);
  if (!current) throw new PlanRefusal('plan_change_unavailable', 503);
  const targetSlot = skuSlot(target);
  const targetRow = newestCatalogSlot(catalog, targetSlot);
  const targetProductId = productIdForSlot(targetSlot);
  if (!targetProductId || targetRow?.product_id !== targetProductId || !targetRow.price_id) {
    throw new PlanRefusal('plan_change_unavailable', 503);
  }
  const fromRank = billingTierRank(current.tier)!;
  const toRank = billingTierRank(target.tier)!;
  const pending = subscription.pendingUpdate;
   
  const action = toRank > fromRank && !(current.interval === 'year' && target.interval === 'month') ? 'upgrade' : 'downgrade';
  // Guards read the snapshot taken above; the same snapshot decides the no-op below.
  const freePeriod = action === 'upgrade' && await periodIsFree(admin, ownerId, subscription, current.interval);
  const facts = { status: subscription.status, cancelAtPeriodEnd: subscription.cancelAtPeriodEnd, pendingUpdate: pending != null,
    freePeriod, fromRank, toRank };
  if (subscription.productId === targetProductId && pending && pending.productId !== targetProductId) {
    // The current product with a different pending change is Keep.
    const keep = planChangeAllowed(facts, 'keep');
    if (!keep.ok) throw new PlanRefusal(keep.code);
    await clearPendingUpdate(admin, ownerId, subscription);
    return { disposition: 'kept' };
  }
  const decision = planChangeAllowed(facts, action);
  if (!decision.ok) throw new PlanRefusal(decision.code);
  if (subscription.productId === targetProductId || pending?.productId === targetProductId) return { disposition: 'already_current' };
  // Price proofs run only for an actual write.
  if (subscription.currency !== 'usd' || (subscription.seats != null && subscription.seats !== 1) ||
      subscription.recurringInterval !== current.interval || subscription.recurringIntervalCount !== 1 || subscription.endedAt) {
    throw new PlanRefusal('plan_change_unavailable', 503);
  }
  const funded = proven ? proven.tier : await fundedTierOf(admin, ownerId, subscription, current.interval);
  if (subscription.prices.length !== 1 || !catalog.some((row) => row.slot === skuSlot({ tier: funded, interval: current.interval }) &&
      row.product_id === subscription.productId && row.price_id === subscription.prices[0].id)) {
    throw new PlanRefusal('plan_change_unavailable', 503);
  }
  const upgrade = action === 'upgrade';
  if (upgrade) {
    // Drift detection immediately before the invoice write: the target's live Polar price must equal the catalog price.
    const product = await callProvider(() => getPolar().products.get({ id: targetProductId }));
    if (proveProduct(product, targetProductId, target) !== targetRow.price_id) throw new PlanRefusal('plan_change_unavailable', 503);
  }
  const changed = await callProvider(() => updateMonthlySubscription(subscription.id, targetProductId, upgrade ? 'invoice' : 'next_period'));
  if (changed.id !== subscription.id || changed.customerId !== subscription.customerId ||
      changed.customer.id !== subscription.customerId ||
      !(await customerBelongsTo(admin, changed.customer, ownerId))) throw new BillingUnresolved('provider_owner_conflict');
  if (!upgrade && (!changed.pendingUpdate || changed.pendingUpdate.productId !== targetProductId ||
      changed.pendingUpdate.appliesAt.getTime() !== subscription.currentPeriodEnd.getTime())) {
    throw new PlanRefusal('provider_unconfirmed');
  }
  if (upgrade && (changed.productId !== targetProductId || changed.pendingUpdate)) {
    throw new PlanRefusal('provider_unconfirmed');
  }
  return { disposition: upgrade ? 'invoice_pending' : 'next_period', periodEnd: subscription.currentPeriodEnd.toISOString() };
}


export async function changePlanToTarget(
  admin: SupabaseClient, ownerId: string, target: PlanSku,
): Promise<PlanChangeResult | { disposition: 'upgraded'; yearlyScheduled: boolean }> {
  if (target.interval === 'month') return changePlan(admin, ownerId, target);
  const subscription = await readLiveSubscription(admin, ownerId);
  if (!subscription) throw new PlanRefusal('paid_subscription_required');
  const catalog = await readBillingCatalog(admin);
  const current = classifyCatalogProduct(catalog, subscription.productId);
  if (!current) throw new PlanRefusal('plan_change_unavailable', 503);
  // Monthly to yearly at the same or a higher tier runs the two-call flow. The same tier is a no-op first call (already_current),
   
  if (current.interval === 'year' || billingTierRank(target.tier)! < billingTierRank(current.tier)!) return changePlan(admin, ownerId, target);
  const monthly: PlanSku = { tier: target.tier, interval: 'month' };
  // Already on the monthly product: call 1 is a no-op. Calling changePlan here would treat a pending yearly switch from an
  // earlier request as a revert, clear it through Polar and schedule it again.
  if (subscription.productId !== productIdForSlot(skuSlot(monthly))) {
    const upgraded = await changePlan(admin, ownerId, monthly);
    if (upgraded.disposition === 'kept') return upgraded;
  }
  let yearlyScheduled = false;
  try {
    const live = await readOwnedProviderSubscription(admin, ownerId);
    if (live?.productId === productIdForSlot(skuSlot(monthly))) {
      await changePlan(admin, ownerId, target, monthly);
      yearlyScheduled = true;
    }
  } catch (error) {
    // Only the guard refusals (canceling, past_due) answer their own 409; any other refusal or an unknown outcome reads as not scheduled.
    if (error instanceof PlanRefusal && (error.code === 'subscription_canceling' || error.code === 'subscription_past_due')) throw error;
    yearlyScheduled = false;
  }
  return { disposition: 'upgraded', yearlyScheduled };
}

 
export async function keepPlan(admin: SupabaseClient, ownerId: string): Promise<{ disposition: 'kept' }> {
  const subscription = await readLiveSubscription(admin, ownerId);
  if (!subscription) return { disposition: 'kept' };
  const decision = planChangeAllowed({ status: subscription.status, cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    pendingUpdate: subscription.pendingUpdate != null, freePeriod: false, fromRank: 0, toRank: 0 }, 'keep');
  if (!decision.ok) throw new PlanRefusal(decision.code);
  if (subscription.pendingUpdate) await clearPendingUpdate(admin, ownerId, subscription);
  return { disposition: 'kept' };
}

/** Every due sealed member is visited; unknown/provider failures remain due, never dropped. */
export async function reconcileBillingPayments(admin: SupabaseClient = createAdminSupabase()) {
  await ensureBillingCatalog();
  const summary = { visited: 0, applied: 0, pending: 0 };
  const pageSize = 100;
   
  // here, by state, without webhook redelivery. A failing owner stays eligible for the next run.
  let endedCursor: string | null = null;
  for (;;) {
    const { data: batchData, error: batchError } = await admin.rpc('billing_convert_ended_paid_batch', {
      p_after: endedCursor, p_limit: pageSize,
    });
    if (batchError) throw batchError;
    const batch = batchData as { visited: number; converted: number; pending: number; last: string | null };
    summary.visited += batch.visited;
    summary.applied += batch.converted;
    summary.pending += batch.pending;
    if (batch.pending > 0) {
      logError('billing-sync', 'ended_paid_conversion_pending', 'conversion_failed', { count: batch.pending });
    }
    if (!batch.last || batch.visited < pageSize) break;
    endedCursor = batch.last;
  }
  let cursor: string | null = null;
  for (;;) {
    let query = admin.from('ai_billing_release_members').select('account_id,legacy_proof_ref')
      .eq('classification', 'deferred_legacy_paid').order('account_id').limit(pageSize);
    if (cursor) query = query.gt('account_id', cursor);
    const { data: members, error } = await query;
    if (error) throw error;
    if (!members?.length) break;
    for (const member of members) {
      cursor = member.account_id;
      try {
        const { data: legacy, error: proofError } = await admin.from('ai_accounting_evidence')
          .select('facts').eq('ref', member.legacy_proof_ref).eq('account_id', member.account_id).eq('kind', 'legacy_paid').single();
        if (proofError) throw proofError;
        const originalEnd = Date.parse(legacy.facts.originalPeriod?.endsAt);
        if (!Number.isFinite(originalEnd)) throw new Error('legacy_period_unavailable');
        if (originalEnd > Date.now()) continue;
        const { data: initialized, error: initError } = await admin.from('ai_budget_periods')
          .select('id').eq('account_id', member.account_id).eq('source_kind', 'billing_v2_free_launch').limit(1);
        if (initError) throw initError;
        if (initialized?.length) continue;
        summary.visited++;
        const subscription = await getPolarSubscription(legacy.facts.subscriptionId);
        if (!(await customerBelongsTo(admin, subscription.customer, member.account_id)) ||
            subscription.customerId !== legacy.facts.customerId || subscription.id !== legacy.facts.subscriptionId) {
          throw new Error('provider_owner_conflict');
        }
        const orders = await listOwnedOrders(member.account_id, {
          subscriptionId: subscription.id, customerId: legacy.facts.customerId,
        }, (customer) => customerBelongsTo(admin, customer, member.account_id));
        let applied = false;
        let renewalSeen = false;
        for (const order of orders) {
          if (!order.paid || order.billingReason !== 'subscription_cycle' ||
              order.createdAt.getTime() < originalEnd) continue;
          renewalSeen = true;
          const outcome = await applyEvent({
            id: `polar-order-read:${order.id}:paid`, type: 'order.paid',
            data: order as unknown as Record<string, unknown>,
          }, { admin });
          if (outcome.applied) { applied = true; break; }
        }
        if (!applied && !renewalSeen && subscription.endedAt &&
            subscription.endedAt.getTime() >= originalEnd) {
          const { error: exitError } = await admin.rpc('billing_record_legacy_exit', {
            p_owner: member.account_id, p_delivery_id: `polar-subscription-read:${subscription.id}:${subscription.endedAt.toISOString()}`,
            p_subscription_id: subscription.id, p_customer_id: subscription.customerId, p_exit_kind: 'confirmed_lapse',
            p_ended_at: subscription.endedAt.toISOString(), p_provider_observed_at: new Date().toISOString(), p_paid_order_id: null,
          });
          if (exitError) throw exitError;
          applied = true;
        }
        if (applied) summary.applied++; else summary.pending++;
      } catch {
        summary.pending++;
        logError('billing-sync', 'deferred_reconciliation_pending', 'provider_or_proof_unavailable', { userId: member.account_id });
      }
    }
  }
   
  const replayFloor = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
  // Retained unknown order claims are re-read, not completed on elapsed time or projection.
  let eventCursor: string | null = null;
  for (;;) {
    let query = admin.from('webhook_events').select('event_id,event_type,billing_order_id,billing_receipt')
      .is('completed_at', null).not('billing_order_id', 'is', null).gte('received_at', replayFloor)
      .order('event_id').limit(pageSize);
    if (eventCursor) query = query.gt('event_id', eventCursor);
    const { data: events, error } = await query;
    if (error) throw error;
    if (!events?.length) break;
    for (const event of events) {
      eventCursor = event.event_id;
      summary.visited++;
      try {
        let data: Record<string, unknown>;
        if (event.event_type === 'refund.created' || event.event_type === 'refund.updated') {
          const refunds = await listOrderRefunds(event.billing_order_id);
          const refund = refunds.find((receipt) => receipt.id === event.billing_receipt?.refundId);
          if (!refund) throw new Error('refund_receipt_unavailable');
          data = refund as unknown as Record<string, unknown>;
        } else {
          data = await getPolarOrder(event.billing_order_id) as unknown as Record<string, unknown>;
        }
        const outcome = await applyEvent({ id: event.event_id, type: event.event_type, data }, { admin });
        if (outcome.applied || outcome.reason === 'revoked' || outcome.reason === 'duplicate') summary.applied++;
        else summary.pending++;
      } catch {
        summary.pending++;
        logError('billing-sync', 'order_reconciliation_pending', 'provider_or_proof_unavailable');
      }
    }
  }
   
  let subscriptionCursor: string | null = null;
  for (;;) {
    let query = admin.from('webhook_events').select('event_id,event_type,subscription_id')
      .is('completed_at', null).not('subscription_id', 'is', null).gte('received_at', replayFloor)
      .order('event_id').limit(pageSize);
    if (subscriptionCursor) query = query.gt('event_id', subscriptionCursor);
    const { data: claims, error } = await query;
    if (error) throw error;
    if (!claims?.length) break;
    for (const claim of claims) {
      subscriptionCursor = claim.event_id;
      summary.visited++;
      try {
        const subscription = await getPolarSubscription(claim.subscription_id);
        const outcome = await applyEvent({
          id: claim.event_id, type: claim.event_type as string,
          data: subscription as unknown as Record<string, unknown>,
        }, { admin });
        if (outcome.applied || outcome.reason === 'duplicate' || outcome.reason === 'stale_event') summary.applied++;
        else summary.pending++;
      } catch {
        summary.pending++;
        logError('billing-sync', 'subscription_reconciliation_pending', 'provider_or_proof_unavailable');
      }
    }
  }
  // Refund claims may already be completed. Revocation work has its own durable lifecycle.
  let revocationCursor: string | null = null;
  for (;;) {
    let query = admin.from('billing_provider_revocations').select('owner_id,subscription_id')
      .neq('state', 'confirmed').order('subscription_id').limit(pageSize);
    if (revocationCursor) query = query.gt('subscription_id', revocationCursor);
    const { data: operations, error } = await query;
    if (error) throw error;
    if (!operations?.length) break;
    for (const operation of operations) {
      revocationCursor = operation.subscription_id;
      summary.visited++;
      if (await applyPendingProviderRevocation(admin, operation.owner_id, operation.subscription_id)) summary.applied++;
      else summary.pending++;
    }
  }
   
  // Keyset pages (never one Data API response) so a reason beyond the first 1000 rows still alerts.
  const staleBefore = new Date(Date.now() - 30 * 60_000).toISOString();
  const unresolvedCounts = new Map<string, number>();
  let unresolvedCursor: string | null = null;
  for (;;) {
    let query = admin.from('webhook_events').select('event_id,unresolved_reason')
      .is('completed_at', null).not('unresolved_reason', 'is', null).gte('received_at', replayFloor).lt('received_at', staleBefore)
      .order('event_id').limit(pageSize);
    if (unresolvedCursor) query = query.gt('event_id', unresolvedCursor);
    const { data: stuckPage, error: stuckError } = await query;
    if (stuckError) throw stuckError;
    if (!stuckPage?.length) break;
    for (const row of stuckPage) {
      unresolvedCursor = row.event_id;
      unresolvedCounts.set(row.unresolved_reason, (unresolvedCounts.get(row.unresolved_reason) ?? 0) + 1);
    }
  }
  for (const [reason, count] of unresolvedCounts) logError('billing-reconcile', 'webhook_unresolved', reason, { count });
   
  const now = new Date();
  if (isDailyNoticePass(now)) {
    try {
      await sendDueNotices({
        admin, now,
        readSubscription: (ownerId, subscriptionId) => readOwnedSubscription(admin, ownerId, subscriptionId),
        describeProduct: (productId) => describeNoticeProduct(admin, productId),
      });
    } catch (err) {
      logError('billing-reminders', 'notices_pass_failed', err);
    }
  }
  return summary;
}
