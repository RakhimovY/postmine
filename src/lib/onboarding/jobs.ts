import 'server-only';
import { xGateway } from '@/lib/x-gateway';
import type { XGateway } from '@/lib/x-gateway';
import type { XScope } from '@/lib/x-gateway/ledger';
import { defaultModels, type Models } from './quality';
import { OnboardingError, type Scope } from './types';
import type { Claim } from './store';

export interface JobDeps {
  providers: Pick<XGateway, 'searchTweets' | 'userProfile' | 'userTimeline' | 'followings' | 'userSearch' | 'usersByIds'>;
  models: Models;
}
export const defaultJobDeps: JobDeps = { providers: xGateway, models: defaultModels };
export function onboardingXScope(scope: Scope, feature: string, scopeId: string, deadlineAtMs?: number): XScope {
  return { feature, workspaceId: scope.workspaceId, userId: scope.userId,
    xAccountId: scope.xUserId, scopeId, deadlineAtMs };
}
export type JobRpc = (action: string, data?: Record<string, unknown>) => Promise<Claim>;
/** DB-clock lease is checked BEFORE every external call. Unshortenable transport calls
 * are issued only with their entire pinned 30s timeout still available. */
export async function remainingBudget(job: JobRpc, invocationDeadline: number, minimumMs = 1) {
  const started = Date.now();
  const live = await job('live');
  const remaining = Math.floor(Math.min((live.remainingMs ?? 0) - (Date.now() - started), invocationDeadline - Date.now()));
  if (!live.live || remaining < minimumMs) throw new OnboardingError('deadline_exceeded');
  return remaining;
}
export const JOB_ERROR_CODES = ['deadline_exceeded', 'invalid_classification', 'invalid_niche_evidence', 'invalid_profile_draft', 'invalid_creator_insights', 'account_identity_changed', 'provider_unavailable', 'llm_unavailable', 'storage_unavailable'] as const;
export function jobFailure(error: unknown): string {
  return error instanceof OnboardingError && (JOB_ERROR_CODES as readonly string[]).includes(error.code) ? error.code : 'llm_unavailable';
}
