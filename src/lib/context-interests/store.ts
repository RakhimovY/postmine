import 'server-only';
import type { Admin } from '@/lib/onboarding/store';
import type { Scope } from '@/lib/onboarding/types';
import { storedInterestSelectionSchema, InterestsUnavailableError, type InterestSelection } from './types';

export async function readInterestSelection(admin: Admin, scope: { workspaceId: string; xUserId: string }): Promise<InterestSelection | null> {
  const { data, error } = await admin.from('context_interests').select('labels,source,initialized,revision,status,code,deadline_at')
    .eq('workspace_id', scope.workspaceId).eq('x_user_id', scope.xUserId).maybeSingle();
  if (error) throw new InterestsUnavailableError();
  if (!data) return null;
  const parsed = storedInterestSelectionSchema.safeParse(data);
  if (!parsed.success) throw new InterestsUnavailableError();
  // An expired lease is not still running; the next explicit open can acquire a fresh claim.
  if (parsed.data.status === 'active' && Date.parse(data.deadline_at) <= Date.now()) {
    return { ...parsed.data, status: 'unavailable', code: 'llm_unavailable' };
  }
  return parsed.data;
}

export type InterestTransition = {
  result: 'claimed' | 'admitted' | 'busy' | 'initialized' | 'installed' | 'saved' | 'stale';
  token?: string; revision?: number; remainingMs?: number;
};
export async function transitionInterests(admin: Admin, scope: Scope, action: 'claim' | 'admit' | 'save' | 'install', data: Record<string, unknown> = {}): Promise<InterestTransition> {
  const { data: result, error } = await admin.rpc('context_interests_transition', {
    p_user: scope.userId, p_workspace: scope.workspaceId, p_project: scope.projectId, p_x: scope.xUserId,
    p_action: action, p_data: data,
  });
  if (error || !result || !['claimed', 'admitted', 'busy', 'initialized', 'installed', 'saved', 'stale'].includes(result.result)) {
    throw new InterestsUnavailableError();
  }
  return result as InterestTransition;
}
