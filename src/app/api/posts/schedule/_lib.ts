


import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { ProjectNotFoundError, resolveProject } from '@/lib/projects/resolve';
import { ScheduleError, SlotPlannerUnavailableError, type ScheduleScope } from '@/lib/posts/schedule-service';
import type { ScheduleErrorCode } from '@/lib/posts/schedule-wire';

/** HTTP status per frozen error code. Conflicts are 409, unusable input is 422. */
const STATUS_BY_CODE: Record<ScheduleErrorCode, number> = {
  NOT_FOUND: 404,
  STALE_PREVIEW: 409,
  REVISION_CONFLICT: 409,
  SLOT_CONFLICT: 409,
  CLAIMED: 409,
  OUTCOME_UNKNOWN: 409,
  X_SEND_DISABLED: 409,
  REPLY_NOT_SCHEDULABLE: 409,
  INVALID_TIME: 422,
  DST_CHOICE_REQUIRED: 422,
  ASSET_NOT_READY: 422,
  ACCOUNT_NOT_READY: 422,
  NO_FIT: 422,
};

export type ScopeResolution = { scope: ScheduleScope; response?: never } | { scope?: never; response: Response };

/** Authenticated permanent owner + current project scope, resolved server-side. */
export async function resolveScheduleScope(projectId: string): Promise<ScopeResolution> {
  const auth = await requirePermanentUser();
  if (auth.response) return { response: auth.response };
  try {
    const owner = await resolveProject(auth.user.id, projectId);
    return { scope: { userId: auth.user.id, ...owner } };
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError || error instanceof ProjectNotFoundError) {
      return { response: Response.json({ code: 'NOT_FOUND' }, { status: 404 }) };
    }
    throw error;
  }
}



export function scheduleErrorResponse(error: unknown): Response {
  if (error instanceof ScheduleError) {
    return Response.json({
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
      ...(error.currentPlan ? { currentPlan: error.currentPlan } : {}),
    }, { status: STATUS_BY_CODE[error.code] });
  }
  if (error instanceof SlotPlannerUnavailableError) {
    return Response.json({ error: 'planner_unavailable' }, { status: 503 });
  }
  throw error;
}
