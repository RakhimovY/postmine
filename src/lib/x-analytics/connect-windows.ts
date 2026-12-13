


import 'server-only';

import { randomUUID } from 'node:crypto';

import { logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';

import { rpc, XAnalyticsStorageError } from './db';
import type { XAnalyticsScope } from './types';

const TABLE = 'x_analytics_connect_windows';
/** An open request with no reported outcome (its after() was lost) stops being pending after this long. */
export const CONNECT_WINDOWS_PENDING_MS = 15 * 60_000;
/** Requests older than this hold no lease and no observer interest; they are removed on the next connect. */
const RETAIN_MS = 24 * 60 * 60_000;

/**
 * Records one connect request and returns its id. The id is random (crypto UUID) and the table's primary
 * key, so two requests can never share an identity: a collision fails the insert instead of merging them.
 * Returns null when anything fails: the connect still succeeds and the immediate dispatch still runs.
 */
export async function requestConnectWindows(input: XAnalyticsScope): Promise<string | null> {
  const requestId = randomUUID();
  try {
    const admin = createAdminSupabase();
    // Pruning is housekeeping: a failure here must not block the new request.
    await admin.from(TABLE).delete().eq('workspace_id', input.workspaceId).eq('x_user_id', input.xUserId)
      .lt('requested_at', new Date(Date.now() - RETAIN_MS).toISOString());
    const { error } = await admin.from(TABLE).insert({ request_id: requestId, workspace_id: input.workspaceId, x_user_id: input.xUserId });
    if (!error) return requestId;
  } catch {
    // A thrown error is handled like a returned one: the connect never fails because of the progress signal.
  }
  logWarn('x-analytics', 'connect_windows_failed', { workspaceId: input.workspaceId, error: 'request' });
  return null;
}

/**
 * Records the outcome of the request it belongs to. `busy` keeps the request open (it is waiting on the live
 * window lease another run holds); every other outcome completes it.
 */
export async function finishConnectWindows(input: XAnalyticsScope & { requestId: string }, outcome: string): Promise<void> {
  const admin = createAdminSupabase();
  const change = outcome === 'busy' ? { outcome } : { outcome, completed_at: new Date().toISOString() };
  const { error } = await admin.from(TABLE).update(change).eq('request_id', input.requestId)
    .eq('workspace_id', input.workspaceId).eq('x_user_id', input.xUserId);
  if (error) throw new XAnalyticsStorageError(TABLE, error.message);
}

/**
 * DB-only. True while this account has an open request that is still waiting for its own dispatch (no
 * outcome, younger than the bound), or a request that is waiting on a window lease that is live now.
 */
export async function readWindowPending(input: XAnalyticsScope): Promise<boolean> {
  const { data, error } = await createAdminSupabase().from(TABLE).select('requested_at,outcome')
    .eq('workspace_id', input.workspaceId).eq('x_user_id', input.xUserId).is('completed_at', null);
  if (error) throw new XAnalyticsStorageError(TABLE, error.message);
  if (!data || data.length === 0) return false;
  const now = Date.now();
  if (data.some((row) => row.outcome === null && now - Date.parse(row.requested_at) < CONNECT_WINDOWS_PENDING_MS)) return true;
  if (!data.some((row) => row.outcome === 'busy')) return false;
  const freshness = await rpc<{ leaseLive: boolean }>(createAdminSupabase(), 'x_analytics_freshness', {
    p_workspace: input.workspaceId, p_x: input.xUserId, p_job: 'window', p_range_key: '', p_days: null,
  });
  return freshness.leaseLive === true;
}
