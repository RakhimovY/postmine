


import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';

import { rpc } from './db';

export type ActivityRecord =
  | { recorded: false; resumed: false }
  | { recorded: true; resumed: boolean; state: 'active' | 'paused' | 'resuming'; pendingReturnRefresh: boolean; returnRequestedAt: string | null };

export async function recordActivity(workspaceId: string): Promise<ActivityRecord> {
  return rpc<ActivityRecord>(createAdminSupabase(), 'x_analytics_record_activity', { p_workspace: workspaceId });
}

/** Read-only effective state, evaluated with the same DB clock/rule as the scheduler. */
export async function getActivityState(workspaceId: string): Promise<{
  state: 'active' | 'paused' | 'resuming'; pendingReturnRefresh: boolean;
}> {
  return rpc(createAdminSupabase(), 'x_analytics_activity_state', { p_workspace: workspaceId });
}
