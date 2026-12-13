


import { rateLimit, tooManyRequestsResponse, type RateLimitConfig } from '@/lib/rate-limit';
import { newGuestOwner, readGuestOwner, withGuestCookie } from '@/lib/post-audit-runs/guest';
import { parseHandleInput } from '@/lib/post-audit-runs/handle';
import { readXCircle, type XCircleReadError } from '@/lib/x-circle/server/reader';
import type { XCirclePart } from '@/lib/x-circle/server/trim';

export const runtime = 'nodejs';
export const maxDuration = 60;

const X_CIRCLE_RATE_LIMIT = { name: 'x-circle-fallback', limit: 10, window: '1 d' } as const satisfies RateLimitConfig;

const ERROR_STATUS: Record<XCircleReadError, number> = {
  not_found: 404,
  suspended: 403,
  protected: 403,
  unavailable: 503,
};

export async function POST(request: Request): Promise<Response> {
  let body: { handle?: unknown; part?: unknown } | null = null;
  try {
    body = (await request.json()) as { handle?: unknown; part?: unknown } | null;
  } catch {
    // Unparseable body: no handle to read, answered below as bad_handle.
  }
  const handle = parseHandleInput(body?.handle);
  const part = body?.part;
  if (handle === null || (part !== 'mentions' && part !== 'all')) {
    return Response.json({ error: 'bad_handle' }, { status: 400 });
  }

  const cookieOwner = readGuestOwner(request);
  const owner = cookieOwner ?? newGuestOwner();
  const withOwner = (response: Response) => (cookieOwner === null ? withGuestCookie(response, owner) : response);

  const now = new Date();
  const utcDay = now.toISOString().slice(0, 10);
  const limit = await rateLimit(X_CIRCLE_RATE_LIMIT, `guest:${owner}:${utcDay}`);
  if (!limit.success) {
    const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return withOwner(tooManyRequestsResponse({ ...limit, reset: nextUtcMidnight }));
  }

  const result = await readXCircle({ handle, part: part satisfies XCirclePart, nowMs: now.getTime() });
  if (!result.ok) return withOwner(Response.json({ error: result.error }, { status: ERROR_STATUS[result.error] }));
  return withOwner(Response.json(result.body));
}
