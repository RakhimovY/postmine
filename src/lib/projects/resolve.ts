


import 'server-only';

import { cache } from 'react';
import { createAdminSupabase } from '@/lib/services/supabase';
import { WorkspaceNotFoundError } from './mutations';

export interface ResolvedProject {
  workspaceId: string;
  projectId: string;
}

/** uuid v-agnostic shape check: guards a raw ?project= value before it hits PostgREST. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Thrown when a projectId does not exist OR is not owned by the user. Deliberately a
 * SINGLE error for both cases so a non-owner cannot distinguish "not yours" from "no such
 * project". Map to 404 in the route.
 */
export class ProjectNotFoundError extends Error {
  constructor(userId: string, projectId: string) {
    super(`project_not_found: ${projectId} for ${userId}`);
    this.name = 'ProjectNotFoundError';
  }
}

/** Resolve the user's owner workspace id (oldest, owner-scoped). Admin client, RLS bypassed. */
async function ownerWorkspaceId(admin: ReturnType<typeof createAdminSupabase>, userId: string): Promise<string> {
  const { data, error } = await admin
    .from('workspaces')
    .select('id')
    .eq('owner_id', userId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`ownerWorkspaceId(${userId}): ${error.message}`);
  if (!data) throw new WorkspaceNotFoundError(userId);
  return data.id as string;
}

/**
 * The user's default project (+ its workspace). Resolves the owner workspace, then the
 * project flagged is_default (fallback: oldest). Self-heals via ensure_workspace if the
 * workspace somehow has no project (backfill + provisioning normally guarantee one).
 *
 * cache()-wrapped for per-request dedup (keyed on userId) exactly like getDefaultWorkspace:
 * strictly per-user, per-request, so it can never serve one user's project to another.
 */
export const getDefaultProject = cache(async (userId: string): Promise<ResolvedProject> => {
  const admin = createAdminSupabase();
  const workspaceId = await ownerWorkspaceId(admin, userId);

  const pick = async (): Promise<string | null> => {
    const { data, error } = await admin
      .from('projects')
      .select('id')
      .eq('workspace_id', workspaceId)
      .order('is_default', { ascending: false })
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(`getDefaultProject(${userId}) project read: ${error.message}`);
    return (data?.id as string | undefined) ?? null;
  };

  let projectId = await pick();
  if (!projectId) {
    // Self-heal: ensure_workspace also provisions the default project (idempotent).
    const { error: rpcError } = await admin.rpc('ensure_workspace', { p_user_id: userId });
    if (rpcError) throw new Error(`getDefaultProject(${userId}) self-heal: ${rpcError.message}`);
    projectId = await pick();
  }
  if (!projectId) throw new ProjectNotFoundError(userId, '(default)');

  return { workspaceId, projectId };
});

/**
 * Validate that `projectId` exists AND belongs to a workspace owned by `userId`; return the
 * resolved { workspaceId, projectId }. Throws ProjectNotFoundError (404) on any mismatch -
 * never leaks whether the id exists under another owner.
 */
export async function resolveOwnedProject(userId: string, projectId: string): Promise<ResolvedProject> {
  // A malformed (non-uuid) id must NOT reach PostgREST - `.eq('id', <not-a-uuid>)` raises
  // "invalid input syntax for type uuid" (22P02), which would surface as a generic 500. Treat
  // it exactly like a missing/foreign project (ProjectNotFoundError -> 404). This is the single
  // guard for every raw ?project= query-param route (feed / audit / opportunities).
  if (!UUID_RE.test(projectId)) throw new ProjectNotFoundError(userId, projectId);

  const admin = createAdminSupabase();

  const { data: project, error } = await admin
    .from('projects')
    .select('id, workspace_id')
    .eq('id', projectId)
    .maybeSingle();
  if (error) throw new Error(`resolveOwnedProject(${userId}, ${projectId}): ${error.message}`);
  if (!project) throw new ProjectNotFoundError(userId, projectId);

  const { data: ws, error: wsError } = await admin
    .from('workspaces')
    .select('owner_id')
    .eq('id', project.workspace_id)
    .maybeSingle();
  if (wsError) throw new Error(`resolveOwnedProject(${userId}, ${projectId}) ws: ${wsError.message}`);
  if (!ws || ws.owner_id !== userId) throw new ProjectNotFoundError(userId, projectId);

  return { workspaceId: project.workspace_id as string, projectId: project.id as string };
}

/**
 * The route-facing resolver: an explicit (client-supplied) projectId is ownership-VALIDATED;
 * absent, it falls back to the user's default project. Use this at the top of every
 * /api/projects/* and /api/agents/* handler so a client can never reach a project it does not
 * own (a foreign/missing id throws ProjectNotFoundError -> 404), yet the no-param call still
 * resolves the default. `projectId` is the raw `?project=` query value or a zod-validated body field.
 */
export async function resolveProject(userId: string, projectId?: string | null): Promise<ResolvedProject> {
  const trimmed = projectId?.trim();
  return trimmed ? resolveOwnedProject(userId, trimmed) : getDefaultProject(userId);
}
