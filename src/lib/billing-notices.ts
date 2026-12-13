import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Owner } from '@/lib/ai-credits/contracts';

export type BillingNoticeVariant = 'none' | 'existing_free' | 'legacy_paid' | 'unknown';
export interface BillingNotice { variant: BillingNoticeVariant }

const memberSchema = z.object({
  account_id: z.string().uuid(), release_ref: z.string().min(1),
  classification: z.enum(['immediate_free', 'deferred_legacy_paid']),
});
const releaseSchema = z.object({
  ref: z.string().min(1), state: z.enum(['approved', 'executing', 'completed']),
  mission_epoch: z.literal('billing_v2_launch'), mission_launch_at: z.string().min(1),
});
const namespaceSchema = z.object({
  account_id: z.string().uuid(), epoch: z.literal('billing_v2_launch'),
  authority_ref: z.string().min(1), opened_at: z.string().min(1), launch_at: z.string().min(1),
});
const grantSchema = z.object({
  account_id: z.string().uuid(), resource: z.enum(['ai', 'publishing', 'api_reply']),
  source_kind: z.literal('billing_v2_free_launch'), evidence_ref: z.string().min(1),
  period_key: z.string(), starts_at: z.string().min(1),
});

/** Read-only application history, never eligibility or an initializer. No protected refs leave this reader. */
export async function readBillingNotice(client: SupabaseClient, owner: Owner): Promise<BillingNotice> {
  const memberRead = await client.from('ai_billing_release_members')
    .select('account_id,release_ref,classification').eq('account_id', owner.accountId).maybeSingle();
  if (memberRead.error) throw new Error('notice_unavailable');
  const member = memberSchema.safeParse(memberRead.data);
  if (!member.success || member.data.account_id !== owner.accountId) return { variant: 'none' };

  // Core has no per-owner completed legacy preservation application receipt. Membership is not proof.
  // FOLLOWUP legacy-notice-application-proof: keep this variant absent until its original owner supplies proof.
  if (member.data.classification === 'deferred_legacy_paid') return { variant: 'none' };

  const releaseRead = await client.from('ai_billing_releases')
    .select('ref,state,mission_epoch,mission_launch_at').eq('ref', member.data.release_ref).maybeSingle();
  if (releaseRead.error) throw new Error('notice_unavailable');
  const release = releaseSchema.safeParse(releaseRead.data);
  if (!release.success || release.data.ref !== member.data.release_ref || release.data.state !== 'completed') {
    return { variant: 'none' };
  }

  const [namespaceRead, grantsRead] = await Promise.all([
    client.from('ai_mission_namespaces').select('account_id,epoch,authority_ref,opened_at,launch_at')
      .eq('account_id', owner.accountId).maybeSingle(),
    client.from('ai_budget_periods').select('account_id,resource,source_kind,evidence_ref,period_key,starts_at')
      .eq('account_id', owner.accountId).eq('source_kind', 'billing_v2_free_launch'),
  ]);
  if (namespaceRead.error || grantsRead.error) throw new Error('notice_unavailable');
  const namespace = namespaceSchema.safeParse(namespaceRead.data);
  const grants = z.array(grantSchema).safeParse(grantsRead.data);
  if (!namespace.success || !grants.success || namespace.data.account_id !== owner.accountId
    || namespace.data.authority_ref !== release.data.ref || namespace.data.launch_at !== release.data.mission_launch_at) {
    return { variant: 'none' };
  }
  // All three sources and the namespace were inserted by the SAME protected initializer transaction.
  // Compare original database timestamp strings without losing PostgreSQL microseconds through Date.
  const applied = grants.data.length === 3 && ['ai', 'publishing', 'api_reply'].every((resource) =>
    grants.data.some((grant) => grant.account_id === owner.accountId && grant.resource === resource
      && grant.evidence_ref === release.data.ref && grant.period_key === `billing_v2_free_launch:${resource}`
      && grant.starts_at === namespace.data.opened_at));
  return { variant: applied ? 'existing_free' : 'none' };
}
