


import { cronAuth } from '@/lib/cron/auth';

import { resolvePostAuditProviderMode, unavailableResponse } from '@/lib/post-audit-runs/mode';
import { defaultPostAuditDeps } from '@/lib/post-audit-runs/deps';
import { recoverPostAuditRuns } from '@/lib/post-audit-runs/recover';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(request: Request): Promise<Response> {
  const mode = resolvePostAuditProviderMode();
  if (mode === 'off') return unavailableResponse();
  const denied = cronAuth(request);
  if (denied) return denied;

  let limit: number | undefined;
  try {
    const body = (await request.json()) as { limit?: unknown } | null;
    if (typeof body?.limit === 'number' && Number.isFinite(body.limit)) {
      limit = Math.floor(body.limit);
    }
  } catch {
    // An empty body is fine - the default limit applies.
  }

  // The resolved executing mode (demo or live) always drives; 'off' never gets here.
  const result = await recoverPostAuditRuns(defaultPostAuditDeps(), { limit });
  return Response.json({ ...result, providerMode: mode }, { status: 200 });
}
