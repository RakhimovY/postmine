/** Runtime refresh and reconnect must never rotate the same X account concurrently. */
import 'server-only';
import { isSelfHostOriginPair } from '@/lib/csp';
import { logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { LockBusyError, type LockRetry, withLock } from '@/lib/services/upstash';

export const X_ACCOUNT_LOCK_TTL_SEC = 15;
export const X_ACCOUNT_LOCK_RETRY: LockRetry = { attempts: 60, delay: 150 };

export function xAccountLockKey(accountId: string): string {
  return `x-token-refresh:${accountId}`;
}

export interface XAccountLease {
  signal: AbortSignal;
  /** Check ownership, then bound the save by the remaining lease. */
  beforeWrite: () => Promise<AbortSignal>;
}

export async function withXAccountLock<T>(
  accountId: string,
  options: { withLock?: typeof withLock; admin?: ReturnType<typeof createAdminSupabase>; workspaceId?: string },
  run: (lease?: XAccountLease) => Promise<T>,
): Promise<T> {
  const key = xAccountLockKey(accountId);
  if (!isSelfHostOriginPair()) {
    return (options.withLock ?? withLock)(key, X_ACCOUNT_LOCK_TTL_SEC, run, X_ACCOUNT_LOCK_RETRY);
  }

  const admin = options.admin ?? createAdminSupabase({ uncachedReads: true });
  let workspaceId = options.workspaceId;
  if (!workspaceId) {
    // Some refresh callers have only the row id. Credentials are still read under the lock.
    const { data, error } = await admin.from('social_accounts').select('workspace_id').eq('id', accountId).single();
    if (error || !data?.workspace_id) throw new Error('X account lock workspace unavailable');
    workspaceId = data.workspace_id;
  }

  // Coverage requires a numeric subject. Reserve 0 and a non-date range key, never a real
  // analytics scope or a success marker. The RPC serializes claims and fences finish by token.
  const scope = { p_workspace: workspaceId, p_x: '0', p_job: 'range', p_range_key: key };
  const leaseMs = X_ACCOUNT_LOCK_TTL_SEC * 1000;
  for (let attempt = 0; attempt < X_ACCOUNT_LOCK_RETRY.attempts; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, X_ACCOUNT_LOCK_RETRY.delay));
    // Include the claim round trip. Leave five seconds for the ownership check and write.
    const deadline = Date.now() + leaseMs;
    const cutoff = deadline - 5_000;
    const { data, error } = await admin.rpc('x_analytics_lease', {
      ...scope, p_action: 'claim', p_token: null, p_data: { leaseMs },
    });
    if (error) throw new Error('X account lock unavailable');
    if (data?.claimed === false && data.busy === true) continue;
    if (data?.claimed !== true || typeof data.token !== 'string' || !data.token) {
      throw new Error('X account lock unavailable');
    }

    const owner = data.token;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, cutoff - Date.now()));
    const beforeWrite = async () => {
      controller.signal.throwIfAborted();
      const now = Date.now();
      if (now >= cutoff) throw new Error('X account lock lost');
      const writeSignal = AbortSignal.timeout(deadline - now);
      // Check the current owner on the DB clock. Never put the owner token in a URL.
      const current = await admin.from('x_collection_coverage').select('token')
        .match({ workspace_id: workspaceId, x_user_id: scope.p_x, job: scope.p_job, range_key: key })
        .gt('deadline_at', 'now').abortSignal(writeSignal).maybeSingle();
      if (current.error || current.data?.token !== owner || Date.now() >= deadline) {
        throw new Error('X account lock lost');
      }
      return writeSignal;
    };
    try {
      if (Date.now() >= cutoff) throw new Error('X account lock lost');
      return await run({ signal: controller.signal, beforeWrite });
    } finally {
      clearTimeout(timer);
      try {
        const finish = await admin.rpc('x_analytics_lease', {
          ...scope, p_action: 'finish', p_token: owner, p_data: { status: 'partial' },
        });
        if (finish.error || finish.data?.live !== true) throw new Error();
      } catch {
        // A failed release expires on its own. Never lose a successful rotation or log the RPC.
        logWarn('x-token', 'lock_release_failed', { accountId });
      }
    }
  }
  throw new LockBusyError(key);
}
