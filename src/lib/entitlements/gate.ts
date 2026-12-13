


import 'server-only';

import { isFreeFeature, LIMITS } from './registry';
import {
  requireActiveBilling,
  hasEffectiveAccessForUser,
  BillingRequiredError,
  billingGateResponse,
} from '@/lib/billing';
import { createAdminSupabase } from '@/lib/services/supabase';

export { BillingRequiredError, billingGateResponse };

/**
 * Assert the user is entitled to `key`. Free -> resolve immediately (no billing IO);
 * paid -> require active billing (throws BillingRequiredError when not entitled).
 */
export async function requireFeature(key: string, userId: string): Promise<void> {
  if (isFreeFeature(key)) return;
  await requireActiveBilling(userId);
}



export class ProjectLimitError extends Error {
  constructor(
    readonly tier: 'free' | 'pro',
    readonly cap: number,
  ) {
    super(`project_limit: ${tier} tier allows ${cap} project(s)`);
    this.name = 'ProjectLimitError';
  }
}

/** Convert a ProjectLimitError into a 403 Response with a machine-readable body. */
export function projectLimitResponse(err: ProjectLimitError): Response {
  return Response.json(
    { error: 'project_limit', tier: err.tier, cap: err.cap },
    { status: 403 },
  );
}



export async function requireProjectSlot(userId: string): Promise<void> {
  const isPro = await hasEffectiveAccessForUser(userId);
  const cap = isPro ? LIMITS.projects.pro : LIMITS.projects.free;
  const admin = createAdminSupabase();

  const { data: workspaces, error: wsError } = await admin
    .from('workspaces')
    .select('id')
    .eq('owner_id', userId);
  if (wsError) throw new Error(`requireProjectSlot(${userId}) workspaces: ${wsError.message}`);
  const workspaceIds = (workspaces ?? []).map((w) => w.id as string);
  if (workspaceIds.length === 0) return; // no workspace yet -> nothing to cap (provisioning will run)

  const { count, error: countError } = await admin
    .from('projects')
    .select('id', { count: 'exact', head: true })
    .in('workspace_id', workspaceIds);
  if (countError) throw new Error(`requireProjectSlot(${userId}) count: ${countError.message}`);

  if ((count ?? 0) >= cap) {
    throw new ProjectLimitError(isPro ? 'pro' : 'free', cap);
  }
}
