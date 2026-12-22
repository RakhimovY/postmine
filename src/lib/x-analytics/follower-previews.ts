import 'server-only';

import { logWarn } from '@/lib/log';
import { createXGateway, type XGateway } from '@/lib/x-gateway';
import type { XScope } from '@/lib/x-gateway/ledger';

import { followerAvatarsFromUsers } from './follower-avatars';
import { liveHandle, type Admin } from './db';
import type { XAnalyticsScope } from './types';

/** The ledger feature: every row is 'x_analytics_%', so the account purge removes its usage too. */
const FEATURE = 'x_analytics_followers';
const CALL_DEADLINE_MS = 30_000;

export type FollowerPreviewOutcome = 'stored' | 'fresh' | 'attempted' | 'no_handle' | 'suspended' | 'failed';

/**
 * Called by the scheduler once per tick for each due account (CHANGE 64: whatever window refresh ran).
 * `freshAfter` is the metric-day start. Three refusals make no provider call: a list observed after it
 * (fresh), a followers attempt in the usage ledger after it (attempted: a failed call also counts, so a
 * failure is retried on a later metric day only), and a guard that refuses before the wire (suspended).
 * One call, no retry. A failed call keeps the stored list.
 */
export async function refreshFollowerPreview(input: {
  admin: Admin;
  scope: XAnalyticsScope;
  freshAfter: string;
  guard: () => Promise<boolean>;
  gateway?: Pick<XGateway, 'followersPreview'>;
}): Promise<FollowerPreviewOutcome> {
  const { admin, scope } = input;
  const stored = await admin.from('x_follower_previews').select('observed_at')
    .eq('workspace_id', scope.workspaceId).eq('x_user_id', scope.xUserId).maybeSingle();
  if (stored.error) throw new Error(`x_follower_previews read failed: ${stored.error.message}`);
  if (stored.data && Date.parse(stored.data.observed_at) > Date.parse(input.freshAfter)) return 'fresh';

  const attempts = await admin.from('x_api_usage').select('id')
    .eq('workspace_id', scope.workspaceId).eq('x_account_id', scope.xUserId).eq('feature', FEATURE)
    .gte('created_at', input.freshAfter).limit(1);
  if (attempts.error) throw new Error(`x_api_usage read failed: ${attempts.error.message}`);
  if ((attempts.data ?? []).length > 0) return 'attempted';

  const handle = await liveHandle(admin, scope);
  if (handle === null) return 'no_handle';

  let suspended = false;
  const wireScope: XScope = {
    feature: FEATURE, workspaceId: scope.workspaceId, xAccountId: scope.xUserId, scopeId: crypto.randomUUID(),
    deadlineAtMs: Date.now() + CALL_DEADLINE_MS, maxAttempts: 1,
    onBeforeWire: async () => {
      if (!(await input.guard())) { suspended = true; throw new Error('guard_suspended'); }
    },
  };
  const gateway = input.gateway ?? createXGateway({ admin });
  const result = await gateway.followersPreview({ userId: scope.xUserId, scope: wireScope });
  if (!result.ok) return suspended ? 'suspended' : 'failed';

  const { error } = await admin.from('x_follower_previews').upsert({
    workspace_id: scope.workspaceId, x_user_id: scope.xUserId, observed_at: new Date().toISOString(),
    followers: followerAvatarsFromUsers(result.users),
  }, { onConflict: 'workspace_id,x_user_id' });
  if (error) {
    logWarn('x-analytics', 'followers_store_failed', { workspaceId: scope.workspaceId, code: error.code ?? null });
    return 'failed';
  }
  return 'stored';
}
