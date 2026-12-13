


import { rateLimit, tooManyRequestsResponse, type RateLimitConfig } from '@/lib/rate-limit';
import { newGuestOwner, readGuestOwner, withGuestCookie } from '@/lib/post-audit-runs/guest';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logError } from '@/lib/log';
import { saveCircle, savedCircleInput } from '@/lib/x-circle/server/shares';

export const runtime = 'nodejs';

const X_CIRCLE_SHARE_RATE_LIMIT = { name: 'x-circle-share', limit: 20, window: '1 d' } as const satisfies RateLimitConfig;

export async function POST(request: Request): Promise<Response> {
  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    // Unparseable body: answered below as bad_circle.
  }
  const circle = savedCircleInput.safeParse(body);
  if (!circle.success) return Response.json({ error: 'bad_circle' }, { status: 400 });

  const cookieOwner = readGuestOwner(request);
  const owner = cookieOwner ?? newGuestOwner();
  const withOwner = (response: Response) => (cookieOwner === null ? withGuestCookie(response, owner) : response);

  const now = new Date();
  const limit = await rateLimit(X_CIRCLE_SHARE_RATE_LIMIT, `guest:${owner}:${now.toISOString().slice(0, 10)}`);
  if (!limit.success) {
    const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return withOwner(tooManyRequestsResponse({ ...limit, reset: nextUtcMidnight }));
  }

  try {
    const id = await saveCircle(createAdminSupabase(), circle.data, now.getTime());
    return withOwner(Response.json({ id }));
  } catch (error) {
    logError('x-circle-share', 'save_failed', error);
    return withOwner(Response.json({ error: 'unavailable' }, { status: 503 }));
  }
}
