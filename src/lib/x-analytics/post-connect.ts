


import 'server-only';

import { isSelfHostOriginPair } from '@/lib/csp';
import { logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { canStartXRead } from '@/lib/selfhost-jobs';

import { recordActivity } from './activity';
import { refreshAuthorMemoryDaily } from './author-memory';
import { finishConnectWindows } from './connect-windows';
import type { Admin } from './db';
import { decideDispatch, metricDayStart, readAccountCandidate, runDispatch } from './scheduler';
import type { XAnalyticsScope } from './types';

/** Self-host reaches this only under the first-run lease. A return can still take precedence over 28 days. */
export async function collectConnectWindows(admin: Admin, scope: XAnalyticsScope & { userId?: string }) {
  const { workspaceId } = scope;
  // The write itself may be throttled (activity within the hour): the stored state is still read.
  await recordActivity(workspaceId);
  const candidate = await readAccountCandidate(admin, scope);
  const dispatch = candidate ? decideDispatch(candidate) : null;
  if (!candidate || !dispatch || (isSelfHostOriginPair() && candidate.lastSuccess28At)) {
    logEvent('x-analytics', 'connect_windows', { workspaceId, kind: 'none', status: 'not_due' });
    return 'not_due';
  }
  if (!await canStartXRead(scope, admin)) return 'unavailable';
  const result = await runDispatch(admin, scope, dispatch);
  if (!isSelfHostOriginPair() && (result.status === 'fresh' || result.status === 'refreshed')) {
    await refreshAuthorMemoryDaily(admin, scope, metricDayStart(Date.now(), candidate.timezone, 0));
  }
  logEvent('x-analytics', 'connect_windows', { workspaceId, kind: dispatch.kind, status: result.status });
  return result.status;
}

export async function runPostConnectWindows(input: { workspaceId: string; xUserId: string; requestId: string | null }): Promise<void> {
  const { workspaceId, xUserId, requestId } = input;
  const scope = { workspaceId, xUserId };
  let outcome = 'failed';
  try {
    outcome = isSelfHostOriginPair() ? 'unavailable' : await collectConnectWindows(createAdminSupabase(), scope);
  } catch (error) {
    logWarn('x-analytics', 'connect_windows_failed', { workspaceId, error: error instanceof Error ? error.name : 'unknown' });
  } finally {
    if (requestId !== null) {
      await finishConnectWindows({ ...scope, requestId }, outcome).catch(() => {
        logWarn('x-analytics', 'connect_windows_failed', { workspaceId, error: 'finish' });
      });
    }
  }
}
