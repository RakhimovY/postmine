/**
 * POST /api/posts/schedule/actions - every plan-scoped action behind one owner check:
 * `cancel`, `checkStatus`, `retry`, `retryRemaining`, `saveWorking`, `applyWorking`.
 *
 * `saveWorking` is the only member carrying content and it never consents to a send;
 * `applyWorking` carries NO content, because the server reads the stored working revision
 * and builds the payload itself under the same lock as the cron claim (G-S7).
 */

import { runPlanAction } from '@/lib/posts/schedule-service';
import { planActionRequestSchema } from '@/lib/posts/schedule-wire';
import { resolveScheduleScope, scheduleErrorResponse } from '../_lib';

export async function POST(request: Request): Promise<Response> {
  const parsed = planActionRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const owner = await resolveScheduleScope(parsed.data.projectId);
  if (owner.response) return owner.response;
  try {
    return Response.json(await runPlanAction(owner.scope, parsed.data));
  } catch (error) {
    return scheduleErrorResponse(error);
  }
}
