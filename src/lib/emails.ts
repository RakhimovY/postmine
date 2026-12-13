/**
 * emails.ts - server-only transactional email sender for terminal publish failures.
 *
 * publish-core passes only IDs (workspaceId/postId/platform/error). This module owns
 * the DB and auth lookups for the workspace owner's email, keeping publish-core's
 * contract to a thin "what failed" payload.
 *
 * Emails are not in a next-intl request context, so they import the English message
 * catalog directly. Workspace client-language metadata is ignored.
 */

import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from './services/supabase';
import { sendEmail, type ResendLike } from './services/resend';
import enMessages from '../messages/en.json';

interface EmailStrings {
  targetFailed: { subject: string; body: string };
  yearlyRenewalReminder: { subject: string; body: string };
  annualReminder: { subject: string; body: string };
}

const STRINGS = (enMessages as { emails: EmailStrings }).emails;

/** Minimal {key} interpolation (emails are read outside next-intl). */
function interpolate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_m, key: string) =>
    key in vars ? String(vars[key]) : `{${key}}`,
  );
}

function originUrl(): string {
  return process.env.NEXT_PUBLIC_ORIGIN?.trim() || 'http://localhost:3000';
}

/**
 * Resolve the workspace owner's email.
 * Returns null when the workspace / owner cannot be found (caller skips).
 */
async function resolveRecipient(
  admin: SupabaseClient,
  workspaceId: string,
): Promise<{ email: string; userId: string } | null> {
  const { data: ws, error: wsErr } = await admin
    .from('workspaces')
    .select('owner_id')
    .eq('id', workspaceId)
    .single();
  if (wsErr || !ws) {
    console.warn(`emails: workspace ${workspaceId} not found`);
    return null;
  }

  const { data: userData, error: userErr } = await admin.auth.admin.getUserById(
    ws.owner_id as string,
  );
  const email = userData?.user?.email;
  if (userErr || !email) {
    console.warn(`emails: owner email for workspace ${workspaceId} not found`);
    return null;
  }

  return { email, userId: ws.owner_id as string };
}

/** Owner email by owner id (the billing owner is the auth user). Null when the account has no address. */
export async function resolveOwnerEmail(admin: SupabaseClient, ownerId: string): Promise<string | null> {
  const { data, error } = await admin.auth.admin.getUserById(ownerId);
  if (error) return null;
  return data?.user?.email ?? null;
}

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const DATE = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export interface YearlyRenewalReminderArgs {
  planName: string;
  amountCents: number;
  renewsAt: Date;
}

 
export function yearlyRenewalReminder(args: YearlyRenewalReminderArgs): { subject: string; text: string } {
  const t = STRINGS.yearlyRenewalReminder;
  const vars = {
    plan: args.planName,
    date: DATE.format(args.renewsAt),
    amount: USD.format(args.amountCents / 100),
    link: `${originUrl()}/en/dashboard`,
  };
  return { subject: interpolate(t.subject, vars), text: interpolate(t.body, vars) };
}

export interface AnnualReminderArgs {
  planName: string;
  amountCents: number;
  interval: 'month' | 'year';
}

 
export function annualReminder(args: AnnualReminderArgs): { subject: string; text: string } {
  const t = STRINGS.annualReminder;
  const vars = {
    plan: args.planName,
    amount: USD.format(args.amountCents / 100),
    cadence: args.interval === 'year' ? 'yearly' : 'monthly',
    period: args.interval === 'year' ? 'year' : 'month',
    link: `${originUrl()}/en/dashboard`,
  };
  return { subject: interpolate(t.subject, vars), text: interpolate(t.body, vars) };
}

// ─── (1) target failed after auto-retry ───────────────────────────────────────

export interface TargetFailedEmailArgs {
  workspaceId: string;
  postId: string;
  targetId: string;
  platform: string;
  errorCode: string | null;
  errorMessage: string | null;
}

/** Test seam: inject a Resend-like client + admin client. */
export interface EmailDeps {
  admin?: SupabaseClient;
  resendClient?: ResendLike;
}

export async function sendTargetFailedEmail(
  args: TargetFailedEmailArgs,
  deps: EmailDeps = {},
): Promise<void> {
  const admin = deps.admin ?? createAdminSupabase();
  const recipient = await resolveRecipient(admin, args.workspaceId);
  if (!recipient) return;

  const t = STRINGS.targetFailed;
   
  // to the dashboard (the post's status lives in the Agents column).
  const link = `${originUrl()}/en/dashboard`;
  const reason = args.errorMessage ?? args.errorCode ?? 'unknown error';

  await sendEmail(
    {
      to: recipient.email,
      subject: interpolate(t.subject, { platform: args.platform }),
      text: interpolate(t.body, { platform: args.platform, reason, link }),
      spend: { feature: 'transactional_email', userId: recipient.userId, workspaceId: args.workspaceId },
    },
    deps.resendClient,
  );
}
