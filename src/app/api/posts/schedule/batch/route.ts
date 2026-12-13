


import {
  confirmBatchSchedule,
  previewBatchSchedule,
} from '@/lib/posts/batch-schedule-service';
import { batchScheduleRequestSchema } from '@/lib/posts/schedule-wire';
import type { BatchError } from '@/lib/composer/batch-contract';
import { resolveScheduleScope, scheduleErrorResponse } from '../_lib';

/**
 * HTTP status per frozen batch code. The body is the batch result either way, so the status is a
 * transport hint and never the only thing that carries the verdict.
 */
const STATUS_BY_BATCH_CODE: Record<BatchError['code'], number> = {
  stale_revision: 409,
  conflict: 409,
  foreign_owner: 403,
  not_eligible: 422,
  no_fit: 422,
  // The commit may or may not have landed: the caller must replay the SAME actionId, never decide.
  unknown_result: 503,
};

export async function POST(request: Request): Promise<Response> {
  const parsed = batchScheduleRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const owner = await resolveScheduleScope(parsed.data.projectId);
  if (owner.response) return owner.response;
  try {
    const result = parsed.data.mode === 'preview'
      ? await previewBatchSchedule(owner.scope, parsed.data.input)
      : await confirmBatchSchedule(owner.scope, parsed.data.input);
    return Response.json(result, { status: result.ok ? 200 : STATUS_BY_BATCH_CODE[result.error.code] });
  } catch (error) {
    return scheduleErrorResponse(error);
  }
}
