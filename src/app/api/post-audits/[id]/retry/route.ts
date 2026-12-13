


import {
  rateLimit,
  rateLimitIpIdentifier,
  tooManyRequestsResponse,
  type RateLimitConfig,
} from '@/lib/rate-limit';

import {
  resolveExecutionProviderMode,
  resolvePostAuditProviderMode,
  unavailableResponse,
} from '@/lib/post-audit-runs/mode';
import { readGuestOwner } from '@/lib/post-audit-runs/guest';
import { countRetryablePosts, getRunForOwner, requeueRun } from '@/lib/post-audit-runs/store';
import { isValidRunId } from '@/lib/post-audit-runs/types';
import { createAdminSupabase } from '@/lib/services/supabase';

export const runtime = 'nodejs';

const RETRY_RATE_LIMITS = {
  guest: { name: 'post-audit-retry', limit: 10, window: '1 h' },
  ip: { name: 'post-audit-retry-ip', limit: 30, window: '1 h' },
} as const satisfies Record<string, RateLimitConfig>;

function notFound(): Response {
  return Response.json({ error: 'not_found' }, { status: 404 });
}

/** An already-advancing run has nothing to retry; report its state honestly. */
function alreadyAdvancing(runId: string, status: string): Response {
  return Response.json(
    {
      runId,
      status,
      statusUrl: `/api/post-audits/${runId}`,
      eventsUrl: `/api/post-audits/${runId}/events`,
    },
    { status: 200 },
  );
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (resolvePostAuditProviderMode() === 'off') return unavailableResponse();
  const { id } = await params;
  if (!isValidRunId(id)) return notFound();
  const owner = readGuestOwner(request);
  if (owner === null) return notFound();

  const guest = await rateLimit(RETRY_RATE_LIMITS.guest, `guest:${owner}`);
  if (!guest.success) return tooManyRequestsResponse(guest);
  const perIp = await rateLimit(RETRY_RATE_LIMITS.ip, rateLimitIpIdentifier(request));
  if (!perIp.success) return tooManyRequestsResponse(perIp);

  const admin = createAdminSupabase();
  const run = await getRunForOwner(admin, id, owner);
  if (run === null) return notFound();

  // A run recorded under the other composition is not claimable by this deployment
  // (post_audit_claim_runs filters on provider_mode), so requeueing it would park it in
  // 'queued' forever and answer 202 for work that can never start. Refuse honestly.
  if (run.provider_mode !== resolveExecutionProviderMode()) {
    return Response.json({ error: 'not_retryable', status: run.status }, { status: 409 });
  }

  if (run.status === 'queued' || run.status === 'running') {
    return alreadyAdvancing(id, run.status);
  }
  if (run.status === 'failed' || run.status === 'partial') {
    if ((await countRetryablePosts(admin, run)) === 0) {
      return Response.json({ error: 'not_retryable', status: run.status }, { status: 409 });
    }
    const requeued = await requeueRun(admin, id);
    if (requeued !== null) {
      return Response.json(
        {
          runId: id,
          status: requeued.status,
          statusUrl: `/api/post-audits/${id}`,
          eventsUrl: `/api/post-audits/${id}/events`,
        },
        { status: 202 },
      );
    }
    // Lost a requeue race (a concurrent retry or an executor finalized it first).
    return Response.json({ error: 'retry_conflict', status: run.status }, { status: 409 });
  }
  return Response.json({ error: 'not_retryable', status: run.status }, { status: 409 });
}
