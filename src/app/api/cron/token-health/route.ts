/**
 * GET /api/cron/token-health  (spec § 8 + § 11)
 *
 * Vercel Cron invokes this daily (0 6 * * *, vercel.json) with GET +
 * `Authorization: Bearer ${CRON_SECRET}`. The CRON_SECRET guard is the shared
 * cronAuth() helper (identical to /api/cron/publish): 500 if the secret is
 * unset, 401 on a bad Bearer, else run one token-health tick.
 *
 * runtime 'nodejs': the tick uses the service-role admin client. maxDuration 60:
 * the daily X-only scan is bounded and makes no provider calls or email sends.
 */

import { runTokenHealthTick } from '@/lib/cron/token-health';
import { cronAuth } from '@/lib/cron/auth';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;

  const summary = await runTokenHealthTick();
  return Response.json(summary, { status: 200 });
}
