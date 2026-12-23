import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { ProjectNotFoundError } from '@/lib/projects/resolve';
import { resolveOnboardingScope } from './server';
import { OnboardingError } from './types';

/** Scope gaps that mean "not onboarded yet" rather than a storage failure. */
export function isOnboardingGateError(error: unknown): boolean {
  if (error instanceof OnboardingError) return error.status === 403;
  return error instanceof WorkspaceNotFoundError || error instanceof ProjectNotFoundError;
}

/** Same completion field readStatus returns as completedAt, for the same resolved scope. */
export async function onboardingCompletedAt(userId: string): Promise<string | null> {
  let scope;
  try {
    scope = await resolveOnboardingScope(userId);
  } catch (error) {
    if (isOnboardingGateError(error)) return null;
    throw error;
  }
  const { data, error } = await createAdminSupabase()
    .from('onboarding_signals')
    .select('completed_at')
    .eq('workspace_id', scope.workspaceId)
    .eq('x_user_id', scope.xUserId)
    .eq('project_id', scope.projectId)
    .maybeSingle();
  if (error) throw new Error(`onboardingCompletedAt(${userId}) signals read: ${error.message}`);
  return data?.completed_at ?? null;
}

export async function isOnboardingComplete(userId: string): Promise<boolean> {
  return (await onboardingCompletedAt(userId)) !== null;
}
