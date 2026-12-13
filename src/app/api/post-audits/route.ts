


import {
  rateLimit,
  rateLimitIpIdentifier,
  tooManyRequestsResponse,
  type RateLimitConfig,
} from '@/lib/rate-limit';
import { logEvent, logWarn } from '@/lib/log';

import { resolvePostAuditProviderMode, unavailableResponse } from '@/lib/post-audit-runs/mode';
import { POST_AUDIT_RUN_DEFAULTS } from '@/lib/post-audit-runs/defaults';
import { defaultPostAuditDeps, type PostAuditDeps } from '@/lib/post-audit-runs/deps';
import { newGuestOwner, readGuestOwner, withGuestCookie } from '@/lib/post-audit-runs/guest';
import { parseHandleInput } from '@/lib/post-audit-runs/handle';
import { POST_AUDIT_VERSIONS, createAndStartRun } from '@/lib/post-audit-runs/runner';
import { createHandleCacheCopy, findHandleCacheSource } from '@/lib/post-audit-runs/store';
import type { PostAuditRunRow } from '@/lib/post-audit-runs/types';

export const runtime = 'nodejs';
// The after-the-response continuation (reader + evaluation) runs inside this invocation and
// is bounded by its own documented ceilings, so the route keeps the same wall-clock
// allowance as the other drive routes.
export const maxDuration = 300;

const CREATE_RATE_LIMITS = {
  guest: { name: 'post-audit-create', limit: 10, window: '1 h' },
  ip: { name: 'post-audit-create-ip', limit: 30, window: '1 h' },
} as const satisfies Record<string, RateLimitConfig>;

function notFound(): Response {
  return Response.json({ error: 'not_found' }, { status: 404 });
}

/**
 * The requester's cache copy (created or idempotently replayed), or null = serve live. Any
 * lookup or copy error is a miss: the cache never turns a create into a 500.
 */
async function serveFromHandleCache(
  deps: PostAuditDeps,
  input: { guestOwner: string; idempotencyKey: string; handle: string },
): Promise<PostAuditRunRow | null> {
  try {
    const now = deps.now();
    const source = await findHandleCacheSource(deps.admin, {
      handle: input.handle,
      rubricVersion: POST_AUDIT_VERSIONS.rubric,
      modelVersion: POST_AUDIT_VERSIONS.model,
      now,
    });
    if (source === null) return null;
    const copy = await createHandleCacheCopy(
      deps.admin,
      {
        ...input,
        deadlineAt: new Date(now.getTime() + POST_AUDIT_RUN_DEFAULTS.deadlineMinutes * 60_000).toISOString(),
        rubricVersion: POST_AUDIT_VERSIONS.rubric,
        modelVersion: POST_AUDIT_VERSIONS.model,
        policyVersion: POST_AUDIT_VERSIONS.policy,
      },
      source,
    );
    if (copy === null) return null;
    if (copy.created) {
      // Never the source run id or its owner.
      logEvent('post-audit', 'cache_hit', {
        runId: copy.run.id,
        sourceAgeSec: Math.floor((now.getTime() - new Date(source.created_at).getTime()) / 1000),
      });
    }
    return copy.run;
  } catch (err) {
    logWarn('post-audit', 'cache_lookup_failed', { error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    return null;
  }
}

export async function POST(request: Request): Promise<Response> {
   
  // one request that answers before any provider work.
  const startedAt = Date.now();
  const mode = resolvePostAuditProviderMode();
  if (mode === 'off') return unavailableResponse();

  const admissionStartedAt = Date.now();
  const owner = readGuestOwner(request);
  if (owner !== null) {
    const guest = await rateLimit(CREATE_RATE_LIMITS.guest, `guest:${owner}`);
    if (!guest.success) return tooManyRequestsResponse(guest);
  }
  const perIp = await rateLimit(CREATE_RATE_LIMITS.ip, rateLimitIpIdentifier(request));
  if (!perIp.success) return tooManyRequestsResponse(perIp);
  const admittedAt = Date.now();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }
  const handle = parseHandleInput((body as { handle?: unknown; url?: unknown } | null)?.handle ?? (body as { url?: unknown } | null)?.url);
  if (handle === null) {
    return Response.json({ error: 'invalid_handle' }, { status: 400 });
  }

  const idempotencyKey = request.headers.get('idempotency-key')?.trim() ?? '';
  if (idempotencyKey.length === 0 || idempotencyKey.length > 200) {
    return Response.json({ error: 'idempotency_key_required' }, { status: 400 });
  }

  const deps = defaultPostAuditDeps();
  const guestOwner = owner ?? newGuestOwner();

  try {
    let run = mode === 'live' ? await serveFromHandleCache(deps, { guestOwner, idempotencyKey, handle }) : null;
    if (run === null) {
      const result = await createAndStartRun(
        deps.admin,
        { guestOwner, idempotencyKey, handle, providerMode: mode },
        deps,
      );
      // The live budget refused the create: no run was created and no provider was reached.
      // The error code names the window (the client shows its honest copy) or, for an
      // unusable configuration, stays the generic `live_cap_exhausted`.
      if (result.status === 'live_cap_exhausted') {
        return Response.json({ error: result.reason, providerMode: mode }, { status: 429 });
      }
      run = result.run;
    }
     
    // admission (both rate-limit gates), `createMs` the idempotent create plus the atomic
    // aggregate-cap admission, and `responseMs` the whole request up to the 202 body - the
    // three stages that used to be one unmeasured stretch before the reader was moved off
    // this request. The reader's own stages are measured in runner.ts (`reader_timing`).
    logEvent('post-audit', 'create_timing', {
      runId: run.id,
      providerMode: mode,
      admissionMs: admittedAt - admissionStartedAt,
      createMs: Date.now() - admittedAt,
      responseMs: Date.now() - startedAt,
    });
    const response = Response.json(
      {
        runId: run.id,
        statusUrl: `/api/post-audits/${run.id}`,
        eventsUrl: `/api/post-audits/${run.id}/events`,
        providerMode: mode,
      },
      { status: 202 },
    );
    return owner === null ? withGuestCookie(response, run.guest_owner) : response;
  } catch (err) {
    logWarn('post-audit', 'create_failed', { error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    return Response.json({ error: 'create_failed' }, { status: 500 });
  }
}
