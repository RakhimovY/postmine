import 'server-only';

import { isSelfHostOriginPair } from '@/lib/csp';
import { createAdminSupabase } from '@/lib/services/supabase';
import type { GatewayAdmin } from '@/lib/x-gateway/ledger';
import { localReadIdentity } from '@/lib/x-gateway/read-choice';

/** The policy primary and topic embeddings use the general server key. Chat credentials are separate. */
export function generalAiReady(): boolean {
  return !isSelfHostOriginPair() || Boolean(process.env.OPENAI_API_KEY?.trim());
}

// Analytics and onboarding call the external X id xUserId. Never substitute the social row id.
type JobScope = { workspaceId: string; userId?: string; xAccountId?: string; xUserId?: string };

/** Check before a claim or unit. The gateway still reauthorizes every actual read. */
export async function canStartXRead(scope: JobScope, admin?: GatewayAdmin): Promise<boolean> {
  if (!isSelfHostOriginPair()) return true;
  return Boolean(await localReadIdentity(admin ?? createAdminSupabase(), {
    workspaceId: scope.workspaceId, userId: scope.userId, xAccountId: scope.xAccountId ?? scope.xUserId,
  }));
}

export async function canStartMixedJob(scope: JobScope, admin?: GatewayAdmin): Promise<boolean> {
  return generalAiReady() && canStartXRead(scope, admin);
}
