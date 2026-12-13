import 'server-only';

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logError, logEvent } from '@/lib/log';
import type { PolarSubscription } from '@/lib/services/polar';
import { FROM_ADDRESS, sendEmail, type ResendLike } from '@/lib/services/resend';
import { annualReminder, resolveOwnerEmail, yearlyRenewalReminder } from '@/lib/emails';
import { addMonthsClamped } from '@/lib/billing-terms';
import { classifyCatalogProduct, readBillingCatalog } from '@/lib/billing-catalog';




export type NoticeKind = 'yearly_renewal' | 'annual_monthly';

const DOMAIN = 'billing-reminders';
const DAY_MS = 86_400_000;
const LEAD_MS = 30 * DAY_MS;

export interface NoticeCandidate {
  kind: NoticeKind;
  ownerId: string;
  subscriptionId: string;
  /** T12 for a yearly renewal, the 12-month anniversary for an annual reminder. */
  eventAt: Date;
  dueAt: Date;
}

/** The product a reminder names: the pending update's product when one is set, else the current one. */
export interface NoticeProduct {
  planName: string;
  amountCents: number;
}

export interface NoticeDeps {
  admin: SupabaseClient;
  now: Date;
  /** Owner-verified Polar read of exactly this subscription (customer must belong to the owner). Throws on mismatch. */
  readSubscription: (ownerId: string, subscriptionId: string) => Promise<PolarSubscription>;
  /** Plan name and price (cents) of a Polar product id, from the billing catalog. Null when unknown. */
  describeProduct: (productId: string) => Promise<NoticeProduct | null>;
  resend?: ResendLike;
}

function isoOf(value: Date): string {
  return value.toISOString();
}

/** Yearly renewal: a live term whose end is within the next 30 days, for the owner's one projected subscription. */
async function yearlyCandidates(admin: SupabaseClient, now: Date): Promise<NoticeCandidate[]> {
  const { data: terms, error: termsError } = await admin.from('billing_yearly_terms')
    .select('subscription_id,owner_id,term_end')
    .gt('term_end', isoOf(now)).lte('term_end', isoOf(new Date(now.getTime() + LEAD_MS)));
  if (termsError) throw termsError;
  if (!terms?.length) return [];
  const { data: accounts, error: accountsError } = await admin.from('billing_account')
    .select('owner_id,polar_subscription_id,status,cancel_at_period_end,current_period_end')
    .in('owner_id', terms.map((term) => term.owner_id));
  if (accountsError) throw accountsError;
  return terms.flatMap((term): NoticeCandidate[] => {
    const account = accounts?.find((row) => row.owner_id === term.owner_id);
    if (!account || account.polar_subscription_id !== term.subscription_id || account.status !== 'active' ||
        account.cancel_at_period_end || Date.parse(account.current_period_end) !== Date.parse(term.term_end)) return [];
    const eventAt = new Date(term.term_end);
    return [{ kind: 'yearly_renewal', ownerId: term.owner_id, subscriptionId: term.subscription_id,
      eventAt, dueAt: new Date(eventAt.getTime() - LEAD_MS) }];
  });
}

/** Annual: each monthly, non-canceling subscription without a live yearly term, at the first 12-month anniversary still ahead of now. */
async function annualCandidates(admin: SupabaseClient, now: Date): Promise<NoticeCandidate[]> {
  const { data: accounts, error: accountsError } = await admin.from('billing_account')
    .select('owner_id,polar_subscription_id')
    .eq('status', 'active').eq('cancel_at_period_end', false).not('polar_subscription_id', 'is', null);
  if (accountsError) throw accountsError;
  const subscriptionIds = (accounts ?? []).map((row) => row.polar_subscription_id as string);
  if (!subscriptionIds.length) return [];
  const { data: yearlyTerms, error: yearlyError } = await admin.from('billing_yearly_terms')
    .select('subscription_id').in('subscription_id', subscriptionIds)
    .lte('term_start', isoOf(now)).gt('term_end', isoOf(now));
  if (yearlyError) throw yearlyError;
  const yearly = new Set((yearlyTerms ?? []).map((row) => row.subscription_id));
  const candidates: NoticeCandidate[] = [];
  for (const account of accounts ?? []) {
    const subscriptionId = account.polar_subscription_id as string;
    if (yearly.has(subscriptionId)) continue;
    const { data: first, error: firstError } = await admin.from('ai_budget_periods')
      .select('starts_at').eq('account_id', account.owner_id).eq('source_kind', 'paid_base').eq('resource', 'ai')
      .eq('subscription_id', subscriptionId).order('starts_at', { ascending: true }).limit(1).maybeSingle();
    if (firstError) throw firstError;
    if (!first) continue;
    const start = new Date(first.starts_at);
    let years = 1;
    let anniversary = addMonthsClamped(start, 12);
    while (anniversary.getTime() <= now.getTime()) {
      years += 1;
      anniversary = addMonthsClamped(start, 12 * years);
    }
    const dueAt = new Date(anniversary.getTime() - LEAD_MS);
    if (dueAt.getTime() <= now.getTime()) {
      candidates.push({ kind: 'annual_monthly', ownerId: account.owner_id, subscriptionId,
        eventAt: anniversary, dueAt });
    }
  }
  return candidates;
}

export async function discoverNoticeCandidates(admin: SupabaseClient, now: Date): Promise<NoticeCandidate[]> {
  const [yearly, annual] = await Promise.all([yearlyCandidates(admin, now), annualCandidates(admin, now)]);
  return [...yearly, ...annual];
}

/** Live state of the exact subscription must still match the notice (design review r4 F2, r7). */
export function qualifies(kind: NoticeKind, subscription: PolarSubscription, eventAt: Date, now: Date): boolean {
  if (subscription.status !== 'active' || subscription.cancelAtPeriodEnd) return false;
  if (kind === 'yearly_renewal') {
    return subscription.recurringInterval === 'year' && subscription.recurringIntervalCount === 1 &&
      subscription.currentPeriodEnd.getTime() === eventAt.getTime();
  }
  return subscription.recurringInterval === 'month' && subscription.recurringIntervalCount === 1 &&
    subscription.currentPeriodEnd.getTime() > now.getTime();
}

/** Key = canonical request (sorted keys; html and headers serialised as null when absent) hashed, so a changed payload is a new key. */
export function noticeIdempotencyKey(candidate: NoticeCandidate, to: string, subject: string, text: string): string {
  const canonical = JSON.stringify(
    { from: FROM_ADDRESS, headers: null, html: null, subject, text, to },
    ['from', 'headers', 'html', 'subject', 'text', 'to'],
  );
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
  return `billing-notice:${candidate.kind}:${candidate.subscriptionId}:${isoOf(candidate.dueAt)}:${digest}`;
}

export async function buildContent(deps: NoticeDeps, candidate: NoticeCandidate, subscription: PolarSubscription) {
  const productId = subscription.pendingUpdate?.productId ?? subscription.productId;
  const product = await deps.describeProduct(productId);
  if (!product) return null;
  // The pending update's product names the reminder: a yearly reminder whose target is monthly describes the monthly renewal.
  const sku = classifyCatalogProduct(await readBillingCatalog(deps.admin), productId);
  if (candidate.kind === 'yearly_renewal' && sku?.interval === 'year') {
    return yearlyRenewalReminder({ planName: product.planName, amountCents: product.amountCents, renewsAt: candidate.eventAt });
  }
  return annualReminder({ planName: product.planName, amountCents: product.amountCents, interval: sku?.interval === 'year' ? 'year' : 'month' });
}

async function deliver(deps: NoticeDeps, candidate: NoticeCandidate): Promise<'sent' | 'unsent'> {
  const { admin } = deps;
  const key = { subscription_id: candidate.subscriptionId, kind: candidate.kind, due_at: isoOf(candidate.dueAt) };
  const { error: insertError } = await admin.from('billing_notices').upsert(
    { ...key, owner_id: candidate.ownerId },
    { onConflict: 'subscription_id,kind,due_at', ignoreDuplicates: true },
  );
  if (insertError) throw insertError;
  const { data: row, error: rowError } = await admin.from('billing_notices')
    .select('sent_at').eq('subscription_id', key.subscription_id).eq('kind', key.kind).eq('due_at', key.due_at).single();
  if (rowError) throw rowError;
  if (row.sent_at) return 'sent';

  const ids = { subscriptionId: candidate.subscriptionId, kind: candidate.kind, dueAt: key.due_at };
  let subscription: PolarSubscription;
  try {
    subscription = await deps.readSubscription(candidate.ownerId, candidate.subscriptionId);
  } catch (err) {
    logError(DOMAIN, 'reminder_read_failed', err, ids);
    return 'unsent';
  }
  if (!qualifies(candidate.kind, subscription, candidate.eventAt, deps.now)) {
    logEvent(DOMAIN, 'reminder_not_qualifying', ids);
    return 'unsent';
  }
  const to = await resolveOwnerEmail(admin, candidate.ownerId);
  const content = to ? await buildContent(deps, candidate, subscription) : null;
  if (!to || !content) {
    logError(DOMAIN, 'reminder_unsent', new Error(to ? 'product_unknown' : 'owner_email_missing'), ids);
    return 'unsent';
  }
  const idempotencyKey = noticeIdempotencyKey(candidate, to, content.subject, content.text);
  const result = await sendEmail({
    to, subject: content.subject, text: content.text, idempotencyKey,
    spend: { feature: 'transactional_email', userId: candidate.ownerId, workspaceId: null },
  }, deps.resend);
  if (result.skipped || !result.id) {
    logError(DOMAIN, 'reminder_unsent', new Error(result.skipped ? 'resend_skipped' : 'resend_no_id'), ids);
    return 'unsent';
  }
  const { error: updateError } = await admin.from('billing_notices')
    .update({ sent_at: isoOf(deps.now) }).eq('subscription_id', key.subscription_id)
    .eq('kind', key.kind).eq('due_at', key.due_at);
  if (updateError) throw updateError;
  logEvent(DOMAIN, 'reminder_sent', ids);
  return 'sent';
}

/** One daily pass: every due candidate, each isolated so one failure never blocks the others. */
export async function sendDueNotices(deps: NoticeDeps): Promise<{ candidates: number; sent: number }> {
  const candidates = await discoverNoticeCandidates(deps.admin, deps.now);
  let sent = 0;
  for (const candidate of candidates) {
    try {
      if (await deliver(deps, candidate) === 'sent') sent += 1;
    } catch (err) {
      logError(DOMAIN, 'reminder_unsent', err, { subscriptionId: candidate.subscriptionId, kind: candidate.kind });
    }
  }
  return { candidates: candidates.length, sent };
}

/** The 06:00 UTC daily pass. The reconciler runs every 10 minutes; this gate keeps notices to one pass a day. */
export function isDailyNoticePass(now: Date): boolean {
  return now.getUTCHours() === 6 && now.getUTCMinutes() < 10;
}
