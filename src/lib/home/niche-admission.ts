import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import type { RepliesScope } from '@/lib/replies/store';
import { parseHomeSnapshot } from './projection';
import type { InternalCandidate } from './contract';
import { homeRpc, homeScopeArgs } from './store';

export type HomeNicheCandidate = Extract<InternalCandidate, { source: 'niche' }>;

/**
 * The stored niche candidate of one exact Home target, read through the scoped `home_read_public`
 * snapshot. Null when the post is not a niche target of this account's current attempt.
 */
export async function readScopedNicheCandidate(admin: SupabaseClient, scope: RepliesScope,
  postId: string): Promise<HomeNicheCandidate | null> {
  const snapshot = parseHomeSnapshot(await homeRpc(admin, 'home_read_public', homeScopeArgs(scope)), scope);
  if (!snapshot) return null;
  for (const target of snapshot.targets) {
    if (target.source !== 'niche') continue;
    const candidate = target.candidate as InternalCandidate;
    if (candidate.source !== 'niche' || candidate.kind !== 'reply' || candidate.canonical.id !== postId) continue;
    if (candidate.scope.userId !== scope.userId || candidate.scope.workspaceId !== scope.workspaceId
      || candidate.scope.xAccountId !== scope.xAccountId) continue;
    return candidate;
  }
  return null;
}
