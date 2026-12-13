/**
 * Workspace helpers - server-only.
 *
 * getDefaultWorkspace   - fetch oldest workspace for a user (admin client)
 * ensureWorkspace       - call ensure_workspace() RPC then return the workspace row
 * captureTimezone       - one-time timezone capture: writes only when timezone IS NULL
 * captureTimezoneOwned  - ownership-checked wrapper for captureTimezone (route-facing)
 */

// The vitest.config.ts alias maps 'server-only' to an empty stub so tests work.
import 'server-only';

import { cache } from 'react';
import { createAdminSupabase } from '@/lib/services/supabase';

export interface Workspace {
  id: string;
  owner_id: string;
  name: string;
  slug: string;
  timezone: string | null;
  logo_path: string | null;
  color: string | null;
  created_at: string;
}



export const getDefaultWorkspace = cache(async (userId: string): Promise<Workspace> => {
  const admin = createAdminSupabase();

  const { data, error } = await admin
    .from('workspaces')
    .select('id, owner_id, name, slug, timezone, logo_path, color, created_at')
    .eq('owner_id', userId)
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  if (error || !data) {
    throw new Error(`getDefaultWorkspace(${userId}) failed: ${error?.message ?? 'no rows'}`);
  }

  return data as Workspace;
});



export async function provisionWorkspace(userId: string): Promise<void> {
  const admin = createAdminSupabase();

  const { error: rpcError } = await admin.rpc('ensure_workspace', {
    p_user_id: userId,
  });

  if (rpcError) {
    throw new Error(`provisionWorkspace RPC failed for ${userId}: ${rpcError.message}`);
  }
}

/**
 * Self-healing workspace bootstrap (spec § 3).
 *
 * Provisions the workspace rows (idempotent RPC) then returns the user's default
 * workspace row. Unchanged public contract; see provisionWorkspace for the RPC.
 */
export async function ensureWorkspace(userId: string): Promise<Workspace> {
  await provisionWorkspace(userId);
  return getDefaultWorkspace(userId);
}

/**
 * One-time timezone capture.
 *
 * Updates workspaces SET timezone = tz WHERE id = workspaceId AND timezone IS NULL.
 * This is intentionally a no-op when timezone has already been set (first-write wins).
 */
export async function captureTimezone(workspaceId: string, tz: string): Promise<void> {
  const admin = createAdminSupabase();

  const { error } = await admin
    .from('workspaces')
    .update({ timezone: tz })
    .eq('id', workspaceId)
    .is('timezone', null);

  if (error) {
    throw new Error(`captureTimezone(${workspaceId}, ${tz}) failed: ${error.message}`);
  }
}

/**
 * Thrown by captureTimezoneOwned when the caller does not own the workspace
 * (or the workspace does not exist - deliberately indistinguishable so a
 * non-owner cannot probe for workspace ids).
 */
export class WorkspaceOwnershipError extends Error {
  constructor(workspaceId: string, userId: string) {
    super(`User ${userId} does not own workspace ${workspaceId}`);
    this.name = 'WorkspaceOwnershipError';
  }
}

/**
 * Ownership-checked timezone capture.
 *
 * Verifies workspace.owner_id === userId before delegating to captureTimezone.
 * The route handler (/api/workspace/timezone) MUST use this instead of the raw
 * captureTimezone, otherwise any authenticated user could set the timezone of
 * any null-timezone workspace.
 *
 * Throws WorkspaceOwnershipError when the workspace is missing or owned by
 * someone else (map to 403 in the route).
 */
export async function captureTimezoneOwned(
  workspaceId: string,
  userId: string,
  tz: string,
): Promise<void> {
  const admin = createAdminSupabase();

  const { data, error } = await admin
    .from('workspaces')
    .select('owner_id')
    .eq('id', workspaceId)
    .maybeSingle();

  if (error) {
    throw new Error(
      `captureTimezoneOwned(${workspaceId}) ownership lookup failed: ${error.message}`,
    );
  }

  if (!data || data.owner_id !== userId) {
    throw new WorkspaceOwnershipError(workspaceId, userId);
  }

  await captureTimezone(workspaceId, tz);
}
