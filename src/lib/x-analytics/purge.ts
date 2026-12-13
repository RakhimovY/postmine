


import 'server-only';

import { logError, logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';

import { rpc, XAnalyticsStorageError } from './db';

/** Scopes evaluated per tick; the rest wait for the next hourly tick. */
const PURGE_BATCH = 50;

export async function recordExplicitDisconnect(input: { workspaceId: string; socialAccountId: string; xUserId: string }): Promise<void> {
  try {
    await rpc<boolean>(createAdminSupabase(), 'x_analytics_record_disconnect', {
      p_workspace: input.workspaceId, p_social_account: input.socialAccountId,
    });
  } catch (error) {
    logError('x-analytics', 'disconnect_marker_failed', error, { workspaceId: input.workspaceId, xUserId: input.xUserId });
  }
}

export interface PurgeSummary { evaluated: number; purged: number; failed: number }

export async function purgeExpiredAnalytics(): Promise<PurgeSummary> {
  const admin = createAdminSupabase();
  const scopes = await rpc<{ workspace_id: string; x_user_id: string }[]>(admin, 'x_analytics_purge_candidates', { p_limit: PURGE_BATCH });
  const summary: PurgeSummary = { evaluated: 0, purged: 0, failed: 0 };
  for (const scope of scopes ?? []) {
    summary.evaluated += 1;
    try {
      const result = await rpc<{ purged: boolean; rows?: number; reason?: string }>(admin, 'x_analytics_purge_scope', {
        p_workspace: scope.workspace_id, p_x: scope.x_user_id,
      });
      if (result.purged) {
        summary.purged += 1;
        logEvent('x-analytics', 'purged', { workspaceId: scope.workspace_id, rows: result.rows ?? 0 });
      }
    } catch (error) {
      summary.failed += 1;
      logWarn('x-analytics', 'purge_failed', {
        workspaceId: scope.workspace_id,
        error: error instanceof XAnalyticsStorageError ? error.fn : error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return summary;
}
