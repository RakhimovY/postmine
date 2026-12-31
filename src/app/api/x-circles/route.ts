


import { z } from 'zod';

import { rateLimit, tooManyRequestsResponse, type RateLimitConfig } from '@/lib/rate-limit';
import { newGuestOwner, readGuestOwner, withGuestCookie } from '@/lib/post-audit-runs/guest';
import { parseHandleInput } from '@/lib/post-audit-runs/handle';
import { TWITTERAPI_ENDPOINTS } from '@/lib/services/twitterapi-replies';
import { readXCircle, readXCircleAvatars, type XCircleReadError } from '@/lib/x-circle/server/reader';
import type { XCirclePart } from '@/lib/x-circle/server/trim';

export const runtime = 'nodejs';
export const maxDuration = 60;

const X_CIRCLE_RATE_LIMIT = { name: 'x-circle-fallback', limit: 10, window: '1 d' } as const satisfies RateLimitConfig;
/** Counted apart, so a photo request never uses up a visitor's circles. */
const X_CIRCLE_AVATARS_RATE_LIMIT = { ...X_CIRCLE_RATE_LIMIT, name: 'x-circle-avatars' } as const satisfies RateLimitConfig;

const AvatarIds = z.array(z.string().regex(/^\d{1,20}$/)).min(1).max(TWITTERAPI_ENDPOINTS.usersByIds.batchLimit);

const ERROR_STATUS: Record<XCircleReadError, number> = {
  not_found: 404,
  suspended: 403,
  protected: 403,
  unavailable: 503,
};

export async function POST(request: Request): Promise<Response> {
  type Body = { handle?: unknown; part?: unknown; ids?: unknown } | null;
  let body: Body = null;
  try {
    body = (await request.json()) as Body;
  } catch {
    // Unparseable body: no handle to read, answered below as bad_handle.
  }
  const part = body?.part;
  const ids = part === 'avatars' ? AvatarIds.safeParse(body?.ids).data : undefined;
  const handle = part === 'mentions' || part === 'all' ? parseHandleInput(body?.handle) : null;
  if (handle === null && ids === undefined) {
    return Response.json({ error: 'bad_handle' }, { status: 400 });
  }

  const cookieOwner = readGuestOwner(request);
  const owner = cookieOwner ?? newGuestOwner();
  const withOwner = (response: Response) => (cookieOwner === null ? withGuestCookie(response, owner) : response);

  const now = new Date();
  const utcDay = now.toISOString().slice(0, 10);
  const limit = await rateLimit(ids ? X_CIRCLE_AVATARS_RATE_LIMIT : X_CIRCLE_RATE_LIMIT, `guest:${owner}:${utcDay}`);
  if (!limit.success) {
    const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return withOwner(tooManyRequestsResponse({ ...limit, reset: nextUtcMidnight }));
  }

  if (ids) {
    const users = await readXCircleAvatars(ids, now.getTime());
    return withOwner(users ? Response.json({ users }) : Response.json({ error: 'unavailable' }, { status: ERROR_STATUS.unavailable }));
  }

  const result = await readXCircle({ handle: handle!, part: part as XCirclePart, nowMs: now.getTime() });
  if (!result.ok) return withOwner(Response.json({ error: result.error }, { status: ERROR_STATUS[result.error] }));
  return withOwner(Response.json(result.body));
}
